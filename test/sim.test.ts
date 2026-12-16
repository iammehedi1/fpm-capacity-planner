import { test } from "node:test";
import assert from "node:assert/strict";
import { piecewiseArrivals, poissonArrivals } from "../src/core/arrivals.js";
import { mmc } from "../src/core/erlang.js";
import { simulate } from "../src/core/queue-sim.js";
import { createRng, standardNormal } from "../src/core/rng.js";
import { lognormalFromQuantiles, mean, sampler, scv } from "../src/core/service.js";
import { close } from "./helpers.js";

function workload(seed: number, lambda: number, n: number, draw: (r: () => number) => () => number) {
  const arr = poissonArrivals(createRng(seed), lambda, n / lambda);
  const next = draw(createRng(seed + 1000));
  return { arr, svc: Float64Array.from(arr, () => next()) };
}

test("rng is deterministic per seed and roughly uniform / normal", () => {
  const a = createRng(7), b = createRng(7), c = createRng(8);
  const xa = Array.from({ length: 5 }, a), xb = Array.from({ length: 5 }, b), xc = Array.from({ length: 5 }, c);
  assert.deepEqual(xa, xb);
  assert.notDeepEqual(xa, xc);
  const r = createRng(1);
  let s = 0, s2 = 0;
  const n = 200000;
  for (let i = 0; i < n; i++) { const z = standardNormal(r); s += z; s2 += z * z; }
  assert.ok(Math.abs(s / n) < 0.01);
  assert.ok(Math.abs(s2 / n - 1) < 0.01);
});

test("lognormal fit reproduces the quantiles it was given", () => {
  const d = lognormalFromQuantiles(0.16, 0.9);
  const next = sampler(d, createRng(3));
  const v = Float64Array.from({ length: 200000 }, next).sort();
  close(v[100000]!, 0.16, 0.02, "median");
  close(v[190000]!, 0.9, 0.03, "p95");
  close(v.reduce((x, y) => x + y, 0) / v.length, mean(d), 0.03, "mean");
  assert.throws(() => lognormalFromQuantiles(0.5, 0.2), RangeError);
  assert.equal(scv(lognormalFromQuantiles(0.2, 0.2)), 0);
});

test("simulation is reproducible: same seed, same numbers", () => {
  const d = lognormalFromQuantiles(0.1, 0.5);
  const w1 = workload(11, 50, 20000, (r) => sampler(d, r));
  const w2 = workload(11, 50, 20000, (r) => sampler(d, r));
  assert.deepEqual(simulate(w1.arr, w1.svc, { workers: 8 }), simulate(w2.arr, w2.svc, { workers: 8 }));
  const w3 = workload(12, 50, 20000, (r) => sampler(d, r));
  assert.notDeepEqual(simulate(w1.arr, w1.svc, { workers: 8 }).p95Wait, simulate(w3.arr, w3.svc, { workers: 8 }).p95Wait);
});

test("converges to Erlang C for M/M/c", () => {
  const lambda = 40, meanS = 0.25;
  for (const c of [11, 12, 14]) {
    const w = workload(c, lambda, 600000, (r) => () => -Math.log(1 - r()) * meanS);
    const sim = simulate(w.arr, w.svc, { workers: c, warmup: 200 });
    const ref = mmc(lambda, meanS, c);
    assert.ok(Math.abs(sim.pWait - ref.pWait) < 0.015, `P(wait) c=${c}: sim ${sim.pWait} vs ${ref.pWait}`);
    close(sim.meanWait, ref.meanWait, 0.08, `mean wait c=${c}`);
    close(sim.utilization, ref.utilization, 0.01, `utilization c=${c}`);
  }
});

test("converges to Pollaczek-Khinchine for M/G/1 with lognormal service", () => {
  // Wq = lambda E[S^2] / (2 (1 - rho)), E[S^2] = exp(2 mu + 2 sigma^2)
  const d = lognormalFromQuantiles(0.1, 0.2);
  const es = mean(d);
  const es2 = Math.exp(2 * d.mu + 2 * d.sigma * d.sigma);
  const lambda = 0.7 / es;
  const w = workload(5, lambda, 800000, (r) => sampler(d, r));
  const sim = simulate(w.arr, w.svc, { workers: 1, warmup: 1000 });
  close(sim.meanWait, (lambda * es2) / (2 * (1 - 0.7)), 0.05, "P-K mean wait");
});

