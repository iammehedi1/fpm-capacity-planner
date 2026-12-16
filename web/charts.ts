// Small SVG line chart: labelled axes with units, linear or log y, reference lines with
// direct labels, markers per series (shape + dash, never colour alone), and a crosshair
// that works with pointer and keyboard (arrow keys, Home, End).

export type Marker = "circle" | "triangle" | "square" | "none";

export interface Series {
  label: string;
  color: string;
  dash?: string;
  marker: Marker;
  /** y null = no value (gap). */
  points: { x: number; y: number | null }[];
  step?: boolean;
  width?: number;
}

export interface RefLine {
  at: number;
  label: string;
  color: string;
  dash?: string;
}

export interface ChartSpec {
  summary: string;
  x: { label: string; min: number; max: number; format: (v: number) => string };
  y: { label: string; scale: "linear" | "log"; min: number; max: number; format: (v: number) => string; ticks?: number[] };
  series: Series[];
  vlines?: RefLine[];
  hlines?: RefLine[];
  /** x positions the crosshair snaps to. */
  stops: number[];
  describe: (x: number) => { title: string; rows: [string, string][] };
}

const NS = "http://www.w3.org/2000/svg";
const esc = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");

export function markerSvg(m: Marker, cx: number, cy: number, color: string, r = 3.6): string {
  switch (m) {
    case "circle":
      return `<circle cx="${cx}" cy="${cy}" r="${r}" fill="#fff" stroke="${color}" stroke-width="1.8"/>`;
    case "triangle": {
      const h = r * 1.25;
      return `<path d="M${cx} ${cy - h}L${cx + h} ${cy + h * 0.8}L${cx - h} ${cy + h * 0.8}Z" fill="${color}" stroke="${color}" stroke-width="1"/>`;
    }
    case "square":
      return `<rect x="${cx - r}" y="${cy - r}" width="${2 * r}" height="${2 * r}" fill="${color}"/>`;
    default:
      return "";
  }
}

export function legendItem(label: string, color: string, marker: Marker, dash?: string, width = 2): string {
  return `<span><svg width="30" height="14" aria-hidden="true"><line x1="1" y1="7" x2="29" y2="7" stroke="${color}" stroke-width="${width}" ${dash ? `stroke-dasharray="${dash}"` : ""}/>${markerSvg(marker, 15, 7, color, 3.4)}</svg>${esc(label)}</span>`;
}

export function renderLegend(el: HTMLElement, spec: Pick<ChartSpec, "series" | "vlines" | "hlines">): void {
  const items = spec.series.map((s) => legendItem(s.label, s.color, s.marker, s.dash, s.width ?? 2));
  for (const r of [...(spec.vlines ?? []), ...(spec.hlines ?? [])]) items.push(legendItem(r.label, r.color, "none", r.dash ?? "5 3", 1.6));
  el.innerHTML = items.join("");
}

function niceTicks(min: number, max: number, count: number): number[] {
  const span = max - min || 1;
  const raw = span / count;
  const mag = 10 ** Math.floor(Math.log10(raw));
  const step = [1, 2, 2.5, 5, 10].map((m) => m * mag).find((s) => span / s <= count) ?? mag * 10;
  const out: number[] = [];
  for (let v = Math.ceil(min / step) * step; v <= max + step * 1e-9; v += step) out.push(Number(v.toPrecision(12)));
  return out;
}

interface Mounted {
  spec: ChartSpec;
  index: number;
  ro: ResizeObserver;
  width: number;
}
const mounted = new WeakMap<HTMLElement, Mounted>();

export function drawChart(el: HTMLElement, spec: ChartSpec, tooltip: HTMLElement): void {
  const prev = mounted.get(el);
  if (prev) {
    prev.spec = spec;
    prev.index = Math.min(prev.index, spec.stops.length - 1);
    paint(el, prev, tooltip);
    return;
  }
  // Repaint on width changes only; height follows from width, so reacting to it would loop.
  const m: Mounted = { spec, index: -1, width: 0, ro: new ResizeObserver(() => { if (Math.round(el.clientWidth) !== m.width) paint(el, m, tooltip); }) };
  mounted.set(el, m);
  m.ro.observe(el);
  paint(el, m, tooltip);
}

