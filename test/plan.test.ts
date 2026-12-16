import { test } from "node:test";
import assert from "node:assert/strict";
import { DEFAULT_INPUT, plan, validateInput, type PlanInput } from "../src/core/plan.js";
import { poolConfig } from "../src/core/poolconfig.js";
import { collect, parseWorkerList, replay, scaledWorkload, summarize, traceWorkload } from "../src/core/replay.js";
import { synthLog } from "../src/core/synth.js";
import { DEFAULT_SYNTH } from "../src/core/synth.js";
import { golden, close } from "./helpers.js";

export const SCENARIOS: Record<string, PlanInput> = {
  "dedicated-store": DEFAULT_INPUT,
  "small-vps-memory-bound": {
    ...DEFAULT_INPUT,
    poolName: "shop",
    ramMiB: 4096,
    reserved: [
      { label: "MariaDB buffer pool + overhead", mib: 1536 },
      { label: "Redis", mib: 256 },
      { label: "OPcache", mib: 256 },
      { label: "OS + nginx", mib: 640 },
    ],
    workerMiB: 110,
    workerMetric: "rss",
    peakRps: 60,
    uncachedShare: 0.45,
    cpuCores: 4,
    terminateTimeout: 0,
    readTimeout: 60,
  },
  "shared-host-ondemand": {
    ...DEFAULT_INPUT,
    poolName: "site-blog",
    reserved: [
      { label: "MySQL", mib: 4096 },
      { label: "11 other pools at their max", mib: 7040 },
      { label: "OS + nginx + OPcache", mib: 1536 },
    ],
    workerMiB: 64,
    peakRps: 6,
    uncachedShare: 0.2,
    serviceP50: 0.12,
    serviceP95: 0.5,
    burstMultiplier: 3,
    burstSeconds: 120,
    terminateTimeout: 120,
    readTimeout: 60,
    pools: 12,
  },
};

for (const [name, input] of Object.entries(SCENARIOS)) {
  test(`golden pool config: ${name}`, () => {
    const p = plan(input);
    golden(`test/golden/${name}.conf`, poolConfig(p, "test"));
    const summary = { verdict: p.verdict, required: p.required, settings: p.settings, memory: p.memory, findings: p.findings.map((f) => `${f.level}: ${f.id}`) };
    golden(`test/golden/${name}.json`, JSON.stringify(summary, (_k, v) => (v === Infinity ? "Infinity" : v), 2) + "\n");
  });
}

test("plan verdicts", () => {
  assert.equal(plan(SCENARIOS["dedicated-store"]!).verdict, "ok");
  assert.equal(plan(SCENARIOS["small-vps-memory-bound"]!).verdict, "memory-bound");
  const s = plan(SCENARIOS["shared-host-ondemand"]!);
  assert.equal(s.settings.pm, "ondemand");
  assert.equal(s.settings.terminateTimeout, 60, "terminate clamped to read timeout");
  assert.equal(plan({ ...DEFAULT_INPUT, ramMiB: 8000 }).verdict, "unstable");
  assert.equal(plan({ ...DEFAULT_INPUT, cpuCores: 4, burstMultiplier: 1 }).verdict, "cpu-bound");
});

test("plan is deterministic and the seed only moves simulated numbers", () => {
  const a = plan(DEFAULT_INPUT), b = plan(DEFAULT_INPUT);
  assert.deepEqual(a.rows.map((r) => r.steady.p95Wait), b.rows.map((r) => r.steady.p95Wait));
  const c = plan({ ...DEFAULT_INPUT, seed: 2 });
  for (const r of c.rows) {
    const same = a.rows.find((x) => x.workers === r.workers);
    if (same) assert.equal(same.erlang.pWait, r.erlang.pWait, "Erlang C does not depend on the seed");
  }
  assert.ok(Math.abs(a.required.sim - c.required.sim) <= 2, "required workers stable across seeds");
});

test("simulated requirement is never below Erlang C for heavy-tailed service and bursts", () => {
  const p = plan(DEFAULT_INPUT);
  assert.ok(p.required.sim >= p.required.erlang);
  const steadyOnly = plan({ ...DEFAULT_INPUT, burstMultiplier: 1, serviceP95: DEFAULT_INPUT.serviceP50 * Math.exp(1.6448536269514722) });
  // sigma = 1 still has SCV e - 1 > 1, so the simulation needs at least Erlang's count.
  assert.ok(steadyOnly.required.sim >= steadyOnly.required.erlang);
});

