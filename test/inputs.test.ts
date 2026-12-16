import { test } from "node:test";
import assert from "node:assert/strict";
import { ajaxAction, classify, parseLine, parseTimeLocal, parseUpstreamTime, type LogRecord } from "../src/core/accesslog.js";
import { parseFpmStatus } from "../src/core/fpm-status.js";
import { memoryStats, parseMemory } from "../src/core/memory.js";
import { createRng } from "../src/core/rng.js";
import { fmtPct, parseDuration, parseFraction, parseSizeMiB } from "../src/core/units.js";
import { collect, summarize } from "../src/core/replay.js";
import { close, readRepo } from "./helpers.js";

test("memory: ps aux uses RSS, drops the master and the grep line", () => {
  const p = parseMemory(readRepo("test/fixtures/ps-aux.txt"));
  assert.equal(p.metric, "rss");
  assert.equal(p.samples.length, 6);
  assert.equal(p.excludedMaster, 1);
  const s = memoryStats(p)!;
  close(s.max, 120832 / 1024, 1e-12);
  close(s.p50, 91648 / 1024, 1e-12);
});

test("memory: smem prefers PSS and handles the spaced command column", () => {
  const p = parseMemory(readRepo("test/fixtures/smem.txt"));
  assert.equal(p.metric, "pss");
  assert.equal(p.samples.length, 6);
  assert.equal(p.samples[0]!.pid, 20140);
  assert.equal(p.samples[0]!.command, "php-fpm: pool www");
  const pss = memoryStats(p)!, rss = memoryStats(p, "rss")!;
  assert.ok(pss.mean < rss.mean, "PSS must be below RSS");
  close(pss.p95, 99335 / 1024, 1e-12);
});

test("memory: bare ps -o rss= numbers, unit suffixes and junk lines", () => {
  assert.equal(parseMemory(readRepo("test/fixtures/ps-rss.txt")).samples.length, 6);
  const p = parseMemory("  PID   RSS COMMAND\n 10  95M php-fpm: pool a\n 11 0.1G php-fpm: pool a\nnot a row\n");
  assert.deepEqual(p.samples.map((s) => s.rss), [95 * 1024, 0.1 * 1024 * 1024]);
  assert.equal(p.skipped.length, 1);
  assert.equal(memoryStats(parseMemory("")), null);
});

test("units", () => {
  assert.equal(parseSizeMiB("16G"), 16384);
  assert.equal(parseSizeMiB("512M"), 512);
  assert.equal(parseSizeMiB("1.5GiB"), 1536);
  assert.equal(parseDuration("120ms"), 0.12);
  assert.equal(parseDuration("2m"), 120);
  assert.equal(parseFraction("35%"), 0.35);
  assert.throws(() => parseFraction("135%"), RangeError);
  assert.throws(() => parseSizeMiB("lots"), RangeError);
  assert.throws(() => parseSizeMiB("9".repeat(400)), RangeError);
  assert.throws(() => parseDuration("9".repeat(400)), RangeError);
  assert.equal(fmtPct(0.0004, 2), "0.04%");
  assert.equal(fmtPct(0.00004, 2), "<0.01%");
  assert.equal(fmtPct(0.0004, 0), "<1%");
});

test("log: time_local with offsets, fractional seconds", () => {
  assert.equal(parseTimeLocal("24/Nov/2026:10:00:00 +0100"), Date.UTC(2026, 10, 24, 9) / 1000);
  assert.equal(parseTimeLocal("24/Nov/2026:04:00:00 -0500"), Date.UTC(2026, 10, 24, 9) / 1000);
  assert.equal(parseTimeLocal("24/Nov/2026:09:00:00.250 +0000"), Date.UTC(2026, 10, 24, 9) / 1000 + 0.25);
  assert.equal(parseTimeLocal("24/Foo/2026:09:00:00 +0000"), null);
  assert.equal(parseTimeLocal("31/Feb/2026:09:00:00 +0000"), null);
  assert.equal(parseTimeLocal("24/Nov/2026:24:00:00 +0000"), null);
  assert.equal(parseTimeLocal("24/Nov/2026:09:00:00 +2400"), null);
});

