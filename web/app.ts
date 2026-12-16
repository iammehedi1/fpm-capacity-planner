// Planner page: form state <-> URL, worker calls, rendering.

import { parseFpmStatus } from "../src/core/fpm-status.js";
import { memoryStats, parseMemory, type MemStats } from "../src/core/memory.js";
import { DEFAULT_INPUT, validateInput, type Finding, type Plan, type PlanInput, type Reserved } from "../src/core/plan.js";
import type { ReplayRow, LogSummary } from "../src/core/replay.js";
import { lognormalFromQuantiles, mean } from "../src/core/service.js";
import { fmtMiB, fmtMs, fmtPct } from "../src/core/units.js";
import { drawChart, renderLegend, type ChartSpec, type RefLine, type Series } from "./charts.js";
import smemExample from "../examples/smem-php-fpm.txt";
import statusExample from "../examples/fpm-status.json";

const $ = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as T;
const esc = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&#39;");
const tooltip = $("tooltip");

const COLORS = { erlang: "#1d5ea8", steady: "#0b5d45", burst: "#b0530a", red: "#b3261e", ink: "#15211c", amber: "#8a6400" };

// ---------------------------------------------------------------- tabs
const tabs = [...document.querySelectorAll<HTMLButtonElement>('[role="tab"]')];
function selectTab(id: string, focus = false): void {
  for (const t of tabs) {
    const on = t.getAttribute("aria-controls") === id;
    t.setAttribute("aria-selected", String(on));
    t.tabIndex = on ? 0 : -1;
    $(t.getAttribute("aria-controls")!).hidden = !on;
    if (on && focus) t.focus();
  }
  if (id === "notes") loadValidation();
}
tabs.forEach((t, i) => {
  t.addEventListener("click", () => {
    const id = t.getAttribute("aria-controls")!;
    selectTab(id);
    history.replaceState(null, "", id === "planner" ? `#planner?${encodeState(readForm() ?? DEFAULT_INPUT)}` : `#${id}`);
  });
  t.addEventListener("keydown", (e) => {
    const n = e.key === "ArrowRight" ? i + 1 : e.key === "ArrowLeft" ? i - 1 : e.key === "Home" ? 0 : e.key === "End" ? tabs.length - 1 : null;
    if (n === null) return;
    e.preventDefault();
    tabs[(n + tabs.length) % tabs.length]!.click();
    tabs[(n + tabs.length) % tabs.length]!.focus();
  });
});

// ---------------------------------------------------------------- form <-> state
type NumField = { id: string; get: (i: PlanInput) => number; set: (i: PlanInput, v: number) => void; key: string; int?: boolean };
const pct = (k: keyof PlanInput) => ({ get: (i: PlanInput) => +((i[k] as number) * 100).toPrecision(6), set: (i: PlanInput, v: number) => ((i[k] as number) = v / 100) });
const ms = (k: keyof PlanInput) => ({ get: (i: PlanInput) => +((i[k] as number) * 1000).toPrecision(6), set: (i: PlanInput, v: number) => ((i[k] as number) = v / 1000) });
const raw = (k: keyof PlanInput) => ({ get: (i: PlanInput) => i[k] as number, set: (i: PlanInput, v: number) => ((i[k] as number) = v) });
const FIELDS: NumField[] = [
  { id: "ram", key: "ram", get: (i) => +(i.ramMiB / 1024).toPrecision(6), set: (i, v) => (i.ramMiB = v * 1024) },
  { id: "workerMiB", key: "w", ...raw("workerMiB") },
  { id: "peakRps", key: "rps", ...raw("peakRps") },
  { id: "uncached", key: "u", ...pct("uncachedShare") },
  { id: "growth", key: "g", ...pct("growth") },
  { id: "burstMultiplier", key: "bm", ...raw("burstMultiplier") },
  { id: "burstSeconds", key: "bs", ...raw("burstSeconds"), int: true },
  { id: "p50", key: "p50", ...ms("serviceP50") },
  { id: "p95", key: "p95", ...ms("serviceP95") },
  { id: "cpuCores", key: "c", ...raw("cpuCores"), int: true },
  { id: "cpuShare", key: "cs", ...pct("cpuShare") },
  { id: "terminateTimeout", key: "tt", ...raw("terminateTimeout"), int: true },
  { id: "readTimeout", key: "rt", ...raw("readTimeout"), int: true },
  { id: "backlog", key: "bl", ...raw("backlog"), int: true },
  { id: "pools", key: "pools", ...raw("pools"), int: true },
  { id: "targetP95Wait", key: "tw", ...ms("targetP95Wait") },
  { id: "max504", key: "me", ...pct("max504Share") },
  { id: "seed", key: "seed", ...raw("seed"), int: true },
];

function cloneInput(i: PlanInput): PlanInput {
  return { ...i, reserved: i.reserved.map((r) => ({ ...r })) };
}

function writeForm(i: PlanInput): void {
  for (const f of FIELDS) $<HTMLInputElement>(f.id).value = String(f.get(i));
  $<HTMLSelectElement>("workerMetric").value = i.workerMetric;
  $<HTMLInputElement>("poolName").value = i.poolName;
  renderReserved(i.reserved);
}

function renderReserved(list: Reserved[]): void {
  const ul = $("reserved-list");
  ul.innerHTML = "";
  list.forEach((r, k) => {
    const li = document.createElement("li");
    li.innerHTML = `<input type="text" aria-label="Reserved item ${k + 1} name" value="${esc(r.label)}" maxlength="60" data-r="label">
      <div class="unit"><input type="number" inputmode="decimal" min="0" step="1" aria-label="${esc(r.label || `Reserved item ${k + 1}`)} in MiB" value="${r.mib}" data-r="mib"><span>MiB</span></div>
      <button type="button" class="icon-btn" aria-label="Remove ${esc(r.label || `item ${k + 1}`)}"><svg width="16" height="16" viewBox="0 0 16 16" aria-hidden="true"><path d="M3 3l10 10M13 3L3 13" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"/></svg></button>`;
    li.querySelector("button")!.addEventListener("click", () => {
      const cur = readReserved();
      cur.splice(k, 1);
      renderReserved(cur);
      onChange();
      ($("reserved-add") as HTMLButtonElement).focus();
    });
    ul.appendChild(li);
  });
}

