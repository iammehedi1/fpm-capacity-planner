// The planner: memory ceiling, Erlang C estimate, seeded simulation (steady + burst),
// CPU sanity check, and the recommended pool settings.

import { burstRates, piecewiseArrivals, poissonArrivals } from "./arrivals.js";
import { mmc, minWorkersForP95Wait, type MMcResult } from "./erlang.js";
import { simulate, type SimResult } from "./queue-sim.js";
import { createRng } from "./rng.js";
import { lognormalFromQuantiles, mean as distMean, sampler, scv, type ServiceDist } from "./service.js";

export interface Reserved {
  label: string;
  mib: number;
}

export interface PlanInput {
  poolName: string;
  ramMiB: number;
  reserved: Reserved[];
  /** Memory per worker, MiB (use PSS p95 when you have it). */
  workerMiB: number;
  workerMetric: "pss" | "rss" | "uss" | "manual";
  /** All requests per second at the busiest hour, before any cache. */
  peakRps: number;
  /** Share of those requests that reach PHP (0..1). */
  uncachedShare: number;
  /** PHP service time quantiles, seconds. */
  serviceP50: number;
  serviceP95: number;
  cpuCores: number;
  /** Share of PHP wall time spent on CPU (the rest waits on MySQL, Redis, HTTP). */
  cpuShare: number;
  /** request_terminate_timeout, seconds (0 = off). */
  terminateTimeout: number;
  /** nginx fastcgi_read_timeout, seconds. */
  readTimeout: number;
  /** Effective listen backlog (min of listen.backlog and net.core.somaxconn). */
  backlog: number;
  /** Rate multiplier during a burst (1 = none). */
  burstMultiplier: number;
  burstSeconds: number;
  /** Target p95 queue wait, seconds. */
  targetP95Wait: number;
  /** Highest acceptable share of 504s. */
  max504Share: number;
  /** Extra rate to plan for (0.2 = +20%). */
  growth: number;
  /** PHP-FPM pools sharing this server. */
  pools: number;
  seed: number;
}

export const DEFAULT_INPUT: PlanInput = {
  poolName: "www",
  ramMiB: 16384,
  reserved: [
    { label: "MySQL innodb_buffer_pool + overhead", mib: 5120 },
    { label: "Redis object cache", mib: 512 },
    { label: "OPcache + APCu shared memory", mib: 384 },
    { label: "OS, nginx, page cache floor", mib: 1536 },
  ],
  workerMiB: 92,
  workerMetric: "pss",
  peakRps: 120,
  uncachedShare: 0.3,
  serviceP50: 0.16,
  serviceP95: 0.9,
  cpuCores: 8,
  cpuShare: 0.45,
  terminateTimeout: 60,
  readTimeout: 60,
  backlog: 511,
  burstMultiplier: 2,
  burstSeconds: 60,
  targetP95Wait: 0.1,
  max504Share: 0.001,
  growth: 0.2,
  pools: 1,
  seed: 1,
};

export type Level = "ok" | "info" | "warn" | "fail";
export interface Finding {
  id: string;
  level: Level;
  title: string;
  detail: string;
}

export interface CandidateRow {
  workers: number;
  erlang: MMcResult;
  /** Erlang C at the burst rate (quasi-stationary approximation). */
  erlangBurst: MMcResult | null;
  steady: SimResult;
  burst: SimResult | null;
  memoryMiB: number;
  fitsMemory: boolean;
  meetsTarget: boolean;
}

export interface PmSettings {
  pm: "static" | "dynamic" | "ondemand";
  maxChildren: number;
  startServers: number;
  minSpare: number;
  maxSpare: number;
  maxRequests: number;
  processIdleTimeout: number;
  terminateTimeout: number;
  slowlogTimeout: number;
  backlog: number;
  reasons: string[];
}

export interface Plan {
  input: PlanInput;
  /** Requests/s reaching PHP now, and with growth. */
  lambdaNow: number;
  lambda: number;
  service: { mean: number; scv: number; p50: number; p95: number; p99: number };
  offeredLoad: number;
  memory: { budgetMiB: number; reservedMiB: number; cap: number };
  cpu: { demandCores: number; utilization: number; burstUtilization: number; fullConcurrencyCores: number };
  required: { erlang: number; sim: number };
  verdict: "ok" | "memory-bound" | "cpu-bound" | "unstable";
  rows: CandidateRow[];
  sim: { seed: number; steadySeconds: number; steadyRequests: number; burstEpisodes: number; burstRequests: number };
  settings: PmSettings;
  findings: Finding[];
}