test("log: upstream_response_time lists are summed, '-' means nginx served it", () => {
  assert.equal(parseUpstreamTime("0.300, 0.110"), 0.41);
  assert.equal(parseUpstreamTime("0.300 : 0.100"), 0.4);
  assert.equal(parseUpstreamTime("-"), null);
  assert.equal(parseUpstreamTime("-, 0.2"), 0.2);
  assert.equal(parseUpstreamTime("abc"), null);
});

test("log: combined with key=value timings and with bare trailing fields", () => {
  const kv = parseLine('203.0.113.9 - - [24/Nov/2026:09:00:01 +0000] "GET /cart/ HTTP/2.0" 200 5120 "-" "UA x" rt=0.512 uct="0.000" uht="0.500" urt="0.505"') as LogRecord;
  assert.equal(kv.upstreamTime, 0.505);
  assert.equal(kv.requestTime, 0.512);
  assert.equal(kv.path, "/cart/");
  const bare = parseLine('198.51.100.7 - - [24/Nov/2026:09:00:01 +0000] "GET /?p=1 HTTP/1.1" 200 10 "-" "UA" 0.210 0.200') as LogRecord;
  assert.equal(bare.upstreamTime, 0.2);
  assert.equal(bare.query, "p=1");
  const noUp = parseLine('198.51.100.7 - - [24/Nov/2026:09:00:01 +0000] "GET /a.css HTTP/1.1" 200 10 "-" "UA" 0.001 -') as LogRecord;
  assert.equal(noUp.upstreamTime, null);
  const common = parseLine('192.0.2.1 - - [24/Nov/2026:09:00:01 +0000] "GET / HTTP/1.0" 200 10') as LogRecord;
  assert.equal(common.upstreamTime, null);
  assert.equal(typeof parseLine('192.0.2.1 - - [24/Nov/2026:09:00:01 +0000] "\\x16\\x03\\x01" 400 0 "-" "-"'), "string");
});

test("log: JSON lines (iso8601, msec, time_local, args) and bad lines", () => {
  const c = collect(readRepo("test/fixtures/access-json.log"));
  assert.equal(c.parsed, 5);
  assert.equal(c.errorCount, 2);
  assert.deepEqual(c.errors.map((e) => e.line), [6, 7]);
  const s = summarize(c);
  assert.equal(s.php, 4);
  assert.equal(s.servedByNginx, 1);
  assert.deepEqual(s.topAjaxActions.map((a) => a.action), ["heartbeat"]);
  const wc = s.classes.find((x) => x.cls === "wc-ajax")!;
  close(wc.mean, 0.41, 1e-12);
});

test("log: JSON null/empty msec falls back and fractional time_local is not wholeSecond", () => {
  const base = { request: "GET / HTTP/1.1", status: 200 };
  const nullMsec = parseLine(JSON.stringify({ ...base, msec: null, time_iso8601: "2026-11-24T09:00:00+00:00" })) as LogRecord;
  assert.equal(nullMsec.time, Date.UTC(2026, 10, 24, 9) / 1000);
  assert.equal(nullMsec.wholeSecond, true);
  const emptyMsec = parseLine(JSON.stringify({ ...base, msec: "", time_iso8601: "2026-11-24T09:00:00+00:00" })) as LogRecord;
  assert.equal(emptyMsec.time, Date.UTC(2026, 10, 24, 9) / 1000);
  const fracLocal = parseLine(JSON.stringify({ ...base, time_local: "24/Nov/2026:09:00:00.250 +0000" })) as LogRecord;
  assert.equal(fracLocal.wholeSecond, false);
  close(fracLocal.time, Date.UTC(2026, 10, 24, 9) / 1000 + 0.25, 1e-12);
  const wholeLocal = parseLine(JSON.stringify({ ...base, time_local: "24/Nov/2026:09:00:00 +0000" })) as LogRecord;
  assert.equal(wholeLocal.wholeSecond, true);
});

