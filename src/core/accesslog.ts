// Access log parsing and WordPress route classification.
//
// Formats:
//  - nginx/Apache combined, optionally followed by timing fields, either as key=value
//    (rt=0.123 urt="0.120" / request_time=.. upstream_response_time=..) or as one or two
//    bare trailing numbers ($request_time [$upstream_response_time]).
//  - JSON lines with nginx variable names (time_iso8601|time_local|msec, request or
//    request_method + request_uri, status, request_time, upstream_response_time).
//
// A request reached PHP when it has an upstream_response_time. "-" means nginx answered it
// itself (static file, fastcgi_cache hit, redirect).

export interface LogRecord {
  /** Unix time in seconds (may be fractional). */
  time: number;
  /** True when the timestamp only has whole-second resolution. */
  wholeSecond: boolean;
  method: string;
  path: string;
  query: string;
  status: number;
  /** Seconds, or null when absent. */
  requestTime: number | null;
  /** Seconds spent in the upstream (PHP-FPM), or null when nginx served it itself. */
  upstreamTime: number | null;
}

export interface ParseError {
  line: number;
  reason: string;
  text: string;
}

const COMBINED =
  /^(\S+) \S+ (\S+) \[([^\]]+)\] "((?:[^"\\]|\\.)*)" (\d{3}) (\S+)(?: "((?:[^"\\]|\\.)*)" "((?:[^"\\]|\\.)*)")?(.*)$/;

const MONTHS: Record<string, number> = { Jan: 0, Feb: 1, Mar: 2, Apr: 3, May: 4, Jun: 5, Jul: 6, Aug: 7, Sep: 8, Oct: 9, Nov: 10, Dec: 11 };

/** "10/Oct/2026:13:55:36 +0200" -> unix seconds. */
export function parseTimeLocal(s: string): number | null {
  const m = /^(\d{2})\/(\w{3})\/(\d{4}):(\d{2}):(\d{2}):(\d{2})(\.\d+)? ([+-])(\d{2})(\d{2})$/.exec(s.trim());
  if (!m) return null;
  const mon = MONTHS[m[2]!];
  if (mon === undefined) return null;
  const year = +m[3]!, day = +m[1]!, hour = +m[4]!, minute = +m[5]!, second = +m[6]!;
  const offH = +m[9]!, offM = +m[10]!;
  if (hour > 23 || minute > 59 || second > 59 || offH > 23 || offM > 59) return null;
  const leap = year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0);
  const days = [31, leap ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31][mon]!;
  if (day < 1 || day > days) return null;
  const dt = new Date(0);
  dt.setUTCFullYear(year, mon, day);
  dt.setUTCHours(hour, minute, second, 0);
  const utc = dt.getTime() / 1000 + (m[7] ? parseFloat(m[7]) : 0);
  const off = (offH * 60 + offM) * 60 * (m[8] === "-" ? -1 : 1);
  return utc - off;
}

/**
 * upstream_response_time can list several values: "0.120, 0.050" (next upstream tried)
 * or "0.120 : 0.050" (internal redirect to another upstream). Each attempt held a worker,
 * so the sum is the total upstream time.
 */
export function parseUpstreamTime(v: unknown): number | null {
  if (v === null || v === undefined) return null;
  if (typeof v === "number") return Number.isFinite(v) && v >= 0 ? v : null;
  const parts = String(v).split(/[,:]/).map((p) => p.trim()).filter((p) => p && p !== "-");
  if (!parts.length) return null;
  let sum = 0;
  for (const p of parts) {
    const x = Number(p);
    if (!Number.isFinite(x) || x < 0) return null;
    sum += x;
  }
  return sum;
}

function splitRequest(req: string): { method: string; path: string; query: string } | null {
  const m = /^([A-Z]+) (\S+)(?: HTTP\/[\d.]+)?$/.exec(req);
  if (!m) return null;
  return { method: m[1]!, ...splitUri(m[2]!) };
}

function splitUri(uri: string): { path: string; query: string } {
  const q = uri.indexOf("?");
  return q === -1 ? { path: uri, query: "" } : { path: uri.slice(0, q), query: uri.slice(q + 1) };
}

