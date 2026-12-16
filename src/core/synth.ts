// Seeded synthetic access log for a WooCommerce store behind a CDN (so few static hits reach
// the origin): diurnal traffic, a page cache in front of PHP, and an email-campaign burst. Used by tests, the CLI `sample-log` command and
// the browser demo. Upstream times are pure PHP service times (the store that "wrote" this
// log had spare workers), so a replay starts from clean service-time data.

import { piecewiseArrivals } from "./arrivals.js";
import { createRng, type Rand } from "./rng.js";
import { lognormalFromQuantiles, sampler } from "./service.js";

export interface SynthOptions {
  seed: number;
  /** Unix seconds of the first line. */
  start: number;
  hours: number;
  /** Average requests/s (all requests) at the daily peak. */
  peakRps: number;
  /** Campaign burst. */
  burstAtHour: number;
  burstMinutes: number;
  burstMultiplier: number;
  /** Write $msec-style fractional timestamps instead of whole seconds. */
  fractional: boolean;
}

export const DEFAULT_SYNTH: SynthOptions = {
  seed: 42,
  start: Date.UTC(2026, 10, 24, 9, 0, 0) / 1000, // 2026-11-24 09:00 UTC
  hours: 2,
  peakRps: 36,
  burstAtHour: 1,
  burstMinutes: 12,
  burstMultiplier: 3,
  fractional: false,
};

interface ClassSpec {
  weight: number;
  /** Share answered by nginx (page cache hit, static file). */
  cached: number;
  p50: number;
  p95: number;
  /** Weight multiplier during the burst. */
  burstBoost: number;
  paths: string[];
}

const CLASSES: Record<string, ClassSpec> = {
  static: { weight: 0.2, cached: 1, p50: 0, p95: 0, burstBoost: 1, paths: ["/wp-content/themes/storefront/style.css", "/wp-includes/js/jquery/jquery.min.js", "/wp-content/uploads/2026/10/hoodie-800x800.webp", "/wp-content/plugins/woocommerce/assets/js/frontend/cart-fragments.min.js", "/favicon.ico"] },
  frontend: { weight: 0.25, cached: 0.8, p50: 0.18, p95: 0.9, burstBoost: 1, paths: ["/", "/shop/", "/product/merino-hoodie/", "/product/trail-socks/", "/product-category/outerwear/", "/blog/winter-layering/", "/?s=gloves"] },
  "cart-checkout": { weight: 0.035, cached: 0, p50: 0.35, p95: 1.6, burstBoost: 2.2, paths: ["/cart/", "/checkout/", "/my-account/", "/?add-to-cart=4021", "/checkout/order-received/88123/"] },
  "wc-ajax": { weight: 0.05, cached: 0, p50: 0.12, p95: 0.6, burstBoost: 2, paths: ["/?wc-ajax=get_refreshed_fragments", "/?wc-ajax=update_order_review", "/?wc-ajax=add_to_cart", "/?wc-ajax=checkout"] },
  "admin-ajax": { weight: 0.03, cached: 0, p50: 0.15, p95: 0.8, burstBoost: 1, paths: ["/wp-admin/admin-ajax.php?action=heartbeat", "/wp-admin/admin-ajax.php?action=heartbeat", "/wp-admin/admin-ajax.php?action=woof_draw_products", "/wp-admin/admin-ajax.php?action=wpforms_submit"] },
  "wp-json": { weight: 0.03, cached: 0, p50: 0.1, p95: 0.5, burstBoost: 1, paths: ["/wp-json/wc/store/v1/cart", "/wp-json/wp/v2/posts?per_page=3", "/wp-json/wc/store/v1/batch"] },
  "wp-admin": { weight: 0.01, cached: 0, p50: 0.4, p95: 2.0, burstBoost: 1, paths: ["/wp-admin/edit.php?post_type=shop_order", "/wp-admin/post.php?post=4021&action=edit", "/wp-admin/"] },
  "wp-login": { weight: 0.004, cached: 0, p50: 0.25, p95: 0.7, burstBoost: 1, paths: ["/wp-login.php"] },
  xmlrpc: { weight: 0.004, cached: 0, p50: 0.2, p95: 0.5, burstBoost: 1, paths: ["/xmlrpc.php"] },
  "wp-cron": { weight: 0.002, cached: 0, p50: 0.8, p95: 6.0, burstBoost: 1, paths: ["/wp-cron.php?doing_wp_cron=1764000000.1234"] },
  feed: { weight: 0.01, cached: 0.5, p50: 0.15, p95: 0.4, burstBoost: 1, paths: ["/feed/", "/product-category/outerwear/feed/"] },
};