function readReserved(): Reserved[] {
  return [...$("reserved-list").querySelectorAll("li")].map((li) => ({
    label: li.querySelector<HTMLInputElement>('[data-r="label"]')!.value.trim(),
    mib: Number(li.querySelector<HTMLInputElement>('[data-r="mib"]')!.value),
  }));
}

/** Reads and validates the form. Marks bad fields; returns null if anything is invalid. */
function readForm(): PlanInput | null {
  const i = cloneInput(DEFAULT_INPUT);
  let ok = true;
  const clearErr = (el: HTMLElement) => {
    el.removeAttribute("aria-invalid");
    const host = el.closest(".field") ?? el.closest("li");
    host?.querySelector(".err")?.remove();
  };
  const markErr = (el: HTMLElement, msg: string) => {
    ok = false;
    el.setAttribute("aria-invalid", "true");
    const host = el.closest(".field");
    if (host && !host.querySelector(".err")) {
      const p = document.createElement("p");
      p.className = "err";
      p.id = `${el.id}-err`;
      p.textContent = msg;
      host.appendChild(p);
      el.setAttribute("aria-errormessage", p.id);
    }
  };
  for (const f of FIELDS) {
    const el = $<HTMLInputElement>(f.id);
    clearErr(el);
    const v = Number(el.value);
    const min = el.min === "" ? -Infinity : Number(el.min);
    const max = el.max === "" ? Infinity : Number(el.max);
    if (el.value.trim() === "" || !Number.isFinite(v)) markErr(el, "Enter a number.");
    else if (v < min || v > max) markErr(el, max < Infinity ? `Between ${min} and ${max}.` : `At least ${min}.`);
    else if (f.int && !Number.isInteger(v)) markErr(el, "Whole number.");
    else f.set(i, v);
  }
  i.workerMetric = $<HTMLSelectElement>("workerMetric").value as PlanInput["workerMetric"];
  const pn = $<HTMLInputElement>("poolName");
  clearErr(pn);
  if (!/^[A-Za-z0-9_.-]{1,40}$/.test(pn.value)) markErr(pn, "Letters, digits, dot, dash, underscore.");
  else i.poolName = pn.value;
  i.reserved = readReserved();
  for (const li of $("reserved-list").querySelectorAll("li")) {
    const el = li.querySelector<HTMLInputElement>('[data-r="mib"]')!;
    el.removeAttribute("aria-invalid");
    if (!(Number(el.value) >= 0) || el.value.trim() === "") { el.setAttribute("aria-invalid", "true"); ok = false; }
  }
  const p95 = $<HTMLInputElement>("p95");
  if (ok && i.serviceP95 < i.serviceP50) markErr(p95, "Must be at least the median.");
  if (ok && i.reserved.reduce((s, r) => s + r.mib, 0) >= i.ramMiB) markErr($("ram"), "Reserved memory uses all of it.");
  if (ok) {
    const errs = validateInput(i);
    if (errs.length) {
      ok = false;
      setRun(`Check the inputs: ${errs.join("; ")}.`, "bad");
    }
  }
  return ok ? i : null;
}

function encodeState(i: PlanInput): string {
  const q = new URLSearchParams();
  for (const f of FIELDS) q.set(f.key, String(f.get(i)));
  q.set("wm", i.workerMetric);
  q.set("pool", i.poolName);
  q.set("res", i.reserved.map((r) => `${r.label.replace(/[~|]/g, " ")}~${r.mib}`).join("|"));
  return q.toString();
}

function decodeState(s: string): PlanInput {
  const q = new URLSearchParams(s);
  const i = cloneInput(DEFAULT_INPUT);
  for (const f of FIELDS) {
    const v = q.get(f.key);
    if (v !== null && v !== "" && Number.isFinite(Number(v))) f.set(i, Number(v));
  }
  const wm = q.get("wm");
  if (wm && ["pss", "rss", "uss", "manual"].includes(wm)) i.workerMetric = wm as PlanInput["workerMetric"];
  const pool = q.get("pool");
  if (pool && /^[A-Za-z0-9_.-]{1,40}$/.test(pool)) i.poolName = pool;
  const res = q.get("res");
  if (res !== null) {
    i.reserved = res
      ? res.split("|").slice(0, 20).map((p) => {
          const [label = "", mib = "0"] = p.split("~");
          return { label: label.slice(0, 60), mib: Math.max(0, Number(mib) || 0) };
        })
      : [];
  }
  return i;
}

// ---------------------------------------------------------------- worker
const worker = new Worker(new URL("./worker.js", import.meta.url), { type: "module" });
let seq = 0;
let latestPlan = 0;
let latestReplay = 0;
let busy = false;
let queued: PlanInput | null = null;
let lastPlan: { plan: Plan; config: string } | null = null;

function setRun(text: string, state: "" | "busy" | "bad" = ""): void {
  const el = $("runstate");
  el.textContent = text;
  el.className = `runstate ${state}`;
}

function requestPlan(i: PlanInput): void {
  if (busy) { queued = i; return; }
  busy = true;
  latestPlan = ++seq;
  $("results").classList.add("stale");
  $("results").setAttribute("aria-busy", "true");
  setRun(lastPlan ? "Recomputing; the figures below are from the previous inputs" : "Computing the first plan", "busy");
  worker.postMessage({ kind: "plan", id: latestPlan, input: i });
}

worker.onmessage = (ev: MessageEvent) => {
  const m = ev.data as { kind: string; id: number; [k: string]: unknown };
  if (m.kind === "plan" || (m.kind === "error" && m.forKind === "plan")) {
    busy = false;
    if (queued) { const q = queued; queued = null; requestPlan(q); return; }
    $("results").classList.remove("stale");
    $("results").setAttribute("aria-busy", "false");
    if (m.kind === "error") { setRun(`Could not plan: ${m.message as string}`, "bad"); return; }
    lastPlan = { plan: m.plan as Plan, config: m.config as string };
    renderPlan(lastPlan.plan, lastPlan.config, m.ms as number);
    return;
  }
  if (m.id !== latestReplay) return;
  if (m.kind === "progress") setReplayState(m.text as string, "busy");
  else if (m.kind === "error") { setReplayState(m.message as string, "bad"); replayBusy(false); }
  else if (m.kind === "replay") { renderReplay(m as unknown as ReplayMsg); replayBusy(false); }
};
worker.onerror = (e) => setRun(`The calculation worker failed to start: ${e.message}`, "bad");

