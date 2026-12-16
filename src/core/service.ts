import { type Rand, exponential, standardNormal } from "./rng.js";

/** z for the 95th percentile of the standard normal. */
export const Z95 = 1.6448536269514722;

export interface Lognormal {
  kind: "lognormal";
  /** Parameters of the underlying normal (natural log of seconds). */
  mu: number;
  sigma: number;
}

export interface Exponential {
  kind: "exponential";
  mean: number;
}

export interface Empirical {
  kind: "empirical";
  /** Observed service times in seconds (resampled with replacement). */
  values: Float64Array;
}

export type ServiceDist = Lognormal | Exponential | Empirical;

/**
 * Fit a lognormal to a measured median and p95 (both in seconds).
 * median = e^mu, p95 = e^(mu + 1.645 sigma).
 */
export function lognormalFromQuantiles(p50: number, p95: number): Lognormal {
  if (!(p50 > 0) || !Number.isFinite(p50)) throw new RangeError("p50 must be a positive number");
  if (!(p95 >= p50) || !Number.isFinite(p95)) throw new RangeError("p95 must be >= p50");
  return { kind: "lognormal", mu: Math.log(p50), sigma: Math.log(p95 / p50) / Z95 };
}

export function mean(d: ServiceDist): number {
  switch (d.kind) {
    case "lognormal":
      return Math.exp(d.mu + (d.sigma * d.sigma) / 2);
    case "exponential":
      return d.mean;
    case "empirical": {
      let s = 0;
      for (const v of d.values) s += v;
      return d.values.length ? s / d.values.length : 0;
    }
  }
}

/** Squared coefficient of variation, Var(S)/E[S]^2. 1 for exponential. */
export function scv(d: ServiceDist): number {
  switch (d.kind) {
    case "lognormal":
      return Math.expm1(d.sigma * d.sigma);
    case "exponential":
      return 1;
    case "empirical": {
      const m = mean(d);
      if (!m) return 0;
      let s = 0;
      for (const v of d.values) s += (v - m) * (v - m);
      return s / d.values.length / (m * m);
    }
  }
}

export function quantile(d: ServiceDist, z: number): number {
  if (d.kind === "lognormal") return Math.exp(d.mu + z * d.sigma);
  throw new Error("quantile() only for lognormal");
}

export function sampler(d: ServiceDist, rand: Rand): () => number {
  switch (d.kind) {
    case "lognormal": {
      const { mu, sigma } = d;
      return () => Math.exp(mu + sigma * standardNormal(rand));
    }
    case "exponential": {
      const m = d.mean;
      return () => exponential(rand, m);
    }
    case "empirical": {
      const v = d.values;
      if (!v.length) throw new Error("empirical distribution has no values");
      return () => v[Math.floor(rand() * v.length)]!;
    }
  }
}
