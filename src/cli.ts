#!/usr/bin/env node
// fpm-capacity-planner CLI. Exit codes: 0 ok, 1 plan does not meet the target within memory
// (or CPU), 2 usage error, 3 unreadable input.

import { createReadStream, readFileSync, writeFileSync } from "node:fs";
import { createInterface } from "node:readline";
import { createGunzip } from "node:zlib";
import { parseArgs, type ParseArgsOptionsConfig } from "node:util";
import { parseFpmStatus, type StatusFacts } from "./core/fpm-status.js";
import { memoryStats, parseMemory, type MemMetric } from "./core/memory.js";
import { DEFAULT_INPUT, plan, type Plan, type PlanInput } from "./core/plan.js";
import { poolConfig } from "./core/poolconfig.js";
import { LogCollector, parseWorkerList, replay, scaledWorkload, summarize, traceWorkload, type ReplayRow } from "./core/replay.js";
import { DEFAULT_SYNTH, synthLog } from "./core/synth.js";
import { fmtMiB, fmtMs, fmtPct, parseDuration, parseFraction, parseSizeMiB } from "./core/units.js";
import { VERSION } from "./version.js";

class UsageError extends Error {}
class InputError extends Error {}

const HELP = `fpm-capacity-planner ${VERSION}
Size a PHP-FPM pool from memory, traffic and service times, with Erlang C and a
seeded queue simulation that includes bursts, timeouts and the listen backlog.

Usage:
  fpm-capacity-planner plan [options]          recommend pm settings and print a pool config
  fpm-capacity-planner replay <access.log>     replay a real log across worker counts
  fpm-capacity-planner memory <ps-or-smem.txt> per-worker memory from ps / smem output
  fpm-capacity-planner status <status.json>    read PHP-FPM /status?json&full
  fpm-capacity-planner sample-log [--seed N]   write a synthetic WooCommerce access log

plan options (defaults in brackets):
  --ram SIZE                 total RAM [16G]
  --reserve LABEL=SIZE       memory not available to PHP; repeat (db=5G --reserve redis=512M)
  --worker-mem SIZE          memory per worker [92M]
  --ps-file FILE             or read it from ps/smem output (uses PSS when present)
  --mem-percentile N         percentile of the ps/smem samples to plan with: 50, 90, 95 or 100 [95]
  --rps N                    all requests/s at the busiest hour [120]
  --uncached FRACTION        share of requests that reach PHP, 30% or 0.3 [30%]
  --p50 DURATION             PHP service time median [160ms]
  --p95 DURATION             PHP service time p95 [900ms]
  --cores N                  CPU cores [8]
  --cpu-share FRACTION       share of PHP time on CPU (rest waits on DB/HTTP) [45%]
  --terminate-timeout DUR    request_terminate_timeout, 0 = off [60s]
  --read-timeout DUR         nginx fastcgi_read_timeout [60s]
  --backlog N                effective listen backlog [511]
  --burst MULTxSECONDS       traffic burst, e.g. 2.5x60; 1x0 = none [2x60]
  --target-p95-wait DUR      p95 queue wait target [100ms]
  --max-errors FRACTION      highest acceptable share of 504/502 [0.1%]
  --growth FRACTION          extra traffic to plan for [20%]
  --pools N                  PHP-FPM pools on this server [1]
  --pool-name NAME           pool section name [www]
  --status FILE              fill measured values from FPM status JSON
  --seed N                   simulation seed [1]
  --config FILE              also write the pool config to FILE
  --json                     machine-readable output

replay options:
  --workers LIST             8..64, 8..64:4 or 10,20,30 [around the log's peak load]
  --scale N                  multiply the log's arrival rate (resampled replay) [1 = exact trace]
  --terminate-timeout, --read-timeout, --backlog, --seed, --json as above

Exit codes: 0 ok, 1 target not met within memory or CPU, 2 usage error, 3 unreadable input.
Docs: https://github.com/iammehedi1/fpm-capacity-planner`;

function out(s: string): void {
  process.stdout.write(s.endsWith("\n") ? s : s + "\n");
}

function readText(path: string): string {
  try {
    return path === "-" ? readFileSync(0, "utf8") : readFileSync(path, "utf8");
  } catch (e) {
    throw new InputError(`cannot read ${path}: ${(e as Error).message}`);
  }
}