let debounce = 0;
function onChange(): void {
  clearTimeout(debounce);
  debounce = window.setTimeout(() => {
    const i = readForm();
    if (!i) { if (!$("runstate").classList.contains("bad")) setRun("Fix the marked inputs to recompute. The figures below are from the last valid inputs.", "bad"); $("results").classList.add("stale"); return; }
    history.replaceState(null, "", `#planner?${encodeState(i)}`);
    requestPlan(i);
  }, 280);
}

// ---------------------------------------------------------------- render plan
const LEVEL_TEXT = { ok: "OK", info: "INFO", warn: "WARN", fail: "FAIL" } as const;

function markIcon(level: Finding["level"]): string {
  // Road-sign shapes: octagon = stop, diamond = warning, rectangle = guide, square = information.
  switch (level) {
    case "fail":
      return `<svg class="mark" viewBox="0 0 32 32" aria-hidden="true"><path d="M10 2h12l8 8v12l-8 8H10l-8-8V10z" fill="#b3261e"/><path d="M11 11l10 10M21 11L11 21" stroke="#fff" stroke-width="2.6" stroke-linecap="round"/></svg>`;
    case "warn":
      return `<svg class="mark" viewBox="0 0 32 32" aria-hidden="true"><path d="M16 1.5L30.5 16 16 30.5 1.5 16z" fill="#f2c230" stroke="#15211c" stroke-width="1.4"/><path d="M16 9v9" stroke="#15211c" stroke-width="2.6" stroke-linecap="round"/><circle cx="16" cy="22.5" r="1.7" fill="#15211c"/></svg>`;
    case "info":
      return `<svg class="mark" viewBox="0 0 32 32" aria-hidden="true"><rect x="3" y="3" width="26" height="26" rx="3" fill="#1d5ea8"/><circle cx="16" cy="10" r="2" fill="#fff"/><path d="M16 15v9" stroke="#fff" stroke-width="2.8" stroke-linecap="round"/></svg>`;
    default:
      return `<svg class="mark" viewBox="0 0 32 32" aria-hidden="true"><rect x="2" y="6" width="28" height="20" rx="3" fill="#0b5d45"/><path d="M10 16.5l4 4 8-9" fill="none" stroke="#fff" stroke-width="2.6" stroke-linecap="round" stroke-linejoin="round"/></svg>`;
  }
}

function renderPlan(p: Plan, config: string, took: number): void {
  const i = p.input;
  const s = p.settings;
  setRun(`Computed in ${Math.round(took)} ms: ${p.sim.steadyRequests.toLocaleString("en-US")} steady${p.sim.burstEpisodes ? ` and ${p.sim.burstRequests.toLocaleString("en-US")} burst` : ""} simulated requests per pool size, seed ${p.sim.seed}.`);
  $("s-pm").textContent = s.pm;
  $("s-max").textContent = String(s.maxChildren);
  const rows: [string, string][] = [];
  if (s.pm === "dynamic") rows.push(["pm.start_servers", String(s.startServers)], ["pm.min_spare_servers", String(s.minSpare)], ["pm.max_spare_servers", String(s.maxSpare)]);
  if (s.pm === "ondemand") rows.push(["pm.process_idle_timeout", `${s.processIdleTimeout}s`]);
  rows.push(["pm.max_requests", String(s.maxRequests)], ["request_terminate_timeout", `${s.terminateTimeout}s`], ["listen.backlog", String(s.backlog)]);
  $("s-rows").innerHTML = rows.map(([k, v]) => `<dt>${k}</dt><dd>${v}</dd>`).join("");

  const vt = { ok: "Fits: the target is met within memory", "memory-bound": "Memory-bound: the target needs more workers than RAM allows", "cpu-bound": "CPU-bound: more workers will not help", unstable: "Overloaded: memory does not cover the average load" } as const;
  $("verdict-title").textContent = vt[p.verdict];
  $("findings").innerHTML = p.findings
    .map((f) => `<li>${markIcon(f.level)}<div><span class="t"><span class="lvl ${f.level}">${LEVEL_TEXT[f.level]}</span>${esc(f.title)}</span><span class="d">${esc(f.detail)}</span></div></li>`)
    .join("");

  const fig = (t: string, v: string, note = "") => `<div><dt>${t}</dt><dd>${v}${note ? `<small>${note}</small>` : ""}</dd></div>`;
  $("figures").innerHTML = [
    fig("Rate reaching PHP", `${p.lambda.toFixed(1)} req/s`, `${i.peakRps} x ${fmtPct(i.uncachedShare, 0)} x ${(1 + i.growth).toFixed(2)} growth`),
    fig("Mean service time", fmtMs(p.service.mean), `lognormal from p50 ${fmtMs(i.serviceP50)}, p95 ${fmtMs(i.serviceP95)}; SCV ${p.service.scv.toFixed(2)}`),
    fig("Offered load", `${p.offeredLoad.toFixed(1)} workers`, "busy on average at peak (rate x mean)"),
    fig("Memory cap", `${p.memory.cap} workers`, `${fmtMiB(p.memory.budgetMiB)} / ${i.workerMiB} MiB ${i.workerMetric.toUpperCase()}`),
    fig("Erlang C needs", Number.isFinite(p.required.erlang) ? `${p.required.erlang} workers` : "none in range", "steady rate, exponential service"),
    fig("Simulation needs", Number.isFinite(p.required.sim) ? `${p.required.sim} workers` : "none in range", i.burstMultiplier > 1 ? `incl. ${i.burstMultiplier}x burst for ${i.burstSeconds}s` : "steady rate"),
    fig("CPU at peak", fmtPct(p.cpu.utilization, 0), `${p.cpu.demandCores.toFixed(1)} of ${i.cpuCores} cores; ${fmtPct(p.cpu.burstUtilization, 0)} in the burst`),
  ].join("");

  renderWaitCharts(p);
  renderMemory(p);
  renderRows(p);
  $("config").innerHTML = highlightConf(config);
  $("simmeta").textContent = `Simulation inputs are synthetic draws from your values (seed ${p.sim.seed}); the same seed in the CLI (fpm-capacity-planner plan --seed ${p.sim.seed}) gives the same numbers.`;
}

