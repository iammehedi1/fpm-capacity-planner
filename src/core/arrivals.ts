import { type Rand, exponential, poisson } from "./rng.js";

/** Homogeneous Poisson arrivals at `rate` per second over [0, duration). */
export function poissonArrivals(rand: Rand, rate: number, duration: number): Float64Array {
  if (!(rate > 0)) return new Float64Array(0);
  const out: number[] = [];
  let t = exponential(rand, 1 / rate);
  while (t < duration) {
    out.push(t);
    t += exponential(rand, 1 / rate);
  }
  return Float64Array.from(out);
}

/**
 * Non-homogeneous Poisson arrivals with a piecewise-constant rate: rates[i] requests per
 * second during [i*width, (i+1)*width). Given the count in a bin, Poisson arrival times
 * are uniform in that bin, so this is exact for a step-shaped rate.
 */
export function piecewiseArrivals(rand: Rand, rates: ArrayLike<number>, width: number): Float64Array {
  const out: number[] = [];
  for (let i = 0; i < rates.length; i++) {
    const k = poisson(rand, rates[i]! * width);
    const from = out.length;
    for (let j = 0; j < k; j++) out.push(i * width + rand() * width);
    sortTail(out, from);
  }
  return Float64Array.from(out);
}

function sortTail(a: number[], from: number): void {
  if (a.length - from < 2) return;
  const tail = a.splice(from).sort((x, y) => x - y);
  for (const v of tail) a.push(v);
}

export interface BurstProfile {
  /** Steady peak-hour rate reaching PHP, requests/s. */
  rate: number;
  /** Rate multiplier during the burst (1 = no burst). */
  multiplier: number;
  /** Burst length in seconds. */
  duration: number;
  /** Burst start in seconds from the beginning of the run. */
  start: number;
  /** Total simulated time in seconds. */
  horizon: number;
}

/** Steady rate with one rectangular burst, as 1-second bins. */
export function burstRates(p: BurstProfile): Float64Array {
  const n = Math.ceil(p.horizon);
  const r = new Float64Array(n);
  for (let i = 0; i < n; i++) {
    const inBurst = i >= p.start && i < p.start + p.duration;
    r[i] = p.rate * (inBurst ? p.multiplier : 1);
  }
  return r;
}