test("matches a naive event-by-event reference on random small cases", () => {
  // Reference: scan workers for the earliest free one (O(n c)), FCFS, no limits.
  for (let k = 0; k < 200; k++) {
    const r = createRng(1000 + k);
    const n = 1 + Math.floor(r() * 60), c = 1 + Math.floor(r() * 5);
    const arr = Float64Array.from({ length: n }, () => Math.round(r() * 20 * 4) / 4).sort();
    const svc = Float64Array.from({ length: n }, () => Math.round(r() * 8 * 4) / 4);
    const free = new Array<number>(c).fill(0);
    const waits: number[] = [];
    for (let i = 0; i < n; i++) {
      let j = 0;
      for (let q = 1; q < c; q++) if (free[q]! < free[j]!) j = q;
      const start = Math.max(arr[i]!, free[j]!);
      waits.push(start - arr[i]!);
      free[j] = start + svc[i]!;
    }
    const sim = simulate(arr, svc, { workers: c });
    close(sim.meanWait + 1, waits.reduce((a, b) => a + b, 0) / n + 1, 1e-12, `case ${k}`);
    assert.equal(sim.maxWait, Math.max(...waits), `case ${k} max`);
  }
});

test("listen backlog refuses arrivals once it is full", () => {
  // One worker, five requests at t=0, 1 s each, backlog 2: one runs, two wait, two refused.
  const arr = new Float64Array([0, 0, 0, 0, 0]);
  const svc = new Float64Array([1, 1, 1, 1, 1]);
  const r = simulate(arr, svc, { workers: 1, backlog: 2 });
  assert.equal(r.shareRejected, 2 / 5);
  assert.equal(r.maxQueue, 2);
  assert.equal(r.maxWait, 2);
});

test("timeouts: 504 when wait + run exceeds fastcgi_read_timeout, 502 when FPM kills", () => {
  // Worker busy for 10 s; second request waits 10 s then runs 3 s -> 13 s > 12 s -> 504.
  const a = simulate(new Float64Array([0, 0]), new Float64Array([10, 3]), { workers: 1, readTimeout: 12 });
  assert.equal(a.share504, 0.5);
  // request_terminate_timeout 5 s: the 10 s request is killed (502) and frees the worker at 5 s.
  const b = simulate(new Float64Array([0, 0]), new Float64Array([10, 3]), { workers: 1, readTimeout: 12, terminateTimeout: 5 });
  assert.equal(b.share502Killed, 0.5);
  assert.equal(b.share504, 0);
  assert.equal(b.maxWait, 5);
  // A 504 does not free the worker: the third request still waits behind both.
  const c = simulate(new Float64Array([0, 0, 0]), new Float64Array([20, 1, 1]), { workers: 1, readTimeout: 12 });
  assert.equal(c.maxWait, 21);
});

test("more workers never make a sample path worse (common random numbers)", () => {
  const d = lognormalFromQuantiles(0.15, 0.9);
  const rates = new Float64Array(600).map((_, i) => (i > 200 && i < 260 ? 90 : 30));
  const arr = piecewiseArrivals(createRng(9), rates, 1);
  const next = sampler(d, createRng(10));
  const svc = Float64Array.from(arr, () => next());
  let prev = Infinity;
  for (let c = 6; c <= 40; c += 2) {
    const r = simulate(arr, svc, { workers: c });
    assert.ok(r.meanWait <= prev + 1e-12, `c=${c}`);
    prev = r.meanWait;
  }
});

test("rejects bad input", () => {
  assert.throws(() => simulate(new Float64Array([1, 0]), new Float64Array([1, 1]), { workers: 1 }), RangeError);
  assert.throws(() => simulate(new Float64Array([0]), new Float64Array([1, 1]), { workers: 1 }), RangeError);
  assert.throws(() => simulate(new Float64Array([0]), new Float64Array([1]), { workers: 0 }), RangeError);
});

test("piecewise arrivals follow the rate profile", () => {
  const rates = new Float64Array(100).map((_, i) => (i < 50 ? 10 : 50));
  const arr = piecewiseArrivals(createRng(2), rates, 1);
  const first = arr.filter((t) => t < 50).length, second = arr.length - first;
  close(first, 500, 0.15);
  close(second, 2500, 0.08);
  for (let i = 1; i < arr.length; i++) assert.ok(arr[i]! >= arr[i - 1]!);
});