function highlightConf(c: string): string {
  return c
    .split("\n")
    .map((l) => (l.startsWith(";") ? `<span class="c">${esc(l)}</span>` : l.includes(" = ") ? `<span class="k">${esc(l.slice(0, l.indexOf(" = ")))}</span>${esc(l.slice(l.indexOf(" = ")))}` : esc(l)))
    .join("\n");
}

function msFmt(v: number): string {
  return v >= 1000 ? `${v / 1000} s` : `${v} ms`;
}

function renderWaitCharts(p: Plan): void {
  const rec = p.settings.maxChildren;
  // Zoom to where the curves move; the memory cap may sit far to the right of that.
  const need = Math.max(rec, Number.isFinite(p.required.sim) ? p.required.sim : 0, Number.isFinite(p.required.erlang) ? p.required.erlang : 0);
  const zoomMax = Math.max(need + Math.max(6, Math.ceil(need * 0.4)), p.rows[0]!.workers + 6);
  const rows = p.rows.filter((r) => r.workers <= zoomMax);
  const xmin = rows[0]!.workers, xmax = rows[rows.length - 1]!.workers;
  const vlines: RefLine[] = [];
  if (p.memory.cap >= xmin && p.memory.cap <= xmax) vlines.push({ at: p.memory.cap, label: `memory cap ${p.memory.cap}`, color: COLORS.red, dash: "6 3" });
  vlines.push({ at: rec, label: `recommended ${rec}`, color: COLORS.ink, dash: "2 3" });
  const hasBurst = rows.some((r) => r.burst);
  const byW = new Map(rows.map((r) => [r.workers, r]));
  const row = (x: number) => byW.get(x)!;
  const describe = (x: number) => {
    const r = row(x);
    const out: [string, string][] = [
      ["Erlang C P(wait)", fmtPct(r.erlang.pWait)],
      ["Erlang C p95", fmtMs(r.erlang.p95Wait)],
      ["Sim P(wait)", fmtPct(r.steady.pWait)],
      ["Sim p95", fmtMs(r.steady.p95Wait)],
    ];
    if (r.burst) out.push(["Burst P(wait)", fmtPct(r.burst.pWait)], ["Burst p95", fmtMs(r.burst.p95Wait)], ["Burst 502/504", fmtPct(r.burst.share504 + r.burst.share502Killed + r.burst.shareRejected, 2)]);
    out.push(["Memory", `${fmtMiB(r.memoryMiB)}${r.fitsMemory ? "" : " (over cap)"}`]);
    return { title: `${x} workers`, rows: out };
  };
  const stops = rows.map((r) => r.workers);
  const base = { x: { label: "pm.max_children (workers)", min: xmin, max: xmax, format: (v: number) => String(v) }, vlines, stops, describe };

  const pw: Series[] = [
    { label: "Simulation, steady", color: COLORS.steady, marker: "circle", width: 3, points: rows.map((r) => ({ x: r.workers, y: r.steady.pWait * 100 })) },
  ];
  if (hasBurst) pw.push({ label: `Simulation, during ${p.input.burstMultiplier}x burst`, color: COLORS.burst, marker: "triangle", points: rows.map((r) => ({ x: r.workers, y: r.burst ? r.burst.pWait * 100 : null })) });
  pw.push({ label: "Erlang C (M/M/c)", color: COLORS.erlang, dash: "6 4", marker: "square", points: rows.map((r) => ({ x: r.workers, y: r.erlang.pWait * 100 })) });
  const specA: ChartSpec = {
    ...base,
    summary: `Share of requests that wait, from ${xmin} to ${xmax} workers. Erlang C reaches 5% at ${firstBelow(rows, (r) => r.erlang.pWait, 0.05)} workers, the steady simulation at ${firstBelow(rows, (r) => r.steady.pWait, 0.05)}${hasBurst ? `, the burst at ${firstBelow(rows, (r) => r.burst?.pWait ?? 1, 0.05)}` : ""}.`,
    y: { label: "Requests that wait (%)", scale: "linear", min: 0, max: 100, format: (v) => `${v}%` },
    series: pw,
  };
  renderLegend($("lg-wait"), specA);
  if (p.memory.cap > xmax) $("lg-wait").insertAdjacentHTML("beforeend", `<span>Memory cap ${p.memory.cap} workers is right of this range.</span>`);
  drawChart($("ch-pwait"), specA, tooltip);

  const floor = 1; // ms
  const top = Math.max(1000, ...rows.flatMap((r) => [r.steady.p95Wait, r.burst?.p95Wait ?? 0].map((s) => s * 1000)).filter(Number.isFinite));
  const yMax = 10 ** Math.ceil(Math.log10(Math.min(top, 3.6e6)));
  const toMs = (s: number) => (Number.isFinite(s) ? Math.max(floor, s * 1000) : yMax);
  const p95: Series[] = [
    { label: "Simulation, steady", color: COLORS.steady, marker: "circle", width: 3, points: rows.map((r) => ({ x: r.workers, y: toMs(r.steady.p95Wait) })) },
  ];
  if (hasBurst) p95.push({ label: `Simulation, during ${p.input.burstMultiplier}x burst`, color: COLORS.burst, marker: "triangle", points: rows.map((r) => ({ x: r.workers, y: r.burst ? toMs(r.burst.p95Wait) : null })) });
  p95.push({ label: "Erlang C (M/M/c)", color: COLORS.erlang, dash: "6 4", marker: "square", points: rows.map((r) => ({ x: r.workers, y: toMs(r.erlang.p95Wait) })) });
  const specB: ChartSpec = {
    ...base,
    summary: `p95 queue wait on a log scale from ${xmin} to ${xmax} workers, with the target at ${fmtMs(p.input.targetP95Wait)}. Values under 1 ms sit on the bottom axis.`,
    y: { label: "p95 queue wait (log scale; 1 ms = no meaningful wait)", scale: "log", min: floor, max: yMax, format: msFmt },
    series: p95,
    hlines: [{ at: p.input.targetP95Wait * 1000, label: `target ${fmtMs(p.input.targetP95Wait)}`, color: COLORS.amber, dash: "8 4" }],
  };
  renderLegend($("lg-p95"), specB);
  if (p.memory.cap > xmax) $("lg-p95").insertAdjacentHTML("beforeend", `<span>Memory cap ${p.memory.cap} workers is right of this range.</span>`);
  drawChart($("ch-p95"), specB, tooltip);
}