function pad(s: string | number, n: number, right = true): string {
  const t = String(s);
  return right ? t.padStart(n) : t.padEnd(n);
}

async function main(argv: string[]): Promise<number> {
  const [cmd, ...rest] = argv;
  if (!cmd || cmd === "-h" || cmd === "--help" || cmd === "help") {
    out(HELP);
    return cmd ? 0 : 2;
  }
  if (cmd === "-v" || cmd === "--version") {
    out(VERSION);
    return 0;
  }
  switch (cmd) {
    case "plan":
      return cmdPlan(rest);
    case "replay":
      return cmdReplay(rest);
    case "memory":
      return cmdMemory(rest);
    case "status":
      return cmdStatus(rest);
    case "sample-log":
      return cmdSample(rest);
    default:
      throw new UsageError(`unknown command "${cmd}". Run with --help.`);
  }
}

type Values = Record<string, string | boolean | (string | boolean)[] | undefined>;

function parse(args: string[], options: ParseArgsOptionsConfig): { values: Values; positionals: string[] } {
  try {
    const r = parseArgs({ args, options: { ...options, json: { type: "boolean" }, help: { type: "boolean", short: "h" } }, allowPositionals: true, strict: true });
    return { values: r.values as Values, positionals: r.positionals };
  } catch (e) {
    throw new UsageError((e as Error).message);
  }
}

function u<T>(fn: () => T): T {
  try {
    return fn();
  } catch (e) {
    if (e instanceof RangeError) throw new UsageError(e.message);
    throw e;
  }
}