const STEADY_TARGET_REQUESTS = 60000;
const BURST_TARGET_REQUESTS = 20000;

export function validateInput(i: PlanInput): string[] {
  const e: string[] = [];
  const pos = (v: number, name: string) => { if (!(v > 0) || !Number.isFinite(v)) e.push(`${name} must be > 0`); };
  pos(i.ramMiB, "RAM");
  pos(i.workerMiB, "worker memory");
  pos(i.peakRps, "peak request rate");
  pos(i.serviceP50, "service time p50");
  pos(i.cpuCores, "CPU cores");
  pos(i.targetP95Wait, "target p95 wait");
  if (!(i.serviceP95 >= i.serviceP50)) e.push("service time p95 must be >= p50");
  if (!(i.uncachedShare > 0 && i.uncachedShare <= 1)) e.push("uncached share must be in (0, 1]");
  if (!(i.cpuShare >= 0 && i.cpuShare <= 1)) e.push("CPU share must be in [0, 1]");
  if (!(i.burstMultiplier >= 1)) e.push("burst multiplier must be >= 1");
  if (i.burstMultiplier > 1 && !(i.burstSeconds > 0)) e.push("burst length must be > 0");
  if (!(i.readTimeout > 0)) e.push("fastcgi_read_timeout must be > 0");
  if (!(i.terminateTimeout >= 0)) e.push("request_terminate_timeout must be >= 0");
  if (!(i.backlog >= 1)) e.push("listen backlog must be >= 1");
  if (!(i.growth >= 0)) e.push("growth must be >= 0");
  if (!(i.max504Share >= 0 && i.max504Share < 1)) e.push("max 504 share must be in [0, 1)");
  if (!Number.isInteger(i.pools) || i.pools < 1) e.push("pools must be an integer >= 1");
  if (!Number.isFinite(i.seed)) e.push("seed must be a finite number");
  if (!/^[A-Za-z0-9_.-]{1,40}$/.test(i.poolName)) e.push("pool name must be 1-40 characters: letters, digits, dot, dash or underscore");
  if (i.reserved.some((r) => !Number.isFinite(r.mib) || r.mib < 0)) e.push("reserved memory entries must be finite and >= 0");
  const mean = lognormalMean(i);
  const lambda = i.peakRps * i.uncachedShare * (1 + i.growth);
  if (lambda * mean > 5000) e.push("offered load above 5000 busy workers: out of range for one pool");
  const steadySeconds = lambda > 0 ? Math.max(300, STEADY_TARGET_REQUESTS / lambda) : 300;
  let expectedArrivals = lambda * steadySeconds;
  let burstBins = 0;
  if (i.burstMultiplier > 1 && i.burstSeconds > 0 && lambda > 0) {
    const dur = Math.max(1, Math.round(i.burstSeconds));
    const gap = Math.max(300, 3 * dur);
    const period = gap + dur;
    const episodes = Math.min(40, Math.max(1, Math.ceil(BURST_TARGET_REQUESTS / (lambda * i.burstMultiplier * dur))));
    burstBins = period * episodes;
    expectedArrivals += lambda * (gap + i.burstMultiplier * dur) * episodes;
  }
  if (expectedArrivals > 2_000_000 || burstBins > 200_000) e.push("simulation would exceed 2,000,000 requests or 200,000 burst bins; shorten the burst, lower the rate or raise the service time");
  return e;
}

function lognormalMean(i: PlanInput): number {
  return i.serviceP95 >= i.serviceP50 && i.serviceP50 > 0 ? distMean(lognormalFromQuantiles(i.serviceP50, i.serviceP95)) : 0;
}

/** Candidate worker counts: every integer when the range is small, otherwise ~48 points. */
export function candidateWorkers(a: number, memCap: number, erlangMin: number, burstMultiplier = 1): number[] {
  const lo = Math.max(1, Math.floor(a * 0.9));
  const hiBase = Math.max(Number.isFinite(erlangMin) ? erlangMin : 0, memCap, Math.ceil(a) + 2);
  // Far enough right to cover the burst load with margin, so the curve reaches its floor.
  const hi = Math.max(lo + 4, Math.ceil(Math.max(hiBase, a * 1.6 + 6, a * burstMultiplier * 1.3 + 6)));
  const step = Math.max(1, Math.ceil((hi - lo) / 48));
  const out = new Set<number>();
  for (let c = lo; c <= hi; c += step) out.add(c);
  out.add(hi);
  if (memCap >= lo && memCap <= hi) out.add(memCap);
  return [...out].sort((x, y) => x - y);
}