function firstBelow<T>(rows: T[], f: (r: T) => number, t: number): string {
  const r = rows.find((x) => f(x) <= t) as { workers: number } | undefined;
  return r ? String(r.workers) : "no tested size";
}

const SEG_COLORS = ["#c9d3ce", "#b5c2bb", "#a2b1a9", "#8fa097", "#7d8f86", "#6b7e74"];
function renderMemory(p: Plan): void {
  const i = p.input;
  const workers = p.settings.maxChildren * i.workerMiB;
  const segs = [
    ...i.reserved.map((r, k) => ({ label: r.label || `Reserved ${k + 1}`, mib: r.mib, color: SEG_COLORS[k % SEG_COLORS.length]!, pattern: false })),
    { label: `${p.settings.maxChildren} workers x ${i.workerMiB} MiB`, mib: workers, color: "#0b5d45", pattern: false },
  ];
  const used = segs.reduce((a, s) => a + s.mib, 0);
  const free = i.ramMiB - used;
  if (free > 0) segs.push({ label: "Headroom (page cache, spikes)", mib: free, color: "#ffffff", pattern: true });
  const total = Math.max(i.ramMiB, used);
  $("membar").innerHTML =
    `<div class="bar" role="img" aria-label="${esc(`Memory: ${segs.map((s) => `${s.label} ${fmtMiB(s.mib)}`).join(", ")}, of ${fmtMiB(i.ramMiB)} RAM.`)}">` +
    segs.map((s) => `<div class="seg" style="flex:${s.mib / total};background:${s.pattern ? "repeating-linear-gradient(135deg,#fff 0 5px,#dfe6e2 5px 7px)" : s.color}"></div>`).join("") +
    `</div><ol>` +
    segs.map((s) => `<li><span class="sw" style="background:${s.pattern ? "repeating-linear-gradient(135deg,#fff 0 3px,#c3cdc7 3px 5px)" : s.color}"></span><span>${esc(s.label)}</span><b>${fmtMiB(s.mib)}</b></li>`).join("") +
    `</ol>` +
    (free < 0 ? `<p class="over">Over by ${fmtMiB(-free)}: the reserved items and the pool do not fit in ${fmtMiB(i.ramMiB)}.</p>` : `<p class="help">Total ${fmtMiB(i.ramMiB)}; workers use ${fmtPct(workers / i.ramMiB, 0)} of RAM at the recommended size.</p>`);
}

function renderRows(p: Plan): void {
  const tb = $("rows").querySelector("tbody")!;
  tb.innerHTML = p.rows
    .map((r) => {
      const b = r.burst;
      const err = b ? b.share504 + b.share502Killed + b.shareRejected : NaN;
      const cls = r.workers === p.settings.maxChildren ? ' class="rec"' : "";
      return `<tr${cls}><td>${r.workers}</td><td>${fmtMiB(r.memoryMiB)}${r.fitsMemory ? "" : " over"}</td><td>${fmtPct(r.erlang.pWait)}</td><td>${fmtMs(r.erlang.p95Wait)}</td><td>${fmtPct(r.steady.pWait)}</td><td>${fmtMs(r.steady.p95Wait)}</td><td>${fmtMs(r.steady.p99Wait)}</td><td>${b ? fmtMs(b.p95Wait) : "-"}</td><td>${b ? fmtPct(err, 2) : "-"}</td><td class="txt ${r.meetsTarget ? "yes" : "no"}">${r.meetsTarget ? "yes" : "no"}</td></tr>`;
    })
    .join("");
}

// ---------------------------------------------------------------- copy
async function copy(text: string, btn: HTMLButtonElement): Promise<void> {
  const label = btn.textContent;
  try {
    await navigator.clipboard.writeText(text);
    btn.textContent = "Copied";
  } catch {
    btn.textContent = "Copy failed: select the text";
  }
  setTimeout(() => (btn.textContent = label), 1600);
}
$("copy-config").addEventListener("click", (e) => lastPlan && copy(lastPlan.config, e.currentTarget as HTMLButtonElement));
$("copy-config-2").addEventListener("click", (e) => lastPlan && copy(lastPlan.config, e.currentTarget as HTMLButtonElement));
$("copy-link").addEventListener("click", (e) => {
  const i = readForm() ?? lastPlan?.plan.input ?? DEFAULT_INPUT;
  copy(`${location.origin}${location.pathname}#planner?${encodeState(i)}`, e.currentTarget as HTMLButtonElement);
});

// ---------------------------------------------------------------- memory paste
let memStats: MemStats | null = null;
function parseMem(): void {
  const text = $<HTMLTextAreaElement>("mem-text").value;
  const out = $("mem-result");
  const use = $<HTMLButtonElement>("mem-use");
  if (!text.trim()) { out.textContent = ""; use.disabled = true; memStats = null; return; }
  const parsed = parseMemory(text);
  memStats = memoryStats(parsed);
  if (!memStats) {
    out.className = "parse-result bad";
    out.textContent = `No worker memory found${parsed.skipped[0] ? ` (line ${parsed.skipped[0].line} not understood)` : ""}. Paste smem or ps output with a header line, or one RSS value in KiB per line.`;
    use.disabled = true;
    return;
  }
  const st = memStats;
  out.className = "parse-result";
  out.innerHTML = `${st.count} workers, ${st.metric.toUpperCase()}${parsed.excludedMaster ? ", master excluded" : ""}${parsed.skipped.length ? `, ${parsed.skipped.length} lines skipped` : ""}: p50 <b>${st.p50.toFixed(1)}</b>, p95 <b>${st.p95.toFixed(1)}</b>, max <b>${st.max.toFixed(1)}</b> MiB.${st.metric === "rss" ? " RSS counts shared pages in every worker; PSS from smem is tighter." : ""}`;
  use.disabled = false;
}
$("mem-text").addEventListener("input", parseMem);
$("mem-sample").addEventListener("click", () => { $<HTMLTextAreaElement>("mem-text").value = smemExample; parseMem(); });
$("mem-use").addEventListener("click", () => {
  if (!memStats) return;
  $<HTMLInputElement>("workerMiB").value = String(Math.ceil(memStats.p95));
  $<HTMLSelectElement>("workerMetric").value = memStats.metric;
  onChange();
  $("mem-result").insertAdjacentText("beforeend", ` Applied ${Math.ceil(memStats.p95)} MiB.`);
});