const UAS = [
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Safari/537.36",
  "Mozilla/5.0 (iPhone; CPU iPhone OS 18_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.1 Mobile/15E148 Safari/604.1",
  "Mozilla/5.0 (Macintosh; Intel Mac OS X 14_6) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Safari/605.1.15",
];

const MON = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

function timeLocal(t: number, fractional: boolean): string {
  const d = new Date(Math.floor(t * 1000));
  const p = (n: number) => String(n).padStart(2, "0");
  const frac = fractional ? `.${String(Math.floor((t % 1) * 1000)).padStart(3, "0")}` : "";
  return `${p(d.getUTCDate())}/${MON[d.getUTCMonth()]}/${d.getUTCFullYear()}:${p(d.getUTCHours())}:${p(d.getUTCMinutes())}:${p(d.getUTCSeconds())}${frac} +0000`;
}

/** Diurnal shape: 1.0 at 15:00 UTC, about 0.3 at 03:00. */
function diurnal(hourOfDay: number): number {
  return 0.3 + 0.7 * (1 + Math.cos((2 * Math.PI * (hourOfDay - 15)) / 24)) / 2;
}

function pick<T>(rand: Rand, a: readonly T[]): T {
  return a[Math.floor(rand() * a.length)]!;
}

export function* synthLog(o: SynthOptions = DEFAULT_SYNTH): Generator<string> {
  const rand = createRng(o.seed);
  const names = Object.keys(CLASSES);
  const specs = names.map((n) => CLASSES[n]!);
  const draws = specs.map((s, i) => (s.p50 > 0 ? sampler(lognormalFromQuantiles(s.p50, s.p95), createRng(o.seed * 31 + i + 1)) : () => 0));
  const seconds = Math.round(o.hours * 3600);
  const burstFrom = o.burstAtHour * 3600, burstTo = burstFrom + o.burstMinutes * 60;
  const rates = new Float64Array(seconds);
  for (let s = 0; s < seconds; s++) {
    const hod = (((o.start + s) / 3600) % 24 + 24) % 24;
    rates[s] = o.peakRps * diurnal(hod) * (s >= burstFrom && s < burstTo ? o.burstMultiplier : 1);
  }
  const arrivals = piecewiseArrivals(rand, rates, 1);
  const total = specs.reduce((a, s) => a + s.weight, 0);
  for (const at of arrivals) {
    const inBurst = at >= burstFrom && at < burstTo;
    const w = specs.map((s) => s.weight * (inBurst ? s.burstBoost : 1));
    const sum = inBurst ? w.reduce((a, b) => a + b, 0) : total;
    let r = rand() * sum, k = 0;
    while (k < w.length - 1 && r >= w[k]!) r -= w[k++]!;
    const spec = specs[k]!;
    const name = names[k]!;
    const path = pick(rand, spec.paths);
    const cached = rand() < spec.cached;
    const svc = cached ? null : Math.max(0.004, draws[k]!());
    const method = name === "wc-ajax" && path.includes("checkout") || name === "wp-login" && rand() < 0.5 || name === "xmlrpc" ? "POST" : name === "admin-ajax" ? "POST" : "GET";
    const status = cached && name === "static" ? (rand() < 0.15 ? 304 : 200) : name === "wp-login" && method === "POST" ? 302 : 200;
    const bytes = status === 304 ? 0 : Math.round(800 + rand() * 60000);
    const ip = `${pick(rand, ["192.0.2", "198.51.100", "203.0.113"])}.${1 + Math.floor(rand() * 254)}`;
    const rt = svc === null ? rand() * 0.004 : svc + rand() * 0.003;
    const urt = svc === null ? "-" : svc.toFixed(3);
    yield `${ip} - - [${timeLocal(o.start + at, o.fractional)}] "${method} ${path} HTTP/2.0" ${status} ${bytes} "-" "${pick(rand, UAS)}" rt=${rt.toFixed(3)} urt="${urt}"`;
  }
}