export function plan(input: PlanInput, opts: { candidates?: number[] } = {}): Plan {
  const errs = validateInput(input);
  if (errs.length) throw new RangeError(errs.join("; "));
  const dist: ServiceDist = lognormalFromQuantiles(input.serviceP50, input.serviceP95);
  const meanS = distMean(dist);
  const lambdaNow = input.peakRps * input.uncachedShare;
  const lambda = lambdaNow * (1 + input.growth);
  const a = lambda * meanS;
  const reservedMiB = input.reserved.reduce((s, r) => s + r.mib, 0);
  const budgetMiB = input.ramMiB - reservedMiB;
  const cap = Math.max(0, Math.floor(budgetMiB / input.workerMiB));
  const erlangMin = minWorkersForP95Wait(lambda, meanS, input.targetP95Wait, Math.max(10000, Math.ceil(a) * 4 + 100));
  const candidates = opts.candidates ?? candidateWorkers(a, cap, erlangMin, input.burstMultiplier);

  // Common random numbers: every candidate sees the same arrivals and the same service draws,
  // so differences between rows come from the worker count, not from sampling noise.
  const steadySeconds = Math.max(300, STEADY_TARGET_REQUESTS / lambda);
  const steadyArr = poissonArrivals(createRng(input.seed), lambda, steadySeconds);
  const steadySvc = drawService(dist, steadyArr.length, input.seed + 1);
  const warmup = steadySeconds * 0.05;

  const m = input.burstMultiplier;
  const dur = Math.max(1, Math.round(input.burstSeconds));
  let burstArr: Float64Array | null = null, burstSvc: Float64Array | null = null;
  let episodes = 0;
  // Each episode: a steady stretch long enough to drain the previous burst, then the burst.
  const gap = Math.max(300, 3 * dur);
  const period = gap + dur;
  if (m > 1) {
    episodes = Math.min(40, Math.max(1, Math.ceil(BURST_TARGET_REQUESTS / (lambda * m * dur))));
    const rates = new Float64Array(period * episodes);
    const one = burstRates({ rate: lambda, multiplier: m, duration: dur, start: gap, horizon: period });
    for (let e = 0; e < episodes; e++) rates.set(one, e * period);
    burstArr = piecewiseArrivals(createRng(input.seed + 2), rates, 1);
    burstSvc = drawService(dist, burstArr.length, input.seed + 3);
  }
  const inBurst = (t: number) => t % period >= gap;
  const errors = (r: SimResult) => r.share504 + r.share502Killed + r.shareRejected;

  const evaluate = (c: number): CandidateRow => {
    const common = { workers: c, backlog: input.backlog, terminateTimeout: input.terminateTimeout, readTimeout: input.readTimeout };
    const steady = simulate(steadyArr, steadySvc, { ...common, warmup });
    const burst = burstArr && burstSvc ? simulate(burstArr, burstSvc, { ...common, measure: inBurst }) : null;
    const meets =
      steady.p95Wait <= input.targetP95Wait &&
      errors(steady) <= input.max504Share &&
      (!burst || (burst.p95Wait <= input.targetP95Wait && errors(burst) <= input.max504Share));
    return {
      workers: c,
      erlang: mmc(lambda, meanS, c),
      erlangBurst: m > 1 ? mmc(lambda * m, meanS, c) : null,
      steady,
      burst,
      memoryMiB: c * input.workerMiB,
      fitsMemory: c <= cap,
      meetsTarget: meets,
    };
  };
  const rows = candidates.map(evaluate);

  // Refine: the grid may step over the exact smallest passing count.
  let simMin = rows.find((r) => r.meetsTarget)?.workers ?? Infinity;
  if (Number.isFinite(simMin) && !opts.candidates) {
    const idx = rows.findIndex((r) => r.workers === simMin);
    const below = idx > 0 ? rows[idx - 1]!.workers : 0;
    for (let c = below + 1; c < simMin; c++) {
      const r = evaluate(c);
      if (r.meetsTarget) {
        rows.splice(idx, 0, r);
        simMin = c;
        break;
      }
    }
  }

  const steadyRequests = rows[0]?.steady.requests ?? 0;
  const burstRequests = rows[0]?.burst?.requests ?? 0;
  const cpuDemand = lambda * meanS * input.cpuShare;
  const cpu = {
    demandCores: cpuDemand,
    utilization: cpuDemand / input.cpuCores,
    burstUtilization: (cpuDemand * m) / input.cpuCores,
    fullConcurrencyCores: 0,
  };

  let verdict: Plan["verdict"] = "ok";
  if (a >= cap) verdict = "unstable";
  else if (simMin > cap) verdict = "memory-bound";
  else if (cpu.utilization > 0.85) verdict = "cpu-bound";

  const settings = recommend(input, { a, cap, simMin, verdict, dist });
  cpu.fullConcurrencyCores = settings.maxChildren * input.cpuShare;

  const p = {
    input,
    lambdaNow,
    lambda,
    service: { mean: meanS, scv: scv(dist), p50: input.serviceP50, p95: input.serviceP95, p99: Math.exp(dist.mu + 2.3263478740408408 * dist.sigma) },
    offeredLoad: a,
    memory: { budgetMiB, reservedMiB, cap },
    cpu,
    required: { erlang: erlangMin, sim: simMin },
    verdict,
    rows,
    sim: { seed: input.seed, steadySeconds, steadyRequests, burstEpisodes: episodes, burstRequests },
    settings,
    findings: [] as Finding[],
  } satisfies Plan;
  p.findings = findings(p);
  return p;
}

