// Runs the planner and log replay off the main thread.

import { plan, type PlanInput } from "../src/core/plan.js";
import { poolConfig } from "../src/core/poolconfig.js";
import { LogCollector, parseWorkerList, replay, scaledWorkload, summarize, traceWorkload } from "../src/core/replay.js";
import { DEFAULT_SYNTH, synthLog } from "../src/core/synth.js";
import { VERSION } from "../src/version.js";

export type ReplaySource = { type: "synthetic" } | { type: "file"; file: File } | { type: "cached" };
export type Request =
  | { kind: "plan"; id: number; input: PlanInput }
  | { kind: "replay"; id: number; source: ReplaySource; scale: number; workers: string; readTimeout: number };

const MAX_LINES = 3_000_000;
let cached: { collector: LogCollector; label: string; truncated: boolean } | null = null;

const post = (m: unknown) => (self as unknown as Worker).postMessage(m);

self.onmessage = async (ev: MessageEvent<Request>) => {
  const req = ev.data;
  const t0 = performance.now();
  try {
    if (req.kind === "plan") {
      const p = plan(req.input);
      post({ kind: "plan", id: req.id, ms: performance.now() - t0, plan: p, config: poolConfig(p, VERSION) });
      return;
    }
    if (req.source.type !== "cached" || !cached) {
      if (req.source.type === "cached") throw new Error("No log loaded yet.");
      cached = req.source.type === "synthetic" ? loadSynthetic(req.id) : await loadFile(req.source.file, req.id);
    }
    const c = cached.collector;
    if (!c.parsed) throw new Error(`No line could be parsed (${c.errorCount} rejected${c.errors[0] ? `; line ${c.errors[0].line}: ${c.errors[0].reason}` : ""}).`);
    post({ kind: "progress", id: req.id, text: "Replaying through the queue" });
    const s = summarize(c);
    if (!s.php) throw new Error("No request has an upstream time. Add $upstream_response_time to the log format.");
    const trace = traceWorkload(c, 1);
    const scale = req.scale;
    const w = scale === 1 ? trace : scaledWorkload(trace, scale, 2);
    const peakA = s.peakRate * scale * s.meanService;
    const list = req.workers.trim()
      ? parseWorkerList(req.workers)
      : parseWorkerList(`${Math.max(1, Math.floor(peakA * 0.6))}..${Math.ceil(peakA * 2.2) + 6}`);
    if (list.length > 120) throw new RangeError("At most 120 pool sizes per replay; use a step, e.g. 8..200:4.");
    const rows = replay(w, list, { readTimeout: req.readTimeout, terminateTimeout: req.readTimeout, backlog: 511 }, {
      meanRate: s.meanRate * scale,
      peakRate: s.peakRate * scale,
      meanService: s.meanService,
    });
    post({ kind: "replay", id: req.id, ms: performance.now() - t0, label: cached.label, truncated: cached.truncated, scale, summary: s, rows, requests: w.arrivals.length });
  } catch (e) {
    post({ kind: "error", id: req.id, forKind: req.kind, message: (e as Error).message });
  }
};

function loadSynthetic(id: number) {
  post({ kind: "progress", id, text: "Generating and parsing the synthetic log" });
  const c = new LogCollector();
  for (const line of synthLog(DEFAULT_SYNTH)) c.push(line);
  return { collector: c, label: `synthetic WooCommerce log, seed ${DEFAULT_SYNTH.seed}`, truncated: false };
}

async function loadFile(file: File, id: number) {
  post({ kind: "progress", id, text: `Reading ${file.name}` });
  let stream: ReadableStream<Uint8Array> = file.stream();
  if (/\.gz$/i.test(file.name)) stream = stream.pipeThrough(new DecompressionStream("gzip") as unknown as ReadableWritablePair<Uint8Array, Uint8Array>);
  const reader = stream.pipeThrough(new TextDecoderStream() as unknown as ReadableWritablePair<string, Uint8Array>).getReader();
  const c = new LogCollector();
  let carry = "";
  let truncated = false;
  for (;;) {
    const { value, done } = await reader.read();
    if (done) break;
    const chunk = carry + value;
    const lines = chunk.split(/\r?\n/);
    carry = lines.pop() ?? "";
    for (const l of lines) c.push(l);
    if (c.lines >= MAX_LINES) {
      truncated = true;
      await reader.cancel();
      break;
    }
    if (c.lines % 200_000 < lines.length) post({ kind: "progress", id, text: `Parsed ${c.lines.toLocaleString("en-US")} lines` });
  }
  if (carry && !truncated) c.push(carry);
  return { collector: c, label: file.name, truncated };
}
