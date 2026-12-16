// Writes docs/validation.json: the model checks the README and the Model notes page show.
// Deterministic (fixed seeds, no timestamps), so CI regenerates it and fails on any drift.
// Run: npm run validate

import { readFileSync, writeFileSync } from "node:fs";
import { poissonArrivals } from "../src/core/arrivals.js";
import { erlangC, mmc, pWaitExceeds } from "../src/core/erlang.js";
import { DEFAULT_INPUT, plan } from "../src/core/plan.js";
import { simulate } from "../src/core/queue-sim.js";
import { createRng } from "../src/core/rng.js";
import { lognormalFromQuantiles, mean, sampler } from "../src/core/service.js";

const root = new URL("../../", import.meta.url);
const r6 = (x: number) => Number(x.toPrecision(6));

// 1. Published worked example: 100 calls / 30 min, 180 s handle time = 10 Erlangs.
const published = [
  { workers: 11, pWait: 0.6821, serviceLevel20s: 0.39 },
  { workers: 12, pWait: 0.4494, serviceLevel20s: 0.64 },
  { workers: 13, pWait: 0.285, serviceLevel20s: 0.796 },
  { workers: 14, pWait: 0.174, serviceLevel20s: 0.888 },
].map((p) => {
  const m = mmc(100 / 1800, 180, p.workers);
  return { ...p, computedPWait: r6(m.pWait), computedServiceLevel20s: r6(1 - pWaitExceeds(m, 20)), computedMeanWaitSeconds: r6(m.meanWait) };
});

// 2. Exact rational reference from scripts/erlang_reference.py.
const ref = JSON.parse(readFileSync(new URL("test/fixtures/erlang-reference.json", root), "utf8")) as { cases: { workers: number; load: number; erlang_c: number }[] };
let maxRel = 0;
for (const c of ref.cases) maxRel = Math.max(maxRel, Math.abs(erlangC(c.workers, c.load) - c.erlang_c) / c.erlang_c);

// 3. Simulation convergence to Erlang C for M/M/c (lambda 40/s, mean 250 ms, 12 workers).
const lambda = 40, meanS = 0.25, c = 12;
const exact = mmc(lambda, meanS, c);
const convergence = [10_000, 100_000, 1_000_000].map((n) => {
  const runs = [1, 2, 3, 4, 5].map((seed) => {
    const arr = poissonArrivals(createRng(seed), lambda, n / lambda);
    const r = createRng(seed + 100);
    const svc = Float64Array.from(arr, () => -Math.log(1 - r()) * meanS);
    return simulate(arr, svc, { workers: c, warmup: 50 });
  });
  const relErr = runs.map((s) => Math.abs(s.meanWait - exact.meanWait) / exact.meanWait);
  return {
    requests: n,
    seeds: 5,
    meanWaitMs: runs.map((s) => r6(s.meanWait * 1000)),
    pWait: runs.map((s) => r6(s.pWait)),
    meanAbsRelErrorMeanWait: r6(relErr.reduce((a, b) => a + b, 0) / relErr.length),
  };
});

// 4. M/G/1 with lognormal service vs Pollaczek-Khinchine.
const d = lognormalFromQuantiles(0.1, 0.25);
const es = mean(d), es2 = Math.exp(2 * d.mu + 2 * d.sigma * d.sigma);
const lam1 = 0.75 / es;
const pkExact = (lam1 * es2) / (2 * (1 - 0.75));
const arr1 = poissonArrivals(createRng(7), lam1, 1_000_000 / lam1);
const next = sampler(d, createRng(8));
const svc1 = Float64Array.from(arr1, () => next());
const pkSim = simulate(arr1, svc1, { workers: 1, warmup: 100 });

// 5. Where Erlang C is wrong: the default planner scenario.
const p = plan(DEFAULT_INPUT);
const atErlang = p.rows.find((r) => r.workers === p.required.erlang);

const out = {
  generatedBy: "scripts/validate.ts (npm run validate); deterministic, regenerated and diffed in CI",
  erlangPublishedExample: {
    source: "US patent 5,185,780 worked example and the Call Centre Helper Erlang C article: 100 calls per 30 min, 180 s handle time (10 Erlangs)",
    rows: published,
  },
  erlangExactReference: {
    source: "scripts/erlang_reference.py (Python Fraction, summation form; independent of the TypeScript Erlang B recursion)",
    cases: ref.cases.length,
    maxRelativeError: maxRel,
  },
  simulationConvergence: {
    model: "M/M/12, lambda 40/s, mean service 250 ms (offered load 10)",
    erlangMeanWaitMs: r6(exact.meanWait * 1000),
    erlangPWait: r6(exact.pWait),
    rows: convergence,
  },
  pollaczekKhinchine: {
    model: "M/G/1, lognormal service p50 100 ms p95 250 ms, utilization 0.75",
    requests: arr1.length,
    exactMeanWaitMs: r6(pkExact * 1000),
    simulatedMeanWaitMs: r6(pkSim.meanWait * 1000),
    relativeError: r6(Math.abs(pkSim.meanWait - pkExact) / pkExact),
  },
  erlangVersusSimulation: {
    scenario: `planner defaults: ${r6(p.lambda)} req/s to PHP, p50 ${DEFAULT_INPUT.serviceP50 * 1000} ms, p95 ${DEFAULT_INPUT.serviceP95 * 1000} ms, ${DEFAULT_INPUT.burstMultiplier}x burst for ${DEFAULT_INPUT.burstSeconds} s, target p95 wait ${DEFAULT_INPUT.targetP95Wait * 1000} ms`,
    erlangWorkers: p.required.erlang,
    simulationWorkers: p.required.sim,
    atErlangCount: atErlang
      ? {
          erlangP95WaitMs: r6(atErlang.erlang.p95Wait * 1000),
          simSteadyP95WaitMs: r6(atErlang.steady.p95Wait * 1000),
          simBurstP95WaitMs: atErlang.burst ? r6(atErlang.burst.p95Wait * 1000) : null,
          simBurstErrorShare: atErlang.burst ? r6(atErlang.burst.share504 + atErlang.burst.share502Killed + atErlang.burst.shareRejected) : null,
        }
      : null,
  },
};

writeFileSync(new URL("docs/validation.json", root), JSON.stringify(out, null, 2) + "\n");
console.log(JSON.stringify(out, null, 2));