// ---------------------------------------------------------------- status paste
let statusFacts: ReturnType<typeof parseFpmStatus> | null = null;
function parseStatus(): void {
  const text = $<HTMLTextAreaElement>("status-text").value;
  const out = $("status-result");
  const use = $<HTMLButtonElement>("status-use");
  statusFacts = null;
  use.disabled = true;
  if (!text.trim()) { out.textContent = ""; return; }
  try {
    const f = parseFpmStatus(text);
    statusFacts = f;
    out.className = "parse-result";
    const bits = [`pool ${f.pool} (${f.processManager})`, `${f.lifetimeMeanRate.toFixed(2)} req/s lifetime average`, `max active ${f.maxActiveProcesses}`, `max children reached ${f.maxChildrenReached}`];
    if (f.serviceP50 !== undefined) bits.push(`last-request p50 ${fmtMs(f.serviceP50)}, p95 ${fmtMs(f.serviceP95 ?? 0)} (${f.sampledRequests} samples)`);
    if (f.cpuShare !== undefined) bits.push(`CPU share ${fmtPct(f.cpuShare, 0)}`);
    out.innerHTML = esc(bits.join("; ")) + "." + f.warnings.map((w) => `<br>${esc(w)}.`).join("");
    use.disabled = false;
  } catch (e) {
    out.className = "parse-result bad";
    out.textContent = (e as Error).message;
  }
}
$("status-text").addEventListener("input", parseStatus);
$("status-sample").addEventListener("click", () => { $<HTMLTextAreaElement>("status-text").value = statusExample; parseStatus(); });
$("status-use").addEventListener("click", () => {
  const f = statusFacts;
  if (!f) return;
  const applied: string[] = [];
  if (f.serviceP50 !== undefined && f.serviceP95 !== undefined && f.sampledRequests >= 5) {
    $<HTMLInputElement>("p50").value = String(Math.round(f.serviceP50 * 1000));
    $<HTMLInputElement>("p95").value = String(Math.round(Math.max(f.serviceP95, f.serviceP50) * 1000));
    applied.push("service times");
  }
  if (f.cpuShare !== undefined) { $<HTMLInputElement>("cpuShare").value = String(Math.round(f.cpuShare * 100)); applied.push("CPU share"); }
  if (f.listenQueueLen > 0) { $<HTMLInputElement>("backlog").value = String(f.listenQueueLen); applied.push("backlog"); }
  if (/^[A-Za-z0-9_.-]{1,40}$/.test(f.pool)) { $<HTMLInputElement>("poolName").value = f.pool; applied.push("pool name"); }
  onChange();
  $("status-result").insertAdjacentText("beforeend", ` Applied: ${applied.join(", ") || "nothing usable"}.`);
});

// ---------------------------------------------------------------- form wiring
$("inputs").addEventListener("input", (e) => {
  const t = e.target as HTMLElement;
  if (t.closest(".paste")) return;
  onChange();
});
$("inputs").addEventListener("change", (e) => {
  if ((e.target as HTMLElement).closest(".paste")) return;
  onChange();
});
$("reserved-add").addEventListener("click", () => {
  const cur = readReserved();
  cur.push({ label: "", mib: 256 });
  renderReserved(cur);
  const inputs = $("reserved-list").querySelectorAll<HTMLInputElement>('input[type="text"]');
  inputs[inputs.length - 1]?.focus();
  onChange();
});
$("reset").addEventListener("click", () => {
  writeForm(DEFAULT_INPUT);
  for (const el of document.querySelectorAll("[aria-invalid]")) el.removeAttribute("aria-invalid");
  for (const el of document.querySelectorAll(".field .err")) el.remove();
  onChange();
});

// ---------------------------------------------------------------- replay
interface ReplayMsg { ms: number; label: string; truncated: boolean; scale: number; summary: LogSummary; rows: ReplayRow[]; requests: number }
let hasLog = false;
function setReplayState(text: string, state: "" | "busy" | "bad" = ""): void {
  const el = $("rp-state");
  el.textContent = text;
  el.className = `runstate ${state}`;
}
function replayBusy(on: boolean): void {
  $<HTMLButtonElement>("rp-synth").disabled = on;
  $<HTMLInputElement>("rp-file").disabled = on;
  $("rp-results").setAttribute("aria-busy", String(on));
}
function runReplay(source: { type: "synthetic" } | { type: "file"; file: File } | { type: "cached" }): void {
  const scale = Number($<HTMLInputElement>("rp-scale").value);
  const read = Number($<HTMLInputElement>("rp-read").value);
  if (!(scale >= 0.1 && scale <= 20)) { setReplayState("Traffic multiplier must be between 0.1 and 20.", "bad"); return; }
  if (!(read >= 1)) { setReplayState("fastcgi_read_timeout must be at least 1 s.", "bad"); return; }
  latestReplay = ++seq;
  replayBusy(true);
  setReplayState(source.type === "cached" ? "Replaying" : "Loading the log", "busy");
  worker.postMessage({ kind: "replay", id: latestReplay, source, scale, workers: $<HTMLInputElement>("rp-workers").value, readTimeout: read });
}
$("rp-synth").addEventListener("click", () => runReplay({ type: "synthetic" }));
$("rp-file").addEventListener("change", () => {
  const f = $<HTMLInputElement>("rp-file").files?.[0];
  if (f) runReplay({ type: "file", file: f });
});
for (const id of ["rp-scale", "rp-workers", "rp-read"]) $(id).addEventListener("change", () => hasLog && runReplay({ type: "cached" }));
const drop = $("drop");
drop.addEventListener("dragover", (e) => { e.preventDefault(); drop.classList.add("over"); });
drop.addEventListener("dragleave", () => drop.classList.remove("over"));
drop.addEventListener("drop", (e) => {
  e.preventDefault();
  drop.classList.remove("over");
  const f = e.dataTransfer?.files[0];
  if (f) runReplay({ type: "file", file: f });
});

