// Turn parsed access-log records into a PHP workload and replay it through the queue
// simulation across candidate worker counts.

import { type LogRecord, type ParseError, type RouteClass, ROUTE_CLASSES, ajaxAction, classify, parseLine } from "./accesslog.js";
import { mmc } from "./erlang.js";
import { pct, simulate, type SimOptions, type SimResult } from "./queue-sim.js";
import { createRng, poisson } from "./rng.js";

export interface ClassStats {
  cls: RouteClass;
  requests: number;
  /** Requests that reached PHP (had an upstream time). */
  php: number;
  /** Share of all PHP requests. */
  phpShare: number;
  /** Upstream time percentiles, seconds. */
  p50: number;
  p95: number;
  p99: number;
  mean: number;
  /** Sum of upstream seconds: how much worker time this class consumed. */
  workerSeconds: number;
}

export interface LogSummary {
  lines: number;
  parsed: number;
  errors: ParseError[];
  errorCount: number;
  start: number;
  end: number;
  span: number;
  php: number;
  /** Requests with no upstream time (static, page cache, redirects). */
  servedByNginx: number;
  classes: ClassStats[];
  topAjaxActions: { action: string; requests: number; workerSeconds: number }[];
  /** PHP requests per second, per bin. */
  rate: { binSeconds: number; values: number[] };
  meanRate: number;
  peakRate: number;
  /** Peak 10-second rate, requests/s. */
  peak10sRate: number;
  meanService: number;
  serviceScv: number;
  wholeSecondTimestamps: boolean;
}

export interface Workload {
  /** Seconds from the first request. */
  arrivals: Float64Array;
  /** Upstream (PHP) seconds per request. */
  service: Float64Array;
  classes: Uint8Array;
}

const MAX_ERRORS_KEPT = 20;

/**
 * Parse lines and keep only what replay needs, in compact columns (no paths or user agents),
 * so multi-million-line logs fit in memory. Feed it line by line from a stream.
 */
export class LogCollector {
  time: number[] = [];
  /** Upstream seconds, NaN when nginx served the request itself. */
  upstream: number[] = [];
  cls: number[] = [];
  whole: boolean[] = [];
  /** admin-ajax action per row index. */
  actions = new Map<number, string>();
  errors: ParseError[] = [];
  errorCount = 0;
  lines = 0;

  get parsed(): number {
    return this.time.length;
  }

  push(line: string): void {
    this.lines++;
    if (!line.trim()) return;
    const r = parseLine(line);
    if (typeof r === "string") {
      this.errorCount++;
      if (this.errors.length < MAX_ERRORS_KEPT) this.errors.push({ line: this.lines, reason: r, text: line.slice(0, 160) });
      return;
    }
    this.add(r);
  }

  add(r: LogRecord): void {
    const cls = classify(r.path, r.query);
    if (cls === "admin-ajax") this.actions.set(this.time.length, ajaxAction(r.query) ?? "(no action)");
    this.time.push(r.time);
    this.upstream.push(r.upstreamTime ?? NaN);
    this.cls.push(ROUTE_CLASSES.indexOf(cls));
    this.whole.push(r.wholeSecond);
  }

  /** Row indexes sorted by time (logs are usually ordered, but not always). */
  order(): Uint32Array {
    const idx = new Uint32Array(this.time.length);
    for (let i = 0; i < idx.length; i++) idx[i] = i;
    const t = this.time;
    let sorted = true;
    for (let i = 1; i < t.length; i++) if (t[i]! < t[i - 1]!) { sorted = false; break; }
    return sorted ? idx : idx.sort((a, b) => t[a]! - t[b]!);
  }
}

export function collect(text: string): LogCollector {
  const c = new LogCollector();
  const lines = text.split(/\r?\n/);
  if (lines.length && lines[lines.length - 1] === "") lines.pop(); // trailing newline is not a line
  for (const line of lines) c.push(line);
  return c;
}

