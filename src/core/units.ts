// Human units for CLI flags and display.

/** "16G", "512M", "1.5GiB", "800" (MiB) -> MiB. */
export function parseSizeMiB(s: string): number {
  const m = /^\s*(\d+(?:\.\d+)?)\s*([KMGT]?)(?:I?B)?\s*$/i.exec(s);
  if (!m) throw new RangeError(`bad size "${s}" (examples: 16G, 512M, 800)`);
  const v = parseFloat(m[1]!);
  if (!Number.isFinite(v)) throw new RangeError(`bad size "${s}" (examples: 16G, 512M, 800)`);
  const u = m[2]!.toUpperCase();
  return u === "K" ? v / 1024 : u === "G" ? v * 1024 : u === "T" ? v * 1024 * 1024 : v;
}

/** "120ms", "2s", "1.5m", "0.2" (seconds) -> seconds. */
export function parseDuration(s: string): number {
  const m = /^\s*(\d+(?:\.\d+)?)\s*(us|µs|ms|s|m|min|h)?\s*$/i.exec(s);
  if (!m) throw new RangeError(`bad duration "${s}" (examples: 120ms, 2s, 60)`);
  const v = parseFloat(m[1]!);
  if (!Number.isFinite(v)) throw new RangeError(`bad duration "${s}" (examples: 120ms, 2s, 60)`);
  switch ((m[2] ?? "s").toLowerCase()) {
    case "us":
    case "µs":
      return v / 1e6;
    case "ms":
      return v / 1000;
    case "m":
    case "min":
      return v * 60;
    case "h":
      return v * 3600;
    default:
      return v;
  }
}

/** "35%", "0.35" -> 0.35. */
export function parseFraction(s: string): number {
  const m = /^\s*(\d+(?:\.\d+)?)\s*(%?)\s*$/.exec(s);
  if (!m) throw new RangeError(`bad fraction "${s}" (examples: 35%, 0.35)`);
  const v = parseFloat(m[1]!) / (m[2] ? 100 : 1);
  if (v < 0 || v > 1) throw new RangeError(`fraction out of range 0..1: "${s}"`);
  return v;
}

export function fmtMs(seconds: number): string {
  if (!Number.isFinite(seconds)) return "unbounded";
  const ms = seconds * 1000;
  if (ms === 0) return "0 ms";
  if (ms < 10) return `${ms.toFixed(1)} ms`;
  if (ms < 10000) return `${Math.round(ms)} ms`;
  return `${(seconds).toFixed(1)} s`;
}

export function fmtPct(f: number, digits = 1): string {
  if (!Number.isFinite(f)) return "-";
  const pct = f * 100;
  if (pct > 0 && Number(pct.toFixed(digits)) === 0) return `<${(10 ** -digits).toFixed(digits)}%`;
  return `${pct.toFixed(digits)}%`;
}

export function fmtMiB(mib: number): string {
  return mib >= 1024 ? `${(mib / 1024).toFixed(1)} GiB` : `${Math.round(mib)} MiB`;
}
