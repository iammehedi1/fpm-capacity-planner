// M/M/c (Erlang C) closed forms. a = offered load in Erlangs = lambda * E[S]
// (the mean number of busy workers if nothing queued), c = workers.

/** Erlang B blocking probability by the stable recursion B(k) = aB(k-1) / (k + aB(k-1)). */
export function erlangB(c: number, a: number): number {
  assertArgs(c, a);
  let b = 1;
  for (let k = 1; k <= c; k++) b = (a * b) / (k + a * b);
  return b;
}

/** Erlang C: probability an arriving request has to wait for a worker. 1 when a >= c. */
export function erlangC(c: number, a: number): number {
  assertArgs(c, a);
  if (c === 0 || a >= c) return 1;
  const b = erlangB(c, a);
  const rho = a / c;
  return b / (1 - rho * (1 - b));
}

export interface MMcResult {
  workers: number;
  /** Requests per second reaching PHP. */
  lambda: number;
  /** Mean service time in seconds. */
  meanService: number;
  offeredLoad: number;
  utilization: number;
  stable: boolean;
  pWait: number;
  /** Mean time in the queue over all requests, seconds. Infinity if unstable. */
  meanWait: number;
  /** Mean wait of the requests that do wait, seconds. */
  meanWaitGivenWait: number;
  /** Queue-wait quantiles, seconds. */
  p95Wait: number;
  p99Wait: number;
}

export function mmc(lambda: number, meanService: number, workers: number): MMcResult {
  if (!(lambda >= 0) || !(meanService > 0)) throw new RangeError("lambda >= 0 and meanService > 0 required");
  const a = lambda * meanService;
  const c = workers;
  const stable = a < c;
  const pWait = erlangC(c, a);
  // Waiting time given wait is exponential with rate (c*mu - lambda).
  const drain = c / meanService - lambda;
  const meanWaitGivenWait = stable ? 1 / drain : Infinity;
  return {
    workers: c,
    lambda,
    meanService,
    offeredLoad: a,
    utilization: Math.min(1, a / c),
    stable,
    pWait,
    meanWait: stable ? pWait * meanWaitGivenWait : Infinity,
    meanWaitGivenWait,
    p95Wait: stable ? waitQuantile(pWait, drain, 0.95) : Infinity,
    p99Wait: stable ? waitQuantile(pWait, drain, 0.99) : Infinity,
  };
}

/** P(W > t) = C * exp(-(c*mu - lambda) t). */
export function pWaitExceeds(r: MMcResult, t: number): number {
  if (!r.stable) return 1;
  return r.pWait * Math.exp(-(r.workers / r.meanService - r.lambda) * t);
}

/** Smallest t with P(W > t) <= 1 - p. Zero when fewer than (1-p) of requests wait at all. */
function waitQuantile(pWait: number, drain: number, p: number): number {
  const tail = 1 - p;
  if (pWait <= tail) return 0;
  return Math.log(pWait / tail) / drain;
}

/**
 * Allen-Cunneen G/G/c approximation of the mean wait: scale the M/M/c wait by
 * (ca^2 + cs^2) / 2, where ca^2 and cs^2 are the squared coefficients of variation of
 * inter-arrival and service times. An approximation, not an exact result.
 */
export function allenCunneenMeanWait(m: MMcResult, ca2: number, cs2: number): number {
  return m.meanWait * ((ca2 + cs2) / 2);
}

/** Smallest worker count whose M/M/c queue meets the wait target (seconds) at quantile p95. */
export function minWorkersForP95Wait(lambda: number, meanService: number, targetSeconds: number, limit = 100000): number {
  let c = Math.max(1, Math.floor(lambda * meanService) + 1);
  for (; c <= limit; c++) {
    if (mmc(lambda, meanService, c).p95Wait <= targetSeconds) return c;
  }
  return Infinity;
}

function assertArgs(c: number, a: number): void {
  if (!Number.isInteger(c) || c < 0) throw new RangeError(`workers must be a non-negative integer, got ${c}`);
  if (!(a >= 0) || !Number.isFinite(a)) throw new RangeError(`offered load must be a finite non-negative number, got ${a}`);
}