export function summarize(c: LogCollector, binSeconds = 60): LogSummary {
  const order = c.order();
  const n = order.length;
  const start = n ? c.time[order[0]!]! : 0;
  const end = n ? c.time[order[n - 1]!]! : 0;
  const span = Math.max(1, end - start + 1);
  const byClass = new Map<RouteClass, { n: number; times: number[] }>();
  for (const k of ROUTE_CLASSES) byClass.set(k, { n: 0, times: [] });
  const ajax = new Map<string, { n: number; s: number }>();
  const nb = Math.max(1, Math.ceil(span / binSeconds));
  const bins = new Array<number>(nb).fill(0);
  const tenS = new Array<number>(Math.ceil(span / 10) + 1).fill(0);
  let php = 0;
  let allWhole = true;
  const svc: number[] = [];
  for (const i of order) {
    const cls = ROUTE_CLASSES[c.cls[i]!]!;
    const e = byClass.get(cls)!;
    e.n++;
    if (!c.whole[i]) allWhole = false;
    const up = c.upstream[i]!;
    if (Number.isNaN(up)) continue;
    const t = c.time[i]!;
    php++;
    e.times.push(up);
    svc.push(up);
    bins[Math.min(nb - 1, Math.floor((t - start) / binSeconds))]!++;
    tenS[Math.floor((t - start) / 10)]!++;
    const a = c.actions.get(i);
    if (a !== undefined) {
      const v = ajax.get(a) ?? { n: 0, s: 0 };
      v.n++;
      v.s += up;
      ajax.set(a, v);
    }
  }
  const classes: ClassStats[] = [];
  for (const [cls, e] of byClass) {
    if (!e.n) continue;
    const t = Float64Array.from(e.times).sort();
    const sum = e.times.reduce((a, b) => a + b, 0);
    classes.push({
      cls,
      requests: e.n,
      php: t.length,
      phpShare: php ? t.length / php : 0,
      p50: pct(t, 0.5),
      p95: pct(t, 0.95),
      p99: pct(t, 0.99),
      mean: t.length ? sum / t.length : 0,
      workerSeconds: sum,
    });
  }
  classes.sort((a, b) => b.workerSeconds - a.workerSeconds);
  const mean = svc.length ? svc.reduce((a, b) => a + b, 0) / svc.length : 0;
  const variance = svc.length ? svc.reduce((a, b) => a + (b - mean) ** 2, 0) / svc.length : 0;
  const rates = bins.map((n) => n / binSeconds);
  return {
    lines: c.lines,
    parsed: c.parsed,
    errors: c.errors,
    errorCount: c.errorCount,
    start,
    end,
    span,
    php,
    servedByNginx: n - php,
    classes,
    topAjaxActions: [...ajax].map(([action, v]) => ({ action, requests: v.n, workerSeconds: v.s })).sort((a, b) => b.workerSeconds - a.workerSeconds).slice(0, 8),
    rate: { binSeconds, values: rates },
    meanRate: php / span,
    peakRate: rates.reduce((m, v) => Math.max(m, v), 0),
    peak10sRate: tenS.reduce((m, v) => Math.max(m, v), 0) / 10,
    meanService: mean,
    serviceScv: mean ? variance / (mean * mean) : 0,
    wholeSecondTimestamps: allWhole,
  };
}

/**
 * Exact trace: real arrival times and real upstream times. Whole-second timestamps are
 * spread uniformly inside their second with a seeded generator, otherwise every request
 * in a second would arrive at once.
 */
export function traceWorkload(c: LogCollector, seed: number): Workload {
  const rand = createRng(seed);
  const rows: { t: number; s: number; c: number }[] = [];
  let start = Infinity;
  for (let i = 0; i < c.parsed; i++) if (!Number.isNaN(c.upstream[i]!)) start = Math.min(start, c.time[i]!);
  for (let i = 0; i < c.parsed; i++) {
    const up = c.upstream[i]!;
    if (Number.isNaN(up)) continue;
    rows.push({ t: c.time[i]! - start + (c.whole[i] ? rand() : 0), s: up, c: c.cls[i]! });
  }
  rows.sort((a, b) => a.t - b.t);
  return {
    arrivals: Float64Array.from(rows, (r) => r.t),
    service: Float64Array.from(rows, (r) => r.s),
    classes: Uint8Array.from(rows, (r) => r.c),
  };
}