function renderReplay(m: ReplayMsg): void {
  hasLog = true;
  const s = m.summary;
  $("rp-results").hidden = false;
  setReplayState(`${m.label}: ${s.parsed.toLocaleString("en-US")} lines parsed${s.errorCount ? `, ${s.errorCount.toLocaleString("en-US")} skipped` : ""}${m.truncated ? " (stopped at 3,000,000 lines)" : ""}; replayed ${m.requests.toLocaleString("en-US")} PHP requests at ${m.scale}x in ${Math.round(m.ms)} ms.`);
  const fig = (t: string, v: string, note = "") => `<div><dt>${t}</dt><dd>${v}${note ? `<small>${note}</small>` : ""}</dd></div>`;
  $("rp-figures").innerHTML = [
    fig("Log span", `${(s.span / 3600).toFixed(2)} h`, s.wholeSecondTimestamps ? "whole-second timestamps, spread within each second (seeded)" : "sub-second timestamps"),
    fig("Reached PHP", fmtPct(s.php / Math.max(1, s.parsed)), `${s.php.toLocaleString("en-US")} requests; ${s.servedByNginx.toLocaleString("en-US")} served by nginx`),
    fig("Mean PHP rate", `${(s.meanRate * m.scale).toFixed(2)} req/s`, "what a daily-average calculator uses"),
    fig("Busiest minute", `${(s.peakRate * m.scale).toFixed(2)} req/s`, `${(s.peakRate / Math.max(s.meanRate, 1e-9)).toFixed(1)}x the mean`),
    fig("Mean upstream time", fmtMs(s.meanService), `SCV ${s.serviceScv.toFixed(2)} (exponential = 1)`),
  ].join("");

  const rate = s.rate.values;
  const rateSpec: ChartSpec = {
    summary: `PHP requests per second per minute over ${(s.span / 3600).toFixed(1)} hours. Mean ${(s.meanRate * m.scale).toFixed(1)}, busiest minute ${(s.peakRate * m.scale).toFixed(1)}.`,
    x: { label: "Minutes from the first request", min: 0, max: Math.max(1, rate.length), format: (v) => String(v) },
    y: { label: "PHP req/s", scale: "linear", min: 0, max: niceMax(s.peakRate * m.scale * 1.1), format: (v) => String(v) },
    series: [{ label: `Per-minute rate${m.scale !== 1 ? ` x ${m.scale}` : ""}`, color: COLORS.steady, marker: "none", step: true, points: [...rate.map((v, k) => ({ x: k, y: v * m.scale })), { x: rate.length, y: (rate[rate.length - 1] ?? 0) * m.scale }] }],
    hlines: [{ at: s.meanRate * m.scale, label: `mean ${(s.meanRate * m.scale).toFixed(1)} req/s`, color: COLORS.erlang, dash: "6 4" }],
    stops: rate.map((_, k) => k),
    describe: (x) => ({ title: `Minute ${x}`, rows: [["PHP req/s", ((rate[x] ?? 0) * m.scale).toFixed(2)], ["vs mean", `${(((rate[x] ?? 0) / Math.max(s.meanRate, 1e-9))).toFixed(2)}x`]] }),
  };
  renderLegend($("lg-rate"), rateSpec);
  drawChart($("ch-rate"), rateSpec, tooltip);

  const rows = m.rows;
  const all = rows.flatMap((r) => [r.sim.p95Wait, r.erlangPeakMinute.p95Wait].map((v) => v * 1000)).filter(Number.isFinite);
  const yMax = 10 ** Math.ceil(Math.log10(Math.max(1000, ...all)));
  const toMs = (v: number) => (Number.isFinite(v) ? Math.max(1, v * 1000) : yMax);
  const byW = new Map(rows.map((r) => [r.workers, r]));
  const rpSpec: ChartSpec = {
    summary: `p95 queue wait by pool size for the replayed log, against Erlang C at the mean rate and at the busiest minute's rate.`,
    x: { label: "pool size (workers)", min: rows[0]!.workers, max: rows[rows.length - 1]!.workers, format: (v) => String(v) },
    y: { label: "p95 queue wait (log scale)", scale: "log", min: 1, max: yMax, format: msFmt },
    series: [
      { label: "Erlang C, mean rate", color: COLORS.erlang, dash: "6 4", marker: "square", points: rows.map((r) => ({ x: r.workers, y: toMs(r.erlangMeanRate.p95Wait) })) },
      { label: "Erlang C, busiest minute", color: COLORS.erlang, dash: "2 3", marker: "none", points: rows.map((r) => ({ x: r.workers, y: toMs(r.erlangPeakMinute.p95Wait) })) },
      { label: "Replay (simulation)", color: COLORS.burst, marker: "triangle", points: rows.map((r) => ({ x: r.workers, y: toMs(r.sim.p95Wait) })) },
    ],
    stops: rows.map((r) => r.workers),
    describe: (x) => {
      const r = byW.get(x)!;
      return { title: `${x} workers`, rows: [["Replay p95", fmtMs(r.sim.p95Wait)], ["Replay 504", fmtPct(r.sim.share504, 2)], ["Refused", fmtPct(r.sim.shareRejected, 2)], ["Erlang C mean rate", fmtMs(r.erlangMeanRate.p95Wait)], ["Erlang C busiest min", fmtMs(r.erlangPeakMinute.p95Wait)]] };
    },
  };
  renderLegend($("lg-rp"), rpSpec);
  drawChart($("ch-rp"), rpSpec, tooltip);

  $("rp-classes").querySelector("tbody")!.innerHTML = s.classes
    .map((c) => `<tr><td class="txt">${c.cls}</td><td>${c.requests.toLocaleString("en-US")}</td><td>${c.php.toLocaleString("en-US")}</td><td>${fmtPct(c.phpShare)}</td><td>${c.php ? fmtMs(c.p50) : "-"}</td><td>${c.php ? fmtMs(c.p95) : "-"}</td><td>${Math.round(c.workerSeconds).toLocaleString("en-US")}</td></tr>`)
    .join("");
  $("rp-ajax").textContent = s.topAjaxActions.length ? `admin-ajax actions by worker time: ${s.topAjaxActions.map((a) => `${a.action} ${Math.round(a.workerSeconds)} s`).join(", ")}.` : "";
  $("rp-rows").querySelector("tbody")!.innerHTML = rows
    .map((r) => `<tr><td>${r.workers}</td><td>${fmtPct(r.sim.pWait)}</td><td>${fmtMs(r.sim.p95Wait)}</td><td>${fmtMs(r.sim.p99Wait)}</td><td>${fmtMs(r.sim.maxWait)}</td><td>${fmtPct(r.sim.share504, 2)}</td><td>${fmtPct(r.sim.shareRejected, 2)}</td><td>${fmtMs(r.erlangMeanRate.p95Wait)}</td><td>${fmtMs(r.erlangPeakMinute.p95Wait)}</td></tr>`)
    .join("");
  $("rp-errors").textContent = s.errors.length ? `Skipped lines (first ${s.errors.length}): ${s.errors.slice(0, 5).map((e) => `line ${e.line}: ${e.reason}`).join("; ")}.` : "";
}

