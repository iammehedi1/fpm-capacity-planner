import { test } from "node:test";
import assert from "node:assert/strict";
import { allenCunneenMeanWait, erlangB, erlangC, minWorkersForP95Wait, mmc, pWaitExceeds } from "../src/core/erlang.js";
import { close, readRepo } from "./helpers.js";

// Published worked example (US patent 5,185,780 and the Call Centre Helper Erlang C
// article): 100 calls per 30 minutes, 180 s handle time -> 10 Erlangs.
// P(wait) for 11..14 agents: 68.21%, 44.94%, 28.5%, 17.4%; ASA at 11 agents 122.78 s;
// service level within 20 s: 39.0%, 64.0%, 79.6%, 88.8%.
test("matches the published 10-Erlang worked example", () => {
  const lambda = 100 / 1800;
  const aht = 180;
  const expected = [
    { n: 11, pw: 0.6821, sl: 0.39 },
    { n: 12, pw: 0.4494, sl: 0.64 },
    { n: 13, pw: 0.285, sl: 0.796 },
    { n: 14, pw: 0.174, sl: 0.888 },
  ];
  for (const e of expected) {
    const r = mmc(lambda, aht, e.n);
    assert.ok(Math.abs(r.pWait - e.pw) < 0.0006, `P(wait) at ${e.n}: ${r.pWait}`);
    const sl = 1 - pWaitExceeds(r, 20);
    assert.ok(Math.abs(sl - e.sl) < 0.0006, `service level at ${e.n}: ${sl}`);
  }
  assert.ok(Math.abs(mmc(lambda, aht, 11).meanWait - 122.78) < 0.01);
});

test("matches exact rational arithmetic (independent Python summation)", () => {
  const ref = JSON.parse(readRepo("test/fixtures/erlang-reference.json")) as { cases: { workers: number; load: number; erlang_c: number }[] };
  assert.ok(ref.cases.length >= 15);
  for (const c of ref.cases) close(erlangC(c.workers, c.load), c.erlang_c, 1e-12, `C(${c.workers}, ${c.load})`);
});

test("closed forms for one and two servers", () => {
  for (const rho of [0.1, 0.5, 0.9, 0.99]) {
    // M/M/1: P(wait) = rho, Wq = rho / (mu - lambda)
    const m1 = mmc(rho, 1, 1);
    close(m1.pWait, rho, 1e-12);
    close(m1.meanWait, rho / (1 - rho), 1e-12);
    // M/M/2: P(wait) = 2 rho^2 / (1 + rho)
    close(erlangC(2, 2 * rho), (2 * rho * rho) / (1 + rho), 1e-12);
  }
});

test("Erlang B recursion matches direct formula", () => {
  // B(c, a) = (a^c / c!) / sum_{k<=c} a^k / k!
  const direct = (c: number, a: number) => {
    let term = 1, sum = 1;
    for (let k = 1; k <= c; k++) { term *= a / k; sum += term; }
    return term / sum;
  };
  for (const [c, a] of [[1, 0.3], [5, 3], [20, 18], [60, 50]] as const) close(erlangB(c, a), direct(c, a), 1e-12);
});

test("stable for large pools and saturates at a >= c", () => {
  const c = erlangC(2000, 1950);
  assert.ok(c > 0 && c < 1 && Number.isFinite(c));
  assert.equal(erlangC(10, 10), 1);
  assert.equal(erlangC(10, 12), 1);
  const r = mmc(12, 1, 10);
  assert.equal(r.stable, false);
  assert.equal(r.meanWait, Infinity);
  assert.throws(() => erlangC(-1, 1), RangeError);
  assert.throws(() => erlangC(1.5, 1), RangeError);
  assert.throws(() => erlangC(3, NaN), RangeError);
});

test("wait quantiles invert the tail formula", () => {
  const r = mmc(40, 0.25, 12);
  assert.ok(r.p95Wait > 0);
  close(pWaitExceeds(r, r.p95Wait), 0.05, 1e-9);
  close(pWaitExceeds(r, r.p99Wait), 0.01, 1e-9);
  // Fewer than 5% wait at all -> p95 wait is 0.
  assert.equal(mmc(1, 0.1, 10).p95Wait, 0);
});

test("minWorkersForP95Wait is the first count that meets the target", () => {
  const c = minWorkersForP95Wait(40, 0.25, 0.05);
  assert.ok(mmc(40, 0.25, c).p95Wait <= 0.05);
  assert.ok(mmc(40, 0.25, c - 1).p95Wait > 0.05);
});

test("Allen-Cunneen reduces to M/M/c for exponential inputs", () => {
  const r = mmc(40, 0.25, 12);
  close(allenCunneenMeanWait(r, 1, 1), r.meanWait, 1e-12);
  close(allenCunneenMeanWait(r, 1, 3), 2 * r.meanWait, 1e-12);
});