function cmdPlan(args: string[]): number {
  const { values: v } = parse(args, {
    ram: { type: "string" }, reserve: { type: "string", multiple: true }, "worker-mem": { type: "string" },
    "ps-file": { type: "string" }, "mem-percentile": { type: "string" }, rps: { type: "string" }, uncached: { type: "string" },
    p50: { type: "string" }, p95: { type: "string" }, cores: { type: "string" }, "cpu-share": { type: "string" },
    "terminate-timeout": { type: "string" }, "read-timeout": { type: "string" }, backlog: { type: "string" },
    burst: { type: "string" }, "target-p95-wait": { type: "string" }, "max-errors": { type: "string" }, growth: { type: "string" },
    pools: { type: "string" }, "pool-name": { type: "string" }, status: { type: "string" }, seed: { type: "string" }, config: { type: "string" },
  });
  if (v.help) { out(HELP); return 0; }
  const s = (k: string) => v[k] as string | undefined;
  const int = (k: string, x: string) => { const n = Number(x); if (!Number.isInteger(n)) throw new UsageError(`--${k} must be an integer`); return n; };
  const numArg = (k: string, x: string) => { const n = Number(x); if (!Number.isFinite(n)) throw new UsageError(`--${k} must be a number`); return n; };
  const input: PlanInput = { ...DEFAULT_INPUT, reserved: [...DEFAULT_INPUT.reserved] };
  const notes: string[] = [];

  if (s("status")) {
    const f = u(() => readStatus(s("status")!));
    if (f.serviceP50 !== undefined && f.serviceP95 !== undefined && f.sampledRequests >= 5) {
      input.serviceP50 = f.serviceP50;
      input.serviceP95 = Math.max(f.serviceP95, f.serviceP50);
      notes.push(`service times from ${f.sampledRequests} finished requests in FPM status`);
    }
    if (f.cpuShare !== undefined) { input.cpuShare = f.cpuShare; notes.push(`CPU share ${fmtPct(f.cpuShare, 0)} from "last request cpu"`); }
    if (Number.isFinite(f.listenQueueLen) && f.listenQueueLen > 0) input.backlog = f.listenQueueLen;
    input.poolName = f.pool;
    for (const w of f.warnings) notes.push(`status: ${w}`);
  }

  u(() => {
    if (s("ram")) input.ramMiB = parseSizeMiB(s("ram")!);
    if (v.reserve) {
      input.reserved = (v.reserve as string[]).map((r) => {
        const m = /^([^=]+)=(.+)$/.exec(r);
        if (!m) throw new RangeError(`--reserve expects LABEL=SIZE, got "${r}"`);
        return { label: m[1]!, mib: parseSizeMiB(m[2]!) };
      });
    }
    if (s("worker-mem")) { input.workerMiB = parseSizeMiB(s("worker-mem")!); input.workerMetric = "manual"; }
    const memPercentile = s("mem-percentile") ? int("mem-percentile", s("mem-percentile")!) : 95;
    if (memPercentile !== 50 && memPercentile !== 90 && memPercentile !== 95 && memPercentile !== 100) throw new RangeError("--mem-percentile must be 50, 90, 95 or 100");
    if (s("ps-file")) {
      const parsed = parseMemory(readText(s("ps-file")!));
      const st = memoryStats(parsed);
      if (!st) throw new InputError(`no worker memory values found in ${s("ps-file")}`);
      const p = memPercentile;
      input.workerMiB = p >= 100 ? st.max : p >= 95 ? st.p95 : p >= 90 ? st.p90 : st.p50;
      input.workerMetric = st.metric;
      notes.push(`worker memory ${input.workerMiB.toFixed(1)} MiB = ${st.metric.toUpperCase()} p${p >= 100 ? "max" : p >= 95 ? 95 : p >= 90 ? 90 : 50} of ${st.count} workers${parsed.excludedMaster ? ` (master excluded)` : ""}`);
    }
    if (s("rps")) input.peakRps = numArg("rps", s("rps")!);
    if (s("uncached")) input.uncachedShare = parseFraction(s("uncached")!);
    if (s("p50")) input.serviceP50 = parseDuration(s("p50")!);
    if (s("p95")) input.serviceP95 = parseDuration(s("p95")!);
    if (s("cores")) input.cpuCores = numArg("cores", s("cores")!);
    if (s("cpu-share")) input.cpuShare = parseFraction(s("cpu-share")!);
    if (s("terminate-timeout")) input.terminateTimeout = parseDuration(s("terminate-timeout")!);
    if (s("read-timeout")) input.readTimeout = parseDuration(s("read-timeout")!);
    if (s("backlog")) input.backlog = int("backlog", s("backlog")!);
    if (s("burst")) {
      const m = /^(\d+(?:\.\d+)?)x(\d+(?:\.\d+)?)s?$/i.exec(s("burst")!);
      if (!m) throw new RangeError(`--burst expects MULTxSECONDS like 2.5x60, got "${s("burst")}"`);
      input.burstMultiplier = +m[1]!;
      input.burstSeconds = +m[2]!;
    }
    if (s("target-p95-wait")) input.targetP95Wait = parseDuration(s("target-p95-wait")!);
    if (s("max-errors")) input.max504Share = parseFraction(s("max-errors")!);
    if (s("growth")) input.growth = parseFraction(s("growth")!);
    if (s("pools")) input.pools = int("pools", s("pools")!);
    if (s("pool-name")) input.poolName = s("pool-name")!;
    if (s("seed")) input.seed = int("seed", s("seed")!);
  });

  const p = u(() => plan(input));
  const config = poolConfig(p, VERSION);
  if (s("config")) writeFileSync(s("config")!, config);
  if (v.json) out(JSON.stringify({ version: VERSION, notes, ...planJson(p), config }, jsonReplacer, 2));
  else out(renderPlan(p, notes, config));
  return p.verdict === "ok" ? 0 : 1;
}

function readStatus(path: string): StatusFacts {
  try {
    return parseFpmStatus(readText(path));
  } catch (e) {
    if (e instanceof SyntaxError) throw new InputError(`${path}: ${e.message}`);
    throw e;
  }
}

/** JSON cannot carry Infinity; write null and let the consumer read "unbounded". */
function jsonReplacer(_k: string, val: unknown): unknown {
  if (typeof val === "number" && !Number.isFinite(val)) return null;
  if (val instanceof Float64Array) return Array.from(val);
  return val;
}