function parseTrailing(rest: string): { requestTime: number | null; upstreamTime: number | null } {
  const t = rest.trim();
  if (!t) return { requestTime: null, upstreamTime: null };
  const kv: Record<string, string> = {};
  for (const m of t.matchAll(/([a-z_]+)=("(?:[^"]*)"|\S+)/gi)) kv[m[1]!.toLowerCase()] = m[2]!.replace(/^"|"$/g, "");
  if (Object.keys(kv).length) {
    const rt = kv.rt ?? kv.request_time;
    const urt = kv.urt ?? kv.upstream_response_time ?? kv.upstream_time ?? kv.uht;
    return { requestTime: rt !== undefined ? parseUpstreamTime(rt) : null, upstreamTime: urt !== undefined ? parseUpstreamTime(urt) : null };
  }
  // Bare trailing fields: "$request_time $upstream_response_time" (upstream may be quoted or a list).
  const m = /^(\d+(?:\.\d+)?)(?:\s+"?([-\d.,: ]+?)"?)?$/.exec(t);
  if (!m) return { requestTime: null, upstreamTime: null };
  return { requestTime: Number(m[1]), upstreamTime: m[2] !== undefined ? parseUpstreamTime(m[2]) : null };
}

export function parseLine(line: string): LogRecord | string {
  const s = line.trim();
  if (!s) return "empty line";
  if (s.startsWith("{")) return parseJsonLine(s);
  const m = COMBINED.exec(s);
  if (!m) return "not a combined/common log line";
  const time = parseTimeLocal(m[3]!);
  if (time === null) return "bad timestamp";
  const req = splitRequest(m[4]!);
  if (!req) return "bad request line";
  const status = +m[5]!;
  if (status < 100) return "bad status";
  const tr = parseTrailing(m[9] ?? "");
  return { time, wholeSecond: !/\.\d/.test(m[3]!), ...req, status, ...tr };
}

function parseJsonLine(s: string): LogRecord | string {
  let o: Record<string, unknown>;
  try {
    o = JSON.parse(s) as Record<string, unknown>;
  } catch {
    return "invalid JSON";
  }
  let time: number | null = null;
  let wholeSecond = true;
  const msec = o.msec;
  const msecN = typeof msec === "number" ? msec : typeof msec === "string" && msec.trim() !== "" ? Number(msec) : NaN;
  if (Number.isFinite(msecN)) {
    time = msecN;
    wholeSecond = false;
  } else {
    const iso = typeof o.time_iso8601 === "string" ? o.time_iso8601 : typeof o["@timestamp"] === "string" ? o["@timestamp"] : typeof o.timestamp === "string" ? o.timestamp : null;
    if (iso !== null) {
      const ms = Date.parse(iso);
      if (Number.isFinite(ms)) {
        time = ms / 1000;
        wholeSecond = !/\d\.\d/.test(iso);
      }
    }
    if (time === null && typeof o.time_local === "string") {
      const t = parseTimeLocal(o.time_local);
      if (t !== null) {
        time = t;
        wholeSecond = !/\.\d/.test(o.time_local);
      }
    }
  }
  if (time === null) return "no usable timestamp (msec, time_iso8601 or time_local)";
  let req: { method: string; path: string; query: string } | null = null;
  if (typeof o.request === "string") req = splitRequest(o.request);
  else if (typeof o.request_uri === "string" || typeof o.uri === "string") {
    req = { method: String(o.request_method ?? o.method ?? "GET"), ...splitUri(String(o.request_uri ?? o.uri)) };
    if (typeof o.args === "string" && !req.query) req.query = o.args;
  }
  if (!req) return "no request or request_uri";
  const status = Number(o.status);
  if (!Number.isInteger(status) || status < 100 || status > 999) return "no status";
  const rt = o.request_time === undefined ? null : parseUpstreamTime(o.request_time);
  return { time, wholeSecond, ...req, status, requestTime: rt, upstreamTime: parseUpstreamTime(o.upstream_response_time) };
}

export const ROUTE_CLASSES = [
  "frontend",
  "cart-checkout",
  "wc-ajax",
  "admin-ajax",
  "wp-json",
  "wp-admin",
  "wp-login",
  "xmlrpc",
  "wp-cron",
  "feed",
  "static",
] as const;
export type RouteClass = (typeof ROUTE_CLASSES)[number];

const STATIC_EXT = /\.(?:css|js|mjs|map|png|jpe?g|gif|webp|avif|svg|ico|bmp|woff2?|ttf|otf|eot|mp4|webm|mp3|ogg|pdf|zip|gz|txt)$/i;

/** WordPress-aware route class. Order matters: the first match wins. */
export function classify(path: string, query: string): RouteClass {
  const p = path.toLowerCase();
  if (p.endsWith("/wp-admin/admin-ajax.php")) return "admin-ajax";
  if (/(?:^|&)wc-ajax=/.test(query)) return "wc-ajax";
  if (p.includes("/wp-json/") || p.endsWith("/wp-json") || /(?:^|&)rest_route=/.test(query)) return "wp-json";
  if (p.includes("/wp-admin/") || p.endsWith("/wp-admin")) return "wp-admin";
  if (p.endsWith("/wp-login.php")) return "wp-login";
  if (p.endsWith("/xmlrpc.php")) return "xmlrpc";
  if (p.endsWith("/wp-cron.php")) return "wp-cron";
  if (/\/(?:cart|checkout|my-account|basket)(?:\/|$)/.test(p) || /(?:^|&)add-to-cart=/.test(query)) return "cart-checkout";
  if (/\/feed(?:\/|$)/.test(p) || /(?:^|&)feed=/.test(query)) return "feed";
  if (STATIC_EXT.test(p) || p.startsWith("/wp-content/uploads/")) return "static";
  return "frontend";
}

/** admin-ajax action name from the query string, if any. */
export function ajaxAction(query: string): string | null {
  const m = /(?:^|&)action=([^&]*)/.exec(query);
  if (!m) return null;
  try {
    return decodeURIComponent(m[1]!.replace(/\+/g, " "));
  } catch {
    return m[1]!;
  }
}
