// Read PHP-FPM's status page in JSON (`/status?json&full`) and pull out the measured values
// the planner can use. Every derived value says where it came from and how far to trust it.

import { pct } from "./queue-sim.js";

export interface StatusFacts {
  pool: string;
  processManager: string;
  uptimeSeconds: number;
  acceptedConn: number;
  /** accepted conn / start since: a lifetime average, nights included. */
  lifetimeMeanRate: number;
  activeProcesses: number;
  totalProcesses: number;
  maxActiveProcesses: number;
  maxChildrenReached: number;
  listenQueue: number;
  maxListenQueue: number;
  /** Effective listen backlog FPM reports (min of listen.backlog and somaxconn). */
  listenQueueLen: number;
  slowRequests: number;
  /** From idle workers' last request (finished requests only). */
  sampledRequests: number;
  serviceP50?: number;
  serviceP95?: number;
  /** Mean share of the last request's wall time spent on CPU (0..1). */
  cpuShare?: number;
  /** PHP allocator peak of the last request, MiB. Not RSS: no OPcache, no binary, no libs. */
  lastRequestMemoryP95?: number;
  warnings: string[];
}

type Json = Record<string, unknown>;

function num(o: Json, key: string): number {
  const v = o[key];
  return typeof v === "number" && Number.isFinite(v) ? v : NaN;
}

export function parseFpmStatus(text: string): StatusFacts {
  let o: Json;
  try {
    o = JSON.parse(text) as Json;
  } catch (e) {
    throw new SyntaxError(`not JSON: ${(e as Error).message}. Fetch /status?json&full (the json flag matters).`);
  }
  if (typeof o !== "object" || o === null || !("accepted conn" in o)) {
    throw new SyntaxError('no "accepted conn" key: this does not look like PHP-FPM status JSON');
  }
  const accepted = num(o, "accepted conn");
  const uptime = num(o, "start since");
  if (!Number.isFinite(accepted) || !Number.isFinite(uptime)) {
    throw new SyntaxError('no numeric "accepted conn" or "start since": this does not look like PHP-FPM status JSON');
  }
  const warnings: string[] = [];
  const rawProcs = o.processes;
  const procs = Array.isArray(rawProcs) ? (rawProcs as unknown[]).filter((p): p is Json => typeof p === "object" && p !== null) : [];
  if (!procs.length) warnings.push("no per-process data: add &full to the status URL to sample request durations, CPU and memory");

  const idle = procs.filter((p) => String(p.state).toLowerCase() === "idle" && num(p, "requests") > 0);
  const dur = Float64Array.from(idle.map((p) => num(p, "request duration") / 1e6).filter((x) => x > 0)).sort();
  const cpu = idle.map((p) => num(p, "last request cpu")).filter((x) => Number.isFinite(x) && x >= 0);
  const mem = Float64Array.from(idle.map((p) => num(p, "last request memory") / 1048576).filter((x) => x > 0)).sort();

  const facts: StatusFacts = {
    pool: String(o.pool ?? "?"),
    processManager: String(o["process manager"] ?? "?"),
    uptimeSeconds: uptime,
    acceptedConn: accepted,
    lifetimeMeanRate: uptime > 0 ? accepted / uptime : NaN,
    activeProcesses: num(o, "active processes"),
    totalProcesses: num(o, "total processes"),
    maxActiveProcesses: num(o, "max active processes"),
    maxChildrenReached: num(o, "max children reached"),
    listenQueue: num(o, "listen queue"),
    maxListenQueue: num(o, "max listen queue"),
    listenQueueLen: num(o, "listen queue len"),
    slowRequests: num(o, "slow requests"),
    sampledRequests: dur.length,
    warnings,
  };
  if (dur.length) {
    facts.serviceP50 = pct(dur, 0.5);
    facts.serviceP95 = pct(dur, 0.95);
    if (dur.length < 20) warnings.push(`service times come from only ${dur.length} finished requests (one per idle worker); prefer access-log upstream times`);
  }
  if (cpu.length) facts.cpuShare = Math.min(1, cpu.reduce((a, b) => a + b, 0) / cpu.length / 100);
  if (mem.length) facts.lastRequestMemoryP95 = pct(mem, 0.95);
  if (facts.maxChildrenReached > 0) warnings.push(`max children reached ${facts.maxChildrenReached} times since start: the pool has run out of workers`);
  if (facts.maxListenQueue > 0) warnings.push(`max listen queue ${facts.maxListenQueue}: requests have waited in the socket backlog`);
  if (uptime > 0 && uptime < 3600) warnings.push("pool uptime under 1 hour: counters do not cover a full traffic cycle");
  return facts;
}