function drawService(dist: ServiceDist, n: number, seed: number): Float64Array {
  const next = sampler(dist, createRng(seed));
  const out = new Float64Array(n);
  for (let i = 0; i < n; i++) out[i] = next();
  return out;
}

function clamp(v: number, lo: number, hi: number): number {
  return Math.min(hi, Math.max(lo, v));
}

function recommend(i: PlanInput, s: { a: number; cap: number; simMin: number; verdict: Plan["verdict"]; dist: ServiceDist }): PmSettings {
  const reasons: string[] = [];
  const want = s.simMin; // Infinity when nothing in the tested range met the target
  const maxChildren = Math.max(1, Math.min(want, s.cap));
  if (want > s.cap) reasons.push(`max_children capped by memory at ${s.cap}; the queue model wants ${Number.isFinite(s.simMin) ? s.simMin : "more"}`);

  let pm: PmSettings["pm"];
  if (i.pools > 1 && s.a < 1.5) {
    pm = "ondemand";
    reasons.push(`ondemand: ${i.pools} pools share this server and this one averages ${s.a.toFixed(2)} busy workers at peak, so idle workers should exit and return memory`);
  } else if (i.pools === 1 && maxChildren <= s.cap) {
    pm = "static";
    reasons.push("static: one pool owns the server and the memory for every worker is already reserved, so keeping them all forked removes spawn latency during bursts");
  } else {
    pm = "dynamic";
    reasons.push("dynamic: several pools share memory, so idle workers above max_spare_servers are reaped");
  }

  // Square-root staffing: the idle margin a queue needs grows with sqrt(offered load).
  const root = Math.sqrt(Math.max(s.a, 0));
  const minSpare = clamp(Math.ceil(root), 1, maxChildren);
  const maxSpare = clamp(Math.max(minSpare + 1, Math.ceil(2 * root)), minSpare, maxChildren);
  const startServers = clamp(Math.ceil(s.a), minSpare, maxSpare);

  let terminate = i.terminateTimeout;
  if (terminate === 0 || terminate > i.readTimeout) {
    terminate = i.readTimeout;
    reasons.push(`request_terminate_timeout set to fastcgi_read_timeout (${i.readTimeout}s): after nginx has returned 504 nobody will read the answer, so free the worker`);
  }
  const p95 = Math.exp(s.dist.kind === "lognormal" ? s.dist.mu + 1.6448536269514722 * s.dist.sigma : 0);
  const slowlog = clamp(Math.ceil(p95 * 3), 2, Math.max(2, terminate - 1));
  return {
    pm,
    maxChildren,
    startServers,
    minSpare,
    maxSpare,
    maxRequests: 500,
    processIdleTimeout: 10,
    terminateTimeout: terminate,
    slowlogTimeout: slowlog,
    backlog: i.backlog,
    reasons,
  };
}