function planJson(p: Plan) {
  return {
    verdict: p.verdict,
    input: p.input,
    lambda: p.lambda,
    lambdaNow: p.lambdaNow,
    service: p.service,
    offeredLoad: p.offeredLoad,
    memory: p.memory,
    cpu: p.cpu,
    required: p.required,
    settings: p.settings,
    findings: p.findings,
    sim: p.sim,
    rows: p.rows.map((r) => ({
      workers: r.workers,
      memoryMiB: r.memoryMiB,
      fitsMemory: r.fitsMemory,
      meetsTarget: r.meetsTarget,
      erlang: { pWait: r.erlang.pWait, meanWait: r.erlang.meanWait, p95Wait: r.erlang.p95Wait, p99Wait: r.erlang.p99Wait, utilization: r.erlang.utilization },
      steady: strip(r.steady),
      burst: r.burst ? strip(r.burst) : null,
    })),
  };
}

function strip<T extends { timeline?: unknown }>(r: T): Omit<T, "timeline"> {
  const { timeline: _t, ...rest } = r;
  return rest;
}

function renderPlan(p: Plan, notes: string[], config: string): string {
  const i = p.input;
  const L: string[] = [];
  const mark = { ok: "ok  ", info: "info", warn: "WARN", fail: "FAIL" } as const;
  L.push(`Verdict: ${p.verdict.toUpperCase()}  pm = ${p.settings.pm}, pm.max_children = ${p.settings.maxChildren}`);
  L.push("");
  L.push(`Load      ${i.peakRps} req/s x ${fmtPct(i.uncachedShare, 0)} uncached x ${1 + i.growth} growth = ${p.lambda.toFixed(1)} req/s to PHP`);
  L.push(`Service   p50 ${fmtMs(i.serviceP50)}, p95 ${fmtMs(i.serviceP95)} -> lognormal mean ${fmtMs(p.service.mean)}, p99 ${fmtMs(p.service.p99)}, SCV ${p.service.scv.toFixed(2)}`);
  L.push(`Offered   ${p.offeredLoad.toFixed(2)} busy workers on average`);
  L.push(`Memory    ${fmtMiB(i.ramMiB)} - ${fmtMiB(p.memory.reservedMiB)} reserved = ${fmtMiB(p.memory.budgetMiB)} / ${i.workerMiB.toFixed(1)} MiB (${i.workerMetric}) = cap ${p.memory.cap} workers`);
  L.push(`CPU       ${p.cpu.demandCores.toFixed(1)} of ${i.cpuCores} cores at peak (${fmtPct(p.cpu.utilization, 0)}), ${fmtPct(p.cpu.burstUtilization, 0)} in the burst`);
  L.push(`Needed    Erlang C ${fin(p.required.erlang)}, simulation ${fin(p.required.sim)} (target p95 wait ${fmtMs(i.targetP95Wait)}, errors <= ${fmtPct(i.max504Share, 2)})`);
  for (const n of notes) L.push(`Note      ${n}`);
  L.push("");
  for (const f of p.findings) L.push(`[${mark[f.level]}] ${f.title}\n       ${f.detail}`);
  L.push("");
  L.push(`Simulation: seed ${p.sim.seed}, ${p.sim.steadyRequests} steady requests over ${Math.round(p.sim.steadySeconds)} s` + (p.sim.burstEpisodes ? `, ${p.sim.burstRequests} burst requests in ${p.sim.burstEpisodes} episodes` : ""));
  L.push(`${pad("workers", 7)} ${pad("mem", 9)} | ${pad("ErlangC P(wait)", 15)} ${pad("p95 wait", 9)} | ${pad("sim P(wait)", 11)} ${pad("p95", 9)} ${pad("p99", 9)} | ${pad("burst p95", 9)} ${pad("errors", 7)}`);
  const keep = pickRows(p);
  for (const r of keep) {
    const b = r.burst;
    const flag = r.workers === p.settings.maxChildren ? " <" : r.fitsMemory ? "" : " (over memory)";
    L.push(
      `${pad(r.workers, 7)} ${pad(fmtMiB(r.memoryMiB), 9)} | ${pad(fmtPct(r.erlang.pWait), 15)} ${pad(fmtMs(r.erlang.p95Wait), 9)} | ${pad(fmtPct(r.steady.pWait), 11)} ${pad(fmtMs(r.steady.p95Wait), 9)} ${pad(fmtMs(r.steady.p99Wait), 9)} | ${pad(b ? fmtMs(b.p95Wait) : "-", 9)} ${pad(b ? fmtPct(b.share504 + b.share502Killed + b.shareRejected, 2) : "-", 7)}${flag}`,
    );
  }
  L.push("");
  L.push("Pool config:");
  L.push(config);
  return L.join("\n");
}

