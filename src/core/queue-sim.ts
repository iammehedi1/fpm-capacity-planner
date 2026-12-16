// Deterministic FCFS multi-server queue (G/G/c) for one PHP-FPM pool.
//
// Each accepted request takes the worker that frees up first. Because service is
// first-come-first-served, start times are non-decreasing, so the queue length seen by
// an arrival is the number of earlier accepted requests that have not started yet.
// That makes the whole run O(n log c) with no event list.
//
// What it models, on purpose:
// - listen.backlog: an arrival that finds `backlog` requests already waiting is refused
//   (nginx logs connect() failed / 502).
// - request_terminate_timeout: FPM kills the worker after T seconds of execution (502),
//   so a worker is never busy longer than T.
// - fastcgi_read_timeout: nginx returns 504 when wait + execution exceeds it. The request
//   still runs to completion (or to T): PHP does not notice the client left until it writes
//   output, so a 504 does not free capacity. This is why a saturated pool stays saturated.

export interface SimOptions {
  workers: number;
  /** Max requests waiting in the socket backlog. Default Infinity. */
  backlog?: number;
  /** request_terminate_timeout in seconds; 0 or undefined = off. */
  terminateTimeout?: number;
  /** nginx fastcgi_read_timeout in seconds; 0 or undefined = off. */
  readTimeout?: number;
  /** Requests arriving before this time (s) are simulated but not counted. */
  warmup?: number;
  /** Which arrivals count in the statistics (overrides warmup). All arrivals are still simulated. */
  measure?: (t: number) => boolean;
  /** Width of timeline bins in seconds; 0 = no timeline. */
  timelineBin?: number;
}

export interface TimelineBin {
  t: number;
  arrivals: number;
  maxQueue: number;
  meanWait: number;
  errors: number;
}

export interface SimResult {
  workers: number;
  requests: number;
  /** Share of served requests that waited for a worker at all. */
  pWait: number;
  meanWait: number;
  p50Wait: number;
  p95Wait: number;
  p99Wait: number;
  maxWait: number;
  /** nginx fastcgi_read_timeout exceeded (504). */
  share504: number;
  /** Killed by request_terminate_timeout (502). */
  share502Killed: number;
  /** Refused because the listen backlog was full (502). */
  shareRejected: number;
  /** Busy worker-seconds / (workers * measured span). */
  utilization: number;
  maxQueue: number;
  timeline?: TimelineBin[];
}

const EPS = 1e-9;

export function simulate(arrivals: Float64Array, service: Float64Array, opts: SimOptions): SimResult {
  const n = arrivals.length;
  if (service.length !== n) throw new RangeError("arrivals and service must have the same length");
  const c = opts.workers;
  if (!Number.isInteger(c) || c < 1) throw new RangeError("workers must be an integer >= 1");
  const backlog = opts.backlog ?? Infinity;
  const term = opts.terminateTimeout && opts.terminateTimeout > 0 ? opts.terminateTimeout : Infinity;
  const readTo = opts.readTimeout && opts.readTimeout > 0 ? opts.readTimeout : Infinity;
  const warmup = opts.warmup ?? 0;
  const bin = opts.timelineBin ?? 0;

  const free = new Float64Array(c); // min-heap of times each worker becomes free
  const starts = new Float64Array(n); // start times of accepted requests, in order
  let accepted = 0;
  let head = 0; // first accepted request that had not started at the current arrival

  const waits = new Float64Array(n);
  let counted = 0, servedCount = 0, waitedCount = 0, waitSum = 0, maxWait = 0;
  const binServed: number[] = [];
  let n504 = 0, n502 = 0, nRejected = 0, busy = 0, maxQueue = 0;
  let firstCounted = NaN, lastCounted = 0;

  const timeline: TimelineBin[] = [];
  const binAt = (t: number): TimelineBin => {
    const i = Math.floor(t / bin);
    while (timeline.length <= i) timeline.push({ t: timeline.length * bin, arrivals: 0, maxQueue: 0, meanWait: 0, errors: 0 });
    return timeline[i]!;
  };

  let prev = -Infinity;
  for (let i = 0; i < n; i++) {
    const t = arrivals[i]!;
    if (t < prev) throw new RangeError(`arrivals must be sorted (index ${i})`);
    prev = t;
    while (head < accepted && starts[head]! <= t) head++;
    const queued = accepted - head;
    const measured = opts.measure ? opts.measure(t) : t >= warmup;
    const b = bin > 0 ? binAt(t) : undefined;
    if (b) {
      b.arrivals++;
      if (queued > b.maxQueue) b.maxQueue = queued;
    }
    if (measured) {
      if (Number.isNaN(firstCounted)) firstCounted = t;
      lastCounted = t;
      counted++;
      if (queued > maxQueue) maxQueue = queued;
    }
    if (queued >= backlog) {
      if (measured) nRejected++;
      if (b) b.errors++;
      continue;
    }
    const start = Math.max(t, free[0]!);
    const s = service[i]!;
    const runs = Math.min(s, term);
    // Replace the heap root with this worker's next free time and sift down.
    siftDown(free, c, start + runs);
    starts[accepted++] = start;

    const wait = start - t;
    if (b) {
      b.meanWait += wait; // summed here, divided at the end
      const k = Math.round(b.t / bin);
      binServed[k] = (binServed[k] ?? 0) + 1;
    }
    if (measured) {
      waits[servedCount++] = wait;
      busy += runs;
      waitSum += wait;
      if (wait > EPS) waitedCount++;
      if (wait > maxWait) maxWait = wait;
      if (wait + runs > readTo) n504++;
      else if (s > term) n502++;
    }
    if (b && (wait + runs > readTo || s > term)) b.errors++;
  }

  const served = waits.subarray(0, servedCount).slice().sort();
  // Utilization over the measured span (approximate when the measured windows are not contiguous).
  const span = Math.max(EPS, lastCounted - (Number.isNaN(firstCounted) ? 0 : firstCounted));
  if (bin > 0) {
    timeline.forEach((b, k) => {
      const servedHere = binServed[k] ?? 0;
      b.meanWait = servedHere ? b.meanWait / servedHere : 0;
    });
  }
  return {
    workers: c,
    requests: counted,
    pWait: servedCount ? waitedCount / servedCount : 0,
    meanWait: servedCount ? waitSum / servedCount : 0,
    p50Wait: pct(served, 0.5),
    p95Wait: pct(served, 0.95),
    p99Wait: pct(served, 0.99),
    maxWait,
    share504: counted ? n504 / counted : 0,
    share502Killed: counted ? n502 / counted : 0,
    shareRejected: counted ? nRejected / counted : 0,
    utilization: Math.min(1, busy / (c * span)),
    maxQueue,
    ...(bin > 0 ? { timeline } : {}),
  };
}

function siftDown(h: Float64Array, size: number, value: number): void {
  let i = 0;
  for (;;) {
    const l = 2 * i + 1;
    if (l >= size) break;
    const r = l + 1;
    const m = r < size && h[r]! < h[l]! ? r : l;
    if (h[m]! >= value) break;
    h[i] = h[m]!;
    i = m;
  }
  h[i] = value;
}

/** Nearest-rank percentile of a sorted array. */
export function pct(sorted: ArrayLike<number>, p: number): number {
  const n = sorted.length;
  if (!n) return 0;
  const idx = Math.min(n - 1, Math.max(0, Math.ceil(p * n) - 1));
  return sorted[idx]!;
}