function paint(el: HTMLElement, m: Mounted, tooltip: HTMLElement): void {
  const spec = m.spec;
  m.width = Math.round(el.clientWidth);
  const W = Math.max(300, m.width || 600);
  const narrow = W < 520;
  const H = Math.round(Math.min(340, Math.max(250, W * 0.42)));
  const ml = narrow ? 52 : 64, mr = 18, mt = 26, mb = 48;
  const pw = W - ml - mr, ph = H - mt - mb;
  const { x, y } = spec;
  const sx = (v: number) => ml + ((v - x.min) / (x.max - x.min || 1)) * pw;
  const logMin = Math.log10(y.min), logMax = Math.log10(y.max);
  const clampY = (v: number) => Math.min(y.max, Math.max(y.min, v));
  const sy = y.scale === "log"
    ? (v: number) => mt + ph - ((Math.log10(clampY(v)) - logMin) / (logMax - logMin)) * ph
    : (v: number) => mt + ph - ((clampY(v) - y.min) / (y.max - y.min || 1)) * ph;

  const xt = niceTicks(x.min, x.max, narrow ? 5 : 10).filter((v) => v >= x.min && v <= x.max);
  const yt = y.ticks ?? (y.scale === "log" ? decades(y.min, y.max) : niceTicks(y.min, y.max, 5));
  const parts: string[] = [];
  parts.push(`<g class="grid">`);
  for (const v of yt) parts.push(`<line class="major" x1="${ml}" x2="${ml + pw}" y1="${sy(v)}" y2="${sy(v)}"/>`);
  for (const v of xt) parts.push(`<line x1="${sx(v)}" x2="${sx(v)}" y1="${mt}" y2="${mt + ph}"/>`);
  parts.push(`</g><g class="ax">`);
  parts.push(`<line x1="${ml}" x2="${ml + pw}" y1="${mt + ph}" y2="${mt + ph}" stroke="#15211c"/>`);
  parts.push(`<line x1="${ml}" x2="${ml}" y1="${mt}" y2="${mt + ph}" stroke="#15211c"/>`);
  for (const v of yt) parts.push(`<text x="${ml - 7}" y="${sy(v) + 4}" text-anchor="end">${esc(y.format(v))}</text>`);
  for (const v of xt) parts.push(`<line x1="${sx(v)}" x2="${sx(v)}" y1="${mt + ph}" y2="${mt + ph + 5}" stroke="#15211c"/><text x="${sx(v)}" y="${mt + ph + 18}" text-anchor="middle">${esc(x.format(v))}</text>`);
  parts.push(`<text class="title" x="${ml + pw / 2}" y="${H - 6}" text-anchor="middle">${esc(x.label)}</text>`);
  parts.push(`<text class="title" x="${ml}" y="${mt - 12}" text-anchor="start">${esc(y.label)}</text>`);
  parts.push(`</g>`);

  for (const h of spec.hlines ?? []) {
    const yy = sy(h.at);
    parts.push(`<line x1="${ml}" x2="${ml + pw}" y1="${yy}" y2="${yy}" stroke="${h.color}" stroke-width="1.6" stroke-dasharray="${h.dash ?? "5 3"}"/>`);
    parts.push(`<text class="ref-label" x="${ml + pw - 4}" y="${yy - 5}" text-anchor="end" fill="${h.color}">${esc(h.label)}</text>`);
  }
  (spec.vlines ?? []).forEach((v, i) => {
    if (v.at < x.min || v.at > x.max) return;
    const xx = sx(v.at);
    const right = xx > ml + pw * 0.7;
    parts.push(`<line x1="${xx}" x2="${xx}" y1="${mt}" y2="${mt + ph}" stroke="${v.color}" stroke-width="1.6" stroke-dasharray="${v.dash ?? "5 3"}"/>`);
    parts.push(`<text class="ref-label" x="${xx + (right ? -5 : 5)}" y="${mt + 12 + i * 14}" text-anchor="${right ? "end" : "start"}" fill="${v.color}" paint-order="stroke" stroke="#fff" stroke-width="3">${esc(v.label)}</text>`);
  });

  for (const s of spec.series) {
    let d = "";
    let pen = false;
    for (const p of s.points) {
      if (p.y === null || !Number.isFinite(p.y)) { pen = false; continue; }
      const px = sx(p.x), py = sy(p.y);
      if (!pen) d += `M${px.toFixed(1)} ${py.toFixed(1)}`;
      else if (s.step) d += `H${px.toFixed(1)}V${py.toFixed(1)}`;
      else d += `L${px.toFixed(1)} ${py.toFixed(1)}`;
      pen = true;
    }
    parts.push(`<path d="${d}" fill="none" stroke="${s.color}" stroke-width="${s.width ?? 2}" ${s.dash ? `stroke-dasharray="${s.dash}"` : ""} stroke-linejoin="round"/>`);
    if (s.marker !== "none") {
      const every = Math.max(1, Math.ceil(s.points.length / (narrow ? 14 : 28)));
      s.points.forEach((p, i) => {
        if (p.y === null || !Number.isFinite(p.y) || i % every) return;
        parts.push(markerSvg(s.marker, sx(p.x), sy(p.y), s.color));
      });
    }
  }
  parts.push(`<line class="crosshair" id="xh" x1="0" x2="0" y1="${mt}" y2="${mt + ph}" visibility="hidden"/>`);
  parts.push(`<rect class="hit" x="${ml}" y="${mt}" width="${pw}" height="${ph}" fill="transparent"/>`);

  const svg = document.createElementNS(NS, "svg");
  svg.setAttribute("viewBox", `0 0 ${W} ${H}`);
  svg.setAttribute("width", String(W));
  svg.setAttribute("height", String(H));
  svg.setAttribute("role", "img");
  svg.setAttribute("tabindex", "0");
  svg.setAttribute("aria-label", `${spec.summary} Use the left and right arrow keys to read values.`);
  svg.innerHTML = parts.join("");
  let live = el.querySelector<HTMLElement>(".sr-live");
  el.replaceChildren(svg);
  if (!live) {
    live = document.createElement("p");
    live.className = "sr-live";
    live.setAttribute("aria-live", "polite");
    live.style.cssText = "position:absolute;width:1px;height:1px;overflow:hidden;clip:rect(0 0 0 0);white-space:nowrap";
  }
  el.appendChild(live);

  const xh = svg.querySelector<SVGLineElement>("#xh")!;
  const show = (i: number, fromKey: boolean, clientX?: number, clientY?: number) => {
    if (!spec.stops.length) return;
    m.index = Math.max(0, Math.min(spec.stops.length - 1, i));
    const xv = spec.stops[m.index]!;
    const px = sx(xv);
    xh.setAttribute("x1", String(px));
    xh.setAttribute("x2", String(px));
    xh.setAttribute("visibility", "visible");
    const info = spec.describe(xv);
    tooltip.innerHTML = `<b>${esc(info.title)}</b>` + info.rows.map(([k, v]) => `<div class="row"><span>${esc(k)}</span><span>${esc(v)}</span></div>`).join("");
    tooltip.hidden = false;
    const box = svg.getBoundingClientRect();
    const scale = box.width / W;
    const ax = clientX ?? box.left + px * scale;
    const ay = clientY ?? box.top + mt * scale + 10;
    const tw = tooltip.offsetWidth, th = tooltip.offsetHeight;
    let left = ax + 14;
    if (left + tw > window.innerWidth - 8) left = ax - tw - 14;
    let top = ay + 12;
    if (top + th > window.innerHeight - 8) top = Math.max(8, ay - th - 12);
    tooltip.style.left = `${Math.max(8, left)}px`;
    tooltip.style.top = `${top}px`;
    if (fromKey) live!.textContent = `${info.title}: ${info.rows.map(([k, v]) => `${k} ${v}`).join("; ")}`;
  };
  const hide = () => {
    xh.setAttribute("visibility", "hidden");
    tooltip.hidden = true;
  };
  const nearest = (clientX: number) => {
    const box = svg.getBoundingClientRect();
    const vx = x.min + (((clientX - box.left) * (W / box.width) - ml) / pw) * (x.max - x.min);
    let best = 0;
    spec.stops.forEach((s, i) => { if (Math.abs(s - vx) < Math.abs(spec.stops[best]! - vx)) best = i; });
    return best;
  };
  svg.addEventListener("pointermove", (e) => show(nearest(e.clientX), false, e.clientX, e.clientY));
  svg.addEventListener("pointerleave", hide);
  svg.addEventListener("blur", hide);
  svg.addEventListener("focus", () => show(m.index < 0 ? Math.floor(spec.stops.length / 2) : m.index, true));
  svg.addEventListener("keydown", (e) => {
    const step = e.shiftKey ? 5 : 1;
    let i = m.index < 0 ? 0 : m.index;
    if (e.key === "ArrowRight") i += step;
    else if (e.key === "ArrowLeft") i -= step;
    else if (e.key === "Home") i = 0;
    else if (e.key === "End") i = spec.stops.length - 1;
    else if (e.key === "Escape") { hide(); return; }
    else return;
    e.preventDefault();
    show(i, true);
  });
}

function decades(min: number, max: number): number[] {
  const out: number[] = [];
  for (let e = Math.ceil(Math.log10(min) - 1e-9); 10 ** e <= max * (1 + 1e-9); e++) out.push(10 ** e);
  return out;
}