function fin(n: number): string {
  return Number.isFinite(n) ? String(n) : "none in range";
}

/** About 14 rows around the interesting part of the curve. */
function pickRows(p: Plan) {
  const rows = p.rows;
  const lo = Math.max(1, Math.floor(p.offeredLoad));
  const hi = Math.max(p.settings.maxChildren, Number.isFinite(p.required.sim) ? p.required.sim : 0) + 4;
  const window = rows.filter((r) => r.workers >= lo && r.workers <= hi);
  if (window.length <= 14) return window;
  const step = Math.ceil(window.length / 14);
  return window.filter((r, k) => k % step === 0 || r.workers === p.settings.maxChildren || r.workers === p.required.sim || r.workers === p.required.erlang);
}

async function readLog(path: string): Promise<LogCollector> {
  const c = new LogCollector();
  let stream: NodeJS.ReadableStream;
  try {
    const raw = path === "-" ? process.stdin : createReadStream(path);
    stream = path.endsWith(".gz") ? raw.pipe(createGunzip()) : raw;
    const rl = createInterface({ input: stream, crlfDelay: Infinity });
    for await (const line of rl) c.push(line);
  } catch (e) {
    throw new InputError(`cannot read ${path}: ${(e as Error).message}`);
  }
  return c;
}

async function cmdReplay(args: string[]): Promise<number> {
  const { values: v, positionals } = parse(args, {
    workers: { type: "string" }, scale: { type: "string" }, "terminate-timeout": { type: "string" },
    "read-timeout": { type: "string" }, backlog: { type: "string" }, seed: { type: "string" },
  });
  if (v.help) { out(HELP); return 0; }
  const file = positionals[0];
  if (!file) throw new UsageError("replay needs a log file (or - for stdin)");
  const seed = v.seed ? Number(v.seed) : 1;
  if (!Number.isInteger(seed)) throw new UsageError("--seed must be an integer");
  const scale = v.scale ? Number(v.scale) : 1;
  if (!Number.isFinite(scale) || !(scale > 0)) throw new UsageError("--scale must be a finite number > 0");
  const backlog = v.backlog ? Number(v.backlog) : 511;
  if (!Number.isInteger(backlog) || backlog < 1) throw new UsageError("--backlog must be an integer >= 1");
  const terminateTimeout = v["terminate-timeout"] ? u(() => parseDuration(v["terminate-timeout"] as string)) : 60;
  const readTimeout = v["read-timeout"] ? u(() => parseDuration(v["read-timeout"] as string)) : 60;
  if (!Number.isFinite(readTimeout) || !(readTimeout > 0)) throw new UsageError("--read-timeout must be > 0");
  if (!Number.isFinite(terminateTimeout) || !(terminateTimeout >= 0)) throw new UsageError("--terminate-timeout must be >= 0");
  const explicitWorkers = v.workers ? u(() => parseWorkerList(v.workers as string)) : null;
  const c = await readLog(file);
  if (!c.parsed) throw new InputError(`no parseable lines in ${file} (${c.errorCount} errors${c.errors[0] ? `, first: line ${c.errors[0].line}: ${c.errors[0].reason}` : ""})`);
  const s = summarize(c);
  if (!s.php) throw new InputError("no request in the log has an upstream time; add $upstream_response_time to the log format");
  const trace = traceWorkload(c, seed);
  const w = scale === 1 ? trace : scaledWorkload(trace, scale, seed + 1);
  const peakA = s.peakRate * scale * s.meanService;
  const workers = explicitWorkers ?? u(() => parseWorkerList(`${Math.max(1, Math.floor(peakA * 0.7))}..${Math.ceil(peakA * 2.2) + 6}:${Math.max(1, Math.ceil((peakA * 1.5 + 6) / 16))}`));
  const opts = { backlog, terminateTimeout, readTimeout };
  const rows = replay(w, workers, opts, { meanRate: s.meanRate * scale, peakRate: s.peakRate * scale, meanService: s.meanService });
  if (v.json) {
    out(JSON.stringify({ version: VERSION, file, seed, scale, mode: scale === 1 ? "trace" : "resampled", summary: { ...s, rate: s.rate }, options: opts, rows: rows.map((r) => ({ ...r, sim: strip(r.sim) })) }, jsonReplacer, 2));
    return 0;
  }
  out(renderReplay(s, rows, scale, seed));
  return 0;
}

