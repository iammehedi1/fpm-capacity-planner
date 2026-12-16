// Seeded random numbers. Same seed gives the same stream in Node and in the browser
// (only 32-bit integer ops, Math.log/exp/sqrt/cos on V8).

export type Rand = () => number;

/** splitmix32: expands one 32-bit seed into well-mixed state words. */
function splitmix32(seed: number): () => number {
  let s = seed >>> 0;
  return () => {
    s = (s + 0x9e3779b9) >>> 0;
    let z = s;
    z = Math.imul(z ^ (z >>> 16), 0x85ebca6b) >>> 0;
    z = Math.imul(z ^ (z >>> 13), 0xc2b2ae35) >>> 0;
    return (z ^ (z >>> 16)) >>> 0;
  };
}

/** xoshiro128** returning uniforms in [0, 1). */
export function createRng(seed: number): Rand {
  const sm = splitmix32(seed);
  let a = sm(), b = sm(), c = sm(), d = sm();
  if ((a | b | c | d) === 0) a = 1;
  return () => {
    const r = Math.imul(rotl(Math.imul(b, 5), 7), 9) >>> 0;
    const t = b << 9;
    c ^= a; d ^= b; b ^= c; a ^= d;
    c ^= t;
    d = rotl(d, 11);
    return r / 4294967296;
  };
}

function rotl(x: number, k: number): number {
  return (x << k) | (x >>> (32 - k));
}

/** Uniform in (0, 1], safe for log(). */
export function openUniform(rand: Rand): number {
  return 1 - rand();
}

export function exponential(rand: Rand, mean: number): number {
  return -Math.log(openUniform(rand)) * mean;
}

/** Standard normal via Box-Muller (one value per call; simple beats clever here). */
export function standardNormal(rand: Rand): number {
  const u1 = openUniform(rand);
  const u2 = rand();
  return Math.sqrt(-2 * Math.log(u1)) * Math.cos(2 * Math.PI * u2);
}

/** Poisson count, inversion for small means, normal approximation above 500. */
export function poisson(rand: Rand, mean: number): number {
  if (mean <= 0) return 0;
  if (mean > 500) return Math.max(0, Math.round(mean + Math.sqrt(mean) * standardNormal(rand)));
  const limit = Math.exp(-mean);
  let k = 0;
  let p = rand();
  while (p > limit) {
    k++;
    p *= rand();
  }
  return k;
}