/**
 * Scaled replay: keep the log's minute-by-minute shape, multiply the rate by `scale`, draw
 * Poisson arrivals per bin and give each one the upstream time of a random request from the
 * same bin (bootstrap). Keeps the time-varying route mix; scale 1 is a resampled copy.
 */
export function scaledWorkload(trace: Workload, scale: number, seed: number, binSeconds = 60): Workload {
  const rand = createRng(seed);
  const n = trace.arrivals.length;
  if (!n) return trace;
  const span = trace.arrivals[n - 1]! + 1e-9;
  const nb = Math.max(1, Math.ceil(span / binSeconds));
  const binStart = new Int32Array(nb + 1);
  for (let i = 0, b = 0; b <= nb; b++) {
    while (i < n && trace.arrivals[i]! < b * binSeconds) i++;
    binStart[b] = i;
  }
  binStart[nb] = n;
  const t: number[] = [], s: number[] = [], k: number[] = [];
  for (let b = 0; b < nb; b++) {
    const lo = binStart[b]!, hi = binStart[b + 1]!;
    const count = hi - lo;
    if (!count) continue;
    const width = Math.min(binSeconds, span - b * binSeconds);
    const m = poisson(rand, count * scale);
    const times: number[] = [];
    for (let j = 0; j < m; j++) times.push(b * binSeconds + rand() * width);
    times.sort((x, y) => x - y);
    for (const x of times) {
      const pick = lo + Math.floor(rand() * count);
      t.push(x);
      s.push(trace.service[pick]!);
      k.push(trace.classes[pick]!);
    }
  }
  return { arrivals: Float64Array.from(t), service: Float64Array.from(s), classes: Uint8Array.from(k) };
}

export interface ReplayRow {
  workers: number;
  sim: SimResult;
  /** Erlang C with the log's mean rate (what a calculator fed with a daily average says). */
  erlangMeanRate: { pWait: number; p95Wait: number };
  /** Erlang C with the busiest minute's rate. */
  erlangPeakMinute: { pWait: number; p95Wait: number };
}

export function replay(w: Workload, workers: number[], opts: Omit<SimOptions, "workers">, summary: Pick<LogSummary, "meanRate" | "peakRate" | "meanService">): ReplayRow[] {
  return workers.map((c) => {
    const sim = simulate(w.arrivals, w.service, { ...opts, workers: c });
    const em = summary.meanService > 0 ? mmc(summary.meanRate, summary.meanService, c) : null;
    const ep = summary.meanService > 0 ? mmc(summary.peakRate, summary.meanService, c) : null;
    return {
      workers: c,
      sim,
      erlangMeanRate: { pWait: em?.pWait ?? 0, p95Wait: em?.p95Wait ?? 0 },
      erlangPeakMinute: { pWait: ep?.pWait ?? 0, p95Wait: ep?.p95Wait ?? 0 },
    };
  });
}

/** "8..64", "8..64:4", "10,20,30" -> sorted unique list. */
export function parseWorkerList(spec: string): number[] {
  const out = new Set<number>();
  for (const part of spec.split(",")) {
    const m = /^\s*(\d+)\s*(?:\.\.\s*(\d+)\s*(?::\s*(\d+))?)?\s*$/.exec(part);
    if (!m) throw new RangeError(`bad worker list "${spec}" (use 8..64, 8..64:4 or 10,20,30)`);
    const a = +m[1]!, b = m[2] ? +m[2] : a, step = m[3] ? +m[3] : 1;
    if (a < 1 || b < a || step < 1) throw new RangeError(`bad worker range "${part}"`);
    if ((b - a) / step > 2000) throw new RangeError("worker range too large (max 2000 values)");
    for (let x = a; x <= b; x += step) out.add(x);
  }
  return [...out].sort((x, y) => x - y);
}