function niceMax(v: number): number {
  if (!(v > 0)) return 1;
  const mag = 10 ** Math.floor(Math.log10(v));
  return ([1, 2, 2.5, 5, 10].map((k) => k * mag).find((k) => k >= v) ?? 10 * mag);
}

// ---------------------------------------------------------------- notes
let validationLoaded = false;
async function loadValidation(): Promise<void> {
  if (validationLoaded) return;
  validationLoaded = true;
  const box = $("validation");
  try {
    const r = await fetch("validation.json");
    if (!r.ok) throw new Error(`HTTP ${r.status}`);
    const v = await r.json();
    const t = (head: string[], rows: (string | number)[][]) => `<div class="scroll" tabindex="0" role="region" aria-label="${esc(head.join(", "))}"><table><thead><tr>${head.map((h) => `<th scope="col">${h}</th>`).join("")}</tr></thead><tbody>${rows.map((r) => `<tr>${r.map((c) => `<td>${c}</td>`).join("")}</tr>`).join("")}</tbody></table></div>`;
    const pe = v.erlangPublishedExample;
    const sc = v.simulationConvergence;
    const pk = v.pollaczekKhinchine;
    const ev = v.erlangVersusSimulation;
    box.innerHTML =
      `<h4>Erlang C against the published worked example</h4><p class="help">${esc(pe.source)}.</p>` +
      t(["Agents", "Published P(wait)", "Computed", "Published SL 20 s", "Computed"], pe.rows.map((r: Record<string, number>) => [r.workers!, r.pWait!, r.computedPWait!, r.serviceLevel20s!, r.computedServiceLevel20s!])) +
      `<h4>Erlang C against exact rational arithmetic</h4><p class="help">${esc(v.erlangExactReference.source)}: ${v.erlangExactReference.cases} cases, largest relative error ${Number(v.erlangExactReference.maxRelativeError).toExponential(1)}.</p>` +
      `<h4>Simulation convergence to Erlang C</h4><p class="help">${esc(sc.model)}. Erlang C mean wait ${Number(sc.erlangMeanWaitMs).toFixed(1)} ms. Five seeds per size; the error shrinks roughly with the square root of the run length.</p>` +
      t(["Requests per run", "Mean wait by seed (ms)", "Mean abs. error"], sc.rows.map((r: { requests: number; meanWaitMs: number[]; meanAbsRelErrorMeanWait: number }) => [r.requests.toLocaleString("en-US"), r.meanWaitMs.map((x) => x.toFixed(1)).join(", "), fmtPct(r.meanAbsRelErrorMeanWait)])) +
      `<h4>Lognormal service against Pollaczek-Khinchine</h4><p class="help">${esc(pk.model)}, ${Number(pk.requests).toLocaleString("en-US")} requests: exact mean wait ${Number(pk.exactMeanWaitMs).toFixed(1)} ms, simulated ${Number(pk.simulatedMeanWaitMs).toFixed(1)} ms (error ${fmtPct(pk.relativeError, 2)}).</p>` +
      `<h4>Where Erlang C falls short</h4><p class="help">${esc(ev.scenario)}: Erlang C asks for ${ev.erlangWorkers} workers, the simulation for ${ev.simulationWorkers}. At ${ev.erlangWorkers} workers Erlang C predicts p95 ${Math.round(ev.atErlangCount.erlangP95WaitMs)} ms; the simulation gives ${Math.round(ev.atErlangCount.simSteadyP95WaitMs)} ms steady and ${(ev.atErlangCount.simBurstP95WaitMs / 1000).toFixed(1)} s during the burst, with ${fmtPct(ev.atErlangCount.simBurstErrorShare)} of burst requests refused or timed out.</p>`;
  } catch (e) {
    validationLoaded = false;
    box.innerHTML = `<p class="err">Could not load validation.json (${esc((e as Error).message)}).</p>`;
  }
}

// ---------------------------------------------------------------- boot
/** Narrow screens start with the inputs folded so the recommendation is in view. */
function setInputsOpen(open: boolean): void {
  $("inputs").classList.toggle("collapsed", !open);
  const t = $("inputs-toggle");
  t.setAttribute("aria-expanded", String(open));
  t.textContent = open ? "Hide the inputs" : "Show and edit the inputs";
}
$("inputs-toggle").addEventListener("click", () => setInputsOpen($("inputs").classList.contains("collapsed")));

function boot(): void {
  const ex = lognormalFromQuantiles(0.16, 0.9);
  $("n-mean-example").textContent = `${Math.round(mean(ex) * 1000)} ms`;
  const h = location.hash.slice(1);
  const [view, query = ""] = h.split("?");
  const input = view === "planner" && query ? decodeState(query) : cloneInput(DEFAULT_INPUT);
  writeForm(input);
  selectTab(view === "replay" || view === "notes" ? view : "planner");
  const ok = readForm();
  setInputsOpen(!ok || !matchMedia("(max-width: 920px)").matches);
  requestPlan(ok ?? DEFAULT_INPUT);
}
boot();
window.addEventListener("hashchange", () => {
  const [view, query = ""] = location.hash.slice(1).split("?");
  if (view === "planner" && query) { writeForm(decodeState(query)); onChange(); }
  selectTab(view === "replay" || view === "notes" ? view : "planner");
});