function renderReplay(s: ReturnType<typeof summarize>, rows: ReplayRow[], scale: number, seed: number): string {
  const L: string[] = [];
  L.push(`Log: ${s.lines} lines, ${s.parsed} parsed, ${s.errorCount} skipped; ${(s.span / 3600).toFixed(2)} h`);
  for (const e of s.errors.slice(0, 3)) L.push(`  skipped line ${e.line}: ${e.reason}`);
  L.push(`PHP requests: ${s.php} (${fmtPct(s.php / Math.max(1, s.parsed))}); served by nginx: ${s.servedByNginx}`);
  L.push(`PHP rate: mean ${s.meanRate.toFixed(2)}/s, busiest minute ${s.peakRate.toFixed(2)}/s, busiest 10 s ${s.peak10sRate.toFixed(2)}/s`);
  L.push(`Upstream time: mean ${fmtMs(s.meanService)}, SCV ${s.serviceScv.toFixed(2)}${s.wholeSecondTimestamps ? "; whole-second timestamps spread uniformly (seeded)" : ""}`);
  L.push("");
  L.push(`${pad("class", 14, false)} ${pad("requests", 9)} ${pad("to PHP", 8)} ${pad("share", 7)} ${pad("p50", 8)} ${pad("p95", 8)} ${pad("worker-s", 9)}`);
  for (const c of s.classes) L.push(`${pad(c.cls, 14, false)} ${pad(c.requests, 9)} ${pad(c.php, 8)} ${pad(fmtPct(c.phpShare), 7)} ${pad(c.php ? fmtMs(c.p50) : "-", 8)} ${pad(c.php ? fmtMs(c.p95) : "-", 8)} ${pad(Math.round(c.workerSeconds), 9)}`);
  if (s.topAjaxActions.length) L.push(`admin-ajax actions by worker time: ${s.topAjaxActions.slice(0, 5).map((a) => `${a.action} ${Math.round(a.workerSeconds)}s`).join(", ")}`);
  L.push("");
  L.push(`Replay (${scale === 1 ? "exact trace" : `resampled at ${scale}x`}, seed ${seed}). Erlang C columns use the mean rate and the busiest minute:`);
  L.push(`${pad("workers", 7)} | ${pad("P(wait)", 8)} ${pad("p95 wait", 9)} ${pad("p99 wait", 9)} ${pad("max wait", 9)} ${pad("504", 7)} ${pad("refused", 7)} | ${pad("ErlangC mean", 12)} ${pad("ErlangC peak", 12)}`);
  for (const r of rows) {
    const m = r.sim;
    L.push(`${pad(r.workers, 7)} | ${pad(fmtPct(m.pWait), 8)} ${pad(fmtMs(m.p95Wait), 9)} ${pad(fmtMs(m.p99Wait), 9)} ${pad(fmtMs(m.maxWait), 9)} ${pad(fmtPct(m.share504, 2), 7)} ${pad(fmtPct(m.shareRejected, 2), 7)} | ${pad(fmtMs(r.erlangMeanRate.p95Wait), 12)} ${pad(fmtMs(r.erlangPeakMinute.p95Wait), 12)}`);
  }
  return L.join("\n");
}

