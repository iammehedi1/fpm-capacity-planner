import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { fileURLToPath } from "node:url";
import { ROOT, golden } from "./helpers.js";

const CLI = fileURLToPath(new URL("dist/src/cli.js", ROOT));
const cwd = fileURLToPath(ROOT);

function run(...args: string[]) {
  const r = spawnSync(process.execPath, [CLI, ...args], { cwd, encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
  return { code: r.status, out: r.stdout, err: r.stderr };
}

test("plan: default exits 0 and prints a pool config (golden)", () => {
  const r = run("plan", "--ps-file", "examples/smem-php-fpm.txt");
  assert.equal(r.code, 0, r.err);
  golden("docs/examples/plan.txt", r.out);
});

test("plan --json is valid JSON with no Infinity", () => {
  const r = run("plan", "--json", "--rps", "80", "--burst", "1x0");
  assert.equal(r.code, 0, r.err);
  const j = JSON.parse(r.out);
  assert.equal(j.verdict, "ok");
  assert.ok(j.config.includes("pm.max_children"));
  assert.ok(Array.isArray(j.rows) && j.rows.length > 5);
});

test("plan: memory-bound exits 1", () => {
  const r = run("plan", "--ram", "4G", "--reserve", "db=1.5G", "--reserve", "os=1G", "--worker-mem", "110M", "--rps", "60", "--uncached", "45%");
  assert.equal(r.code, 1);
  assert.match(r.out, /Verdict: MEMORY-BOUND/);
});

test("plan --status fills measured values", () => {
  const r = run("plan", "--status", "examples/fpm-status.json", "--json");
  const j = JSON.parse(r.out);
  assert.ok(j.notes.some((n: string) => n.includes("FPM status")));
  assert.ok(Math.abs(j.input.cpuShare - 0.551) < 0.001);
});

test("usage and input errors use exit codes 2 and 3", () => {
  assert.equal(run("plan", "--bogus").code, 2);
  assert.equal(run("plan", "--uncached", "140%").code, 2);
  assert.equal(run("plan", "--burst", "lots").code, 2);
  assert.equal(run("nope").code, 2);
  assert.equal(run().code, 2);
  assert.equal(run("--help").code, 0);
  assert.equal(run("replay", "missing.log").code, 3);
  assert.equal(run("status", "examples/smem-php-fpm.txt").code, 3);
  assert.equal(run("memory", "test/fixtures/access-json.log").code, 3);
});

test("plan rejects pool-name config injection and unsupported memory percentiles", () => {
  assert.equal(run("plan", "--pool-name", "www]\nuser = root").code, 2);
  assert.equal(run("plan", "--ps-file", "examples/smem-php-fpm.txt", "--mem-percentile", "84").code, 2);
  assert.equal(run("memory", "missing.txt", "--metric", "bogus").code, 2);
});

test("replay rejects malformed numeric options", () => {
  const base = ["replay", "examples/access-sample.log.gz", "--workers", "2"];
  assert.equal(run(...base, "--backlog", "abc").code, 2);
  assert.equal(run(...base, "--seed", "nope").code, 2);
  assert.equal(run(...base, "--scale", "Infinity").code, 2);
  assert.equal(run(...base, "--read-timeout", "0").code, 2);
});

test("replay reads gzip and prints the class table (golden)", () => {
  const r = run("replay", "examples/access-sample.log.gz", "--workers", "2..14:2");
  assert.equal(r.code, 0, r.err);
  golden("docs/examples/replay.txt", r.out);
  const j = JSON.parse(run("replay", "examples/access-sample.log.gz", "--json", "--scale", "1.5", "--workers", "4,8").out);
  assert.equal(j.mode, "resampled");
  assert.equal(j.rows.length, 2);
});

test("memory and status commands (golden)", () => {
  golden("docs/examples/memory.txt", run("memory", "examples/smem-php-fpm.txt").out);
  golden("docs/examples/status.txt", run("status", "examples/fpm-status.json").out);
});

test("sample-log is byte-for-byte reproducible", () => {
  const h = (s: string) => createHash("sha256").update(s).digest("hex");
  const a = run("sample-log", "--hours", "0.1", "--seed", "7").out;
  const b = run("sample-log", "--hours", "0.1", "--seed", "7").out;
  const c = run("sample-log", "--hours", "0.1", "--seed", "8").out;
  assert.equal(h(a), h(b));
  assert.notEqual(h(a), h(c));
});