test("FPM ordering constraints hold for dynamic settings", () => {
  for (const pools of [1, 3]) {
    for (const rps of [5, 40, 200]) {
      const p = plan({ ...DEFAULT_INPUT, pools, peakRps: rps });
      const s = p.settings;
      assert.ok(1 <= s.minSpare && s.minSpare <= s.startServers && s.startServers <= s.maxSpare && s.maxSpare <= s.maxChildren, JSON.stringify(s));
      assert.ok(s.maxChildren <= p.memory.cap);
    }
  }
});

test("input validation", () => {
  assert.deepEqual(validateInput(DEFAULT_INPUT), []);
  const bad = validateInput({ ...DEFAULT_INPUT, serviceP95: 0.01, uncachedShare: 0, pools: 0 });
  assert.equal(bad.length, 3);
  assert.throws(() => plan({ ...DEFAULT_INPUT, ramMiB: -1 }), RangeError);
});

test("input validation rejects unsafe pool names, non-finite inputs and oversized simulations", () => {
  assert.ok(validateInput({ ...DEFAULT_INPUT, poolName: "www]\nuser = root" }).length > 0);
  assert.ok(validateInput({ ...DEFAULT_INPUT, reserved: [{ label: "x", mib: Infinity }] }).length > 0);
  assert.ok(validateInput({ ...DEFAULT_INPUT, seed: NaN }).length > 0);
  assert.ok(validateInput({ ...DEFAULT_INPUT, burstSeconds: 60_000 }).length > 0);
  assert.ok(validateInput({ ...DEFAULT_INPUT, peakRps: 1_000_000, uncachedShare: 1, growth: 0, serviceP50: 0.001, serviceP95: 0.001 }).length > 0);
});

test("replay: synthetic log summary is stable (golden)", () => {
  const lines = [...synthLog({ ...DEFAULT_SYNTH, hours: 0.5, burstAtHour: 0.25, burstMinutes: 5 })];
  const c = collect(lines.join("\n") + "\n");
  assert.equal(c.lines, lines.length);
  const s = summarize(c);
  const view = {
    lines: s.lines,
    php: s.php,
    servedByNginx: s.servedByNginx,
    peakRate: s.peakRate,
    meanService: Number(s.meanService.toFixed(6)),
    classes: s.classes.map((k) => ({ cls: k.cls, requests: k.requests, php: k.php, p50: k.p50, p95: k.p95 })),
    ajax: s.topAjaxActions.map((a) => a.action),
  };
  golden("test/golden/replay-summary.json", JSON.stringify(view, null, 2) + "\n");

  const trace = traceWorkload(c, 1);
  assert.equal(trace.arrivals.length, s.php);
  const rows = replay(trace, [4, 8, 16, 32], { readTimeout: 60, terminateTimeout: 60, backlog: 511 }, s);
  for (let i = 1; i < rows.length; i++) assert.ok(rows[i]!.sim.meanWait <= rows[i - 1]!.sim.meanWait);
  // Erlang C fed the mean rate claims a lighter queue than the trace shows at the same size.
  const r8 = rows.find((r) => r.workers === 8)!;
  assert.ok(r8.erlangMeanRate.p95Wait < r8.sim.p95Wait, "mean-rate Erlang C under-estimates the burst");

  const scaled = scaledWorkload(trace, 2, 5);
  close(scaled.arrivals.length, 2 * trace.arrivals.length, 0.03);
  for (let i = 1; i < scaled.arrivals.length; i++) assert.ok(scaled.arrivals[i]! >= scaled.arrivals[i - 1]!);
});

test("worker list parsing", () => {
  assert.deepEqual(parseWorkerList("4..10:3"), [4, 7, 10]);
  assert.deepEqual(parseWorkerList("10,2,2"), [2, 10]);
  assert.throws(() => parseWorkerList("10..2"), RangeError);
  assert.throws(() => parseWorkerList("x"), RangeError);
  assert.throws(() => parseWorkerList("1..100000"), RangeError);
});