function cmdMemory(args: string[]): number {
  const { values: v, positionals } = parse(args, { metric: { type: "string" } });
  if (v.help) { out(HELP); return 0; }
  const file = positionals[0] ?? "-";
  const metricArg = v.metric as MemMetric | undefined;
  if (metricArg && !["pss", "rss", "uss"].includes(metricArg)) throw new UsageError("--metric must be pss, rss or uss");
  const parsed = parseMemory(readText(file));
  const metric = metricArg ?? parsed.metric;
  const st = memoryStats(parsed, metric ?? null);
  if (!st) throw new InputError(`no worker memory values found in ${file}`);
  if (v.json) {
    out(JSON.stringify({ version: VERSION, stats: st, excludedMaster: parsed.excludedMaster, skipped: parsed.skipped, samples: parsed.samples.length }, null, 2));
    return 0;
  }
  const L = [
    `${st.count} workers, metric ${st.metric.toUpperCase()}${parsed.excludedMaster ? `, ${parsed.excludedMaster} master process excluded` : ""}${parsed.skipped.length ? `, ${parsed.skipped.length} lines skipped` : ""}`,
    `MiB: min ${st.min.toFixed(1)}  p50 ${st.p50.toFixed(1)}  p90 ${st.p90.toFixed(1)}  p95 ${st.p95.toFixed(1)}  max ${st.max.toFixed(1)}  mean ${st.mean.toFixed(1)}`,
    `Plan with: --worker-mem ${Math.ceil(st.p95)}M  (p95; workers grow until pm.max_requests recycles them)`,
  ];
  if (st.metric === "rss") L.push("RSS counts shared pages (OPcache, libraries) in every worker, so it overstates the total. smem -P php-fpm gives PSS.");
  out(L.join("\n"));
  return 0;
}

function cmdStatus(args: string[]): number {
  const { values: v, positionals } = parse(args, {});
  if (v.help) { out(HELP); return 0; }
  const f = readStatus(positionals[0] ?? "-");
  if (v.json) {
    out(JSON.stringify({ version: VERSION, ...f }, jsonReplacer, 2));
    return 0;
  }
  const L = [
    `Pool ${f.pool} (pm ${f.processManager}), up ${(f.uptimeSeconds / 3600).toFixed(1)} h, ${f.acceptedConn} requests accepted (${f.lifetimeMeanRate.toFixed(2)}/s lifetime average)`,
    `Workers: ${f.activeProcesses} active / ${f.totalProcesses} total now, max active ${f.maxActiveProcesses}, max children reached ${f.maxChildrenReached}`,
    `Listen queue: ${f.listenQueue} now, max ${f.maxListenQueue}, backlog ${f.listenQueueLen}; slow requests ${f.slowRequests}`,
  ];
  if (f.serviceP50 !== undefined) L.push(`Last request of ${f.sampledRequests} idle workers: duration p50 ${fmtMs(f.serviceP50)}, p95 ${fmtMs(f.serviceP95 ?? 0)}`);
  if (f.cpuShare !== undefined) L.push(`CPU share of wall time: ${fmtPct(f.cpuShare, 0)} (use as --cpu-share)`);
  if (f.lastRequestMemoryP95 !== undefined) L.push(`Last request memory p95: ${f.lastRequestMemoryP95.toFixed(1)} MiB (PHP allocator peak, not RSS; measure workers with smem for --worker-mem)`);
  for (const w of f.warnings) L.push(`! ${w}`);
  out(L.join("\n"));
  return 0;
}

function cmdSample(args: string[]): number {
  const { values: v } = parse(args, { seed: { type: "string" }, hours: { type: "string" }, rps: { type: "string" }, fractional: { type: "boolean" } });
  if (v.help) { out(HELP); return 0; }
  const o = { ...DEFAULT_SYNTH };
  if (v.seed) o.seed = Number(v.seed);
  if (v.hours) o.hours = Number(v.hours);
  if (v.rps) o.peakRps = Number(v.rps);
  if (v.fractional) o.fractional = true;
  if (![o.seed, o.hours, o.peakRps].every((x) => Number.isFinite(x) && x > 0)) throw new UsageError("--seed, --hours and --rps must be positive numbers");
  o.burstAtHour = Math.min(o.burstAtHour, o.hours / 2);
  for (const line of synthLog(o)) process.stdout.write(line + "\n");
  return 0;
}

main(process.argv.slice(2)).then(
  (code) => { process.exitCode = code; },
  (e: unknown) => {
    if (e instanceof UsageError) { process.stderr.write(`error: ${e.message}\n`); process.exitCode = 2; }
    else if (e instanceof InputError) { process.stderr.write(`error: ${e.message}\n`); process.exitCode = 3; }
    else { process.stderr.write(`internal error: ${(e as Error).stack ?? e}\n`); process.exitCode = 70; }
  },
);