function findings(p: Plan): Finding[] {
  const f: Finding[] = [];
  const i = p.input;
  const ms = (s: number) => `${Math.round(s * 1000)} ms`;
  const rowAt = (c: number) => p.rows.reduce((best, r) => (Math.abs(r.workers - c) < Math.abs(best.workers - c) ? r : best), p.rows[0]!);

  if (p.verdict === "unstable") {
    f.push({ id: "unstable", level: "fail", title: "Not enough memory for the average load", detail: `PHP needs ${p.offeredLoad.toFixed(1)} busy workers on average at peak (${p.lambda.toFixed(1)} req/s x ${ms(p.service.mean)} mean), but memory fits only ${p.memory.cap}. The queue grows without limit: cache more, cut service time, or add RAM.` });
  } else if (p.verdict === "memory-bound") {
    const r = rowAt(p.memory.cap);
    f.push({ id: "memory-bound", level: "fail", title: `Memory allows ${p.memory.cap} workers, the target needs ${Number.isFinite(p.required.sim) ? p.required.sim : "more"}`, detail: `At ${p.memory.cap} workers the simulation gives p95 wait ${ms(r.steady.p95Wait)} steady${r.burst ? ` and ${ms(r.burst.p95Wait)} during the burst` : ""}. Reduce per-worker memory, move MySQL off the box, or raise the cache hit ratio.` });
  } else {
    f.push({ id: "fits", level: "ok", title: `${p.required.sim} workers meet the target and fit in memory (cap ${p.memory.cap})`, detail: `Target: p95 queue wait <= ${ms(i.targetP95Wait)} and errors <= ${(i.max504Share * 100).toFixed(2)}%, steady${i.burstMultiplier > 1 ? ` and during a ${i.burstMultiplier}x burst of ${i.burstSeconds}s` : ""}, with ${Math.round(i.growth * 100)}% growth.` });
  }

  if (Number.isFinite(p.required.erlang) && Number.isFinite(p.required.sim) && p.required.sim > p.required.erlang) {
    f.push({ id: "erlang-gap", level: "info", title: `Erlang C says ${p.required.erlang}, the simulation needs ${p.required.sim}`, detail: `Erlang C assumes exponential service times (SCV 1) and a constant arrival rate. Your service times have SCV ${p.service.scv.toFixed(2)}${i.burstMultiplier > 1 ? ` and traffic bursts to ${i.burstMultiplier}x` : ""}; both make queues longer than M/M/c predicts.` });
  }

  if (i.workerMetric === "rss") {
    f.push({ id: "rss", level: "warn", title: "Worker memory is RSS, which double-counts shared pages", detail: "RSS includes OPcache shared memory and shared libraries in every worker. The memory cap is therefore conservative. Measure PSS with smem (or /proc/<pid>/smaps_rollup) for a tighter number." });
  }

  if (p.cpu.utilization > 0.85) {
    f.push({ id: "cpu", level: "fail", title: `CPU at ${(p.cpu.utilization * 100).toFixed(0)}% at peak`, detail: `PHP needs ${p.cpu.demandCores.toFixed(1)} of ${i.cpuCores} cores. More workers will not help: requests queue for CPU instead of for a worker, and service times stretch. Profile or cache first.` });
  } else if (p.cpu.burstUtilization > 1) {
    f.push({ id: "cpu-burst", level: "warn", title: `CPU saturates during the burst (${(p.cpu.burstUtilization * 100).toFixed(0)}%)`, detail: "The simulation keeps service times fixed; on real hardware they stretch while the CPU is saturated, so burst waits will be worse than shown." });
  } else {
    f.push({ id: "cpu", level: "ok", title: `CPU at ${(p.cpu.utilization * 100).toFixed(0)}% at peak`, detail: `${p.cpu.demandCores.toFixed(1)} of ${i.cpuCores} cores (${Math.round(i.cpuShare * 100)}% of PHP time on CPU). If all ${p.settings.maxChildren} workers were busy at once they would want ${p.cpu.fullConcurrencyCores.toFixed(1)} cores.` });
  }

  if (i.terminateTimeout === 0) {
    f.push({ id: "terminate-off", level: "warn", title: "request_terminate_timeout is off", detail: "A stuck request holds its worker forever. max_execution_time does not cover this: on Linux it counts CPU time only, not time waiting on MySQL or HTTP calls." });
  } else if (i.terminateTimeout > i.readTimeout) {
    f.push({ id: "timeouts", level: "warn", title: "request_terminate_timeout is longer than fastcgi_read_timeout", detail: `nginx returns 504 after ${i.readTimeout}s but PHP keeps the worker for up to ${i.terminateTimeout}s, working on an answer nobody reads. Set request_terminate_timeout <= fastcgi_read_timeout.` });
  }

  const best = rowAt(p.settings.maxChildren);
  const err = best.burst ? best.burst.share504 + best.burst.share502Killed + best.burst.shareRejected : 0;
  if (best.burst && err > 0) {
    f.push({ id: "burst-errors", level: err > i.max504Share ? "warn" : "info", title: `${(err * 100).toFixed(2)}% of burst requests fail at ${best.workers} workers`, detail: `504 (fastcgi_read_timeout): ${(best.burst.share504 * 100).toFixed(2)}%, 502 killed: ${(best.burst.share502Killed * 100).toFixed(2)}%, refused by a full listen backlog: ${(best.burst.shareRejected * 100).toFixed(2)}%.` });
  }
  return f;
}
