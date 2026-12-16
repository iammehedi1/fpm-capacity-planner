// Parse pasted per-process memory listings for PHP-FPM workers.
//
// Accepted shapes:
//   ps -o rss= -C php-fpm8.3            one number (KiB) per line
//   ps -C php-fpm8.3 -o pid,rss,cmd     header + columns
//   ps aux | grep php-fpm               USER PID %CPU %MEM VSZ RSS ... COMMAND
//   smem -P php-fpm                     PID User Command Swap USS PSS RSS
//   smem -k ...                         values with K/M/G suffixes
//
// RSS counts every resident page the process can touch, including pages shared with the
// master and every other worker (OPcache shared memory, shared libraries, copy-on-write
// pages from the fork). Summing RSS over N workers counts those shared pages N times, so
// RSS * max_children overstates real use. PSS (proportional set size) splits each shared
// page evenly across the processes mapping it, so summing PSS gives the real total.
// USS is private memory only: what you get back when one worker exits.

export type MemMetric = "pss" | "rss" | "uss";

export interface MemSample {
  pid?: number;
  /** KiB */
  rss?: number;
  pss?: number;
  uss?: number;
  command?: string;
}

export interface MemParse {
  samples: MemSample[];
  /** Best metric present: pss over rss over uss. */
  metric: MemMetric | null;
  excludedMaster: number;
  skipped: { line: number; text: string }[];
}

export interface MemStats {
  metric: MemMetric;
  count: number;
  /** MiB */
  mean: number;
  p50: number;
  p90: number;
  p95: number;
  max: number;
  min: number;
}

const NUM = /^-?\d+(?:\.\d+)?([KMGkmg](?:i?B)?)?$/;

function toKiB(tok: string): number | null {
  const m = NUM.exec(tok);
  if (!m) return null;
  const v = parseFloat(tok);
  const unit = (m[1] ?? "").charAt(0).toUpperCase();
  return unit === "M" ? v * 1024 : unit === "G" ? v * 1024 * 1024 : v;
}

const COMMAND_HEADERS = new Set(["COMMAND", "CMD", "ARGS", "COMM", "NAME"]);

export function parseMemory(text: string): MemParse {
  const lines = text.split(/\r?\n/);
  const samples: MemSample[] = [];
  const skipped: MemParse["skipped"] = [];
  let excludedMaster = 0;
  let header: string[] | null = null;

  lines.forEach((raw, i) => {
    const line = raw.trim();
    if (!line || line.startsWith("#") || /^-+(\s+-+)*$/.test(line)) return;
    const toks = line.split(/\s+/);
    const upper = toks.map((t) => t.toUpperCase());
    if (upper.some((t) => t === "RSS" || t === "PSS" || t === "USS")) {
      header = upper;
      return;
    }
    if (/master process/i.test(line)) {
      excludedMaster++;
      return;
    }
    if (/\bgrep\b/.test(line)) return;

    if (!header) {
      // Bare numbers: one RSS value per line (ps -o rss=).
      const v = toks.length === 1 ? toKiB(toks[0]!) : null;
      if (v === null || v <= 0) skipped.push({ line: i + 1, text: raw.slice(0, 120) });
      else samples.push({ rss: v });
      return;
    }

    const s = rowFromHeader(header, toks);
    if (!s || !(s.rss || s.pss || s.uss)) skipped.push({ line: i + 1, text: raw.slice(0, 120) });
    else samples.push(s);
  });

  const metric: MemMetric | null = samples.some((s) => s.pss) ? "pss" : samples.some((s) => s.rss) ? "rss" : samples.some((s) => s.uss) ? "uss" : null;
  return { samples, metric, excludedMaster, skipped };
}

/**
 * Map a data row onto header columns. The command column can contain spaces, so
 * columns left of it are taken from the start and columns right of it from the end.
 */
function rowFromHeader(header: string[], toks: string[]): MemSample | null {
  const ci = header.findIndex((h) => COMMAND_HEADERS.has(h));
  const value = (col: number): string | undefined => {
    if (ci === -1 || col < ci) return toks[col];
    if (col === ci) return toks.slice(ci, toks.length - (header.length - 1 - ci)).join(" ");
    return toks[toks.length - (header.length - col)];
  };
  if (toks.length < header.length) return null;
  const s: MemSample = {};
  header.forEach((h, col) => {
    const v = value(col);
    if (v === undefined) return;
    if (h === "PID") s.pid = Number(v);
    else if (h === "RSS" || h === "PSS" || h === "USS") {
      const k = toKiB(v);
      if (k !== null) s[h.toLowerCase() as MemMetric] = k;
    } else if (COMMAND_HEADERS.has(h)) s.command = v;
  });
  return s;
}

export function memoryStats(parse: MemParse, metric: MemMetric | null = parse.metric): MemStats | null {
  if (!metric) return null;
  const v = parse.samples.map((s) => s[metric]).filter((x): x is number => typeof x === "number" && x > 0).map((k) => k / 1024);
  if (!v.length) return null;
  v.sort((a, b) => a - b);
  const q = (p: number) => v[Math.min(v.length - 1, Math.max(0, Math.ceil(p * v.length) - 1))]!;
  return {
    metric,
    count: v.length,
    mean: v.reduce((a, b) => a + b, 0) / v.length,
    p50: q(0.5),
    p90: q(0.9),
    p95: q(0.95),
    max: v[v.length - 1]!,
    min: v[0]!,
  };
}