test("log: WordPress route classes", () => {
  const cases: [string, string, string][] = [
    ["/wp-admin/admin-ajax.php", "action=heartbeat", "admin-ajax"],
    ["/", "wc-ajax=get_refreshed_fragments", "wc-ajax"],
    ["/wp-json/wc/store/v1/cart", "", "wp-json"],
    ["/", "rest_route=/wp/v2/posts", "wp-json"],
    ["/wp-admin/edit.php", "post_type=shop_order", "wp-admin"],
    ["/wp-admin", "", "wp-admin"],
    ["/wp-login.php", "", "wp-login"],
    ["/xmlrpc.php", "", "xmlrpc"],
    ["/wp-cron.php", "doing_wp_cron", "wp-cron"],
    ["/checkout/order-received/1/", "", "cart-checkout"],
    ["/de/warenkorb/", "", "frontend"],
    ["/", "add-to-cart=12", "cart-checkout"],
    ["/my-account/orders/", "", "cart-checkout"],
    ["/feed/", "", "feed"],
    ["/category/news/feed", "", "feed"],
    ["/wp-content/themes/t/style.css", "ver=6.7", "static"],
    ["/wp-content/uploads/2026/01/file", "", "static"],
    ["/sitemap_index.xml", "", "frontend"],
    ["/product/feeder-hoodie/", "", "frontend"],
  ];
  for (const [p, q, want] of cases) assert.equal(classify(p, q), want, `${p}?${q}`);
  assert.equal(ajaxAction("x=1&action=woof%20draw"), "woof draw");
  assert.equal(ajaxAction("action=%E0%A4%A"), "%E0%A4%A");
  assert.equal(ajaxAction("x=1"), null);
});

test("log: parser never throws on random input (fuzz)", () => {
  const r = createRng(99);
  const alphabet = ' "[]{}:-/.,=0123456789abcGETPOST\\\n\tHTTP/1.1+-';
  const base = '192.0.2.1 - - [24/Nov/2026:09:00:01 +0000] "GET / HTTP/1.1" 200 10 "-" "UA" rt=0.1 urt="0.1"';
  for (let i = 0; i < 5000; i++) {
    let s: string;
    if (i % 2) {
      s = Array.from({ length: Math.floor(r() * 120) }, () => alphabet[Math.floor(r() * alphabet.length)]).join("");
    } else {
      const chars = base.split("");
      for (let k = 0; k < 3; k++) chars[Math.floor(r() * chars.length)] = alphabet[Math.floor(r() * alphabet.length)]!;
      s = chars.join("");
    }
    const out = parseLine(s);
    assert.ok(typeof out === "string" || (Number.isFinite(out.time) && out.status >= 100), s);
  }
});

test("FPM status JSON: measured values and warnings", () => {
  const f = parseFpmStatus(readRepo("test/fixtures/fpm-status.json"));
  assert.equal(f.pool, "www");
  close(f.lifetimeMeanRate, 12, 1e-12);
  assert.equal(f.sampledRequests, 5); // idle workers only: running requests are incomplete
  close(f.serviceP50!, 0.182044, 1e-12);
  close(f.cpuShare!, (54.93 + 62.17 + 48.56 + 71.03 + 38.8) / 5 / 100, 1e-12);
  assert.equal(f.maxChildrenReached, 3);
  assert.ok(f.warnings.some((w) => w.includes("max children reached")));
  assert.throws(() => parseFpmStatus("pool: www"), SyntaxError);
  assert.throws(() => parseFpmStatus('{"pool":"www"}'), SyntaxError);
});

test("FPM status: non-numeric counters rejected and malformed process rows skipped", () => {
  assert.throws(() => parseFpmStatus('{"accepted conn":"x","start since":10}'), SyntaxError);
  assert.throws(() => parseFpmStatus('{"accepted conn":10}'), SyntaxError);
  const text = JSON.stringify({
    "accepted conn": 10,
    "start since": 100,
    processes: [null, 5, { state: "Idle", requests: 1, "request duration": 200000 }],
  });
  const f = parseFpmStatus(text);
  assert.equal(f.sampledRequests, 1);
  close(f.serviceP50!, 0.2, 1e-12);
});
