// One point-in-time series, plotted in elapsed UTC time. Rolling summaries are not a time series.
const DAY = 86_400_000;
const SVG_NS = "http://www.w3.org/2000/svg";
const styled = new WeakSet();
const charts = new WeakMap();

export const chartStyles = [
  ".mh-chart{position:relative;width:100%;min-width:0;color:#141414;font:12px/1.4 ui-monospace,SFMono-Regular,Consolas,monospace}",
  ".mh-chart__surface{display:block;width:100%;touch-action:pan-y;outline-offset:2px}",
  ".mh-chart__surface:focus-visible{outline:2px solid #575757;border-radius:3px}",
  ".mh-chart__surface text{font:inherit;fill:#555;pointer-events:none}",
  ".mh-chart__tip{position:absolute;z-index:2;pointer-events:none;white-space:nowrap;background:#181818;color:white;border-radius:4px;padding:7px 10px;line-height:1.35;box-shadow:0 2px 6px #0002}",
  ".mh-chart__tip strong{display:block;font-size:13px;font-variant-numeric:tabular-nums}",
  ".mh-chart__tip span{font-size:11px;color:#dedede}",
  ".mh-chart__note,.mh-chart__empty{margin:5px 0 0;color:#5b5b5b;font:12px/1.4 system-ui,sans-serif}",
  ".mh-chart__empty{display:grid;place-items:center;text-align:center;min-height:115px;padding:1rem;border-block:1px dashed #dedede}"
].join("\n");

function installStyles(doc) {
  if (styled.has(doc)) return;
  const style = doc.createElement("style");
  style.textContent = chartStyles;
  doc.head.append(style);
  styled.add(doc);
}

function readFrames(points) {
  const times = new Map();
  for (const point of points ?? []) {
    const date = point?.date;
    if (typeof date !== "string" || !/^\d{4}-\d{2}-\d{2}(?:T.+(?:Z|[+-]\d{2}:?\d{2}))?$/i.test(date)) continue;
    const day = Date.parse(date.slice(0, 10));
    const time = Date.parse(date);
    if (!Number.isFinite(time) || !Number.isFinite(day) || new Date(day).toISOString().slice(0, 10) !== date.slice(0, 10)) continue;
    times.set(time, {time, date, value: Number.isFinite(point.value) ? point.value : null});
  }
  return [...times.values()].sort((a, b) => a.time - b.time);
}

function segmentsOf(frames) {
  const intervals = frames.slice(1).map((row, i) => row.time - frames[i].time).sort((a, b) => a - b);
  const usual = intervals[Math.floor((intervals.length - 1) * 0.4)];
  const gap = intervals.length > 1 ? usual * 2.5 : DAY * 3;
  const segments = [];
  let previous;
  for (const frame of frames) {
    if (frame.value === null) { previous = undefined; continue; }
    if (!previous || frame.time - previous.time > gap) segments.push([]);
    segments.at(-1).push(frame);
    previous = frame;
  }
  return segments;
}

function valueTicks(rows) {
  let low = rows[0].value, high = low;
  for (const point of rows) {
    low = Math.min(low, point.value);
    high = Math.max(high, point.value);
  }
  const span = high - low || Math.max(Math.abs(high) * 0.025, 0.01);
  const rough = span / 3.4;
  const magnitude = 10 ** Math.floor(Math.log10(rough));
  const step = ([1, 2, 2.5, 5, 10].find(n => n * magnitude >= rough) || 10) * magnitude;
  const bottom = Math.floor((low - span * 0.045) / step);
  const top = Math.ceil((high + span * 0.045) / step);
  return Array.from({length: top - bottom + 1}, (_, i) => (bottom + i) * step);
}

function nearestIndex(rows, time) {
  let left = 0, right = rows.length - 1;
  while (left < right) {
    const mid = Math.floor((left + right) / 2);
    if (rows[mid].time < time) left = mid + 1;
    else right = mid;
  }
  return left > 0 && time - rows[left - 1].time <= rows[left].time - time ? left - 1 : left;
}

const utc = options => new Intl.DateTimeFormat("en-GB", {timeZone: "UTC", ...options});
const longDay = utc({day: "2-digit", month: "short", year: "numeric"});
const dateTime = utc({day: "2-digit", month: "short", year: "numeric", hour: "2-digit", minute: "2-digit", second: "2-digit", hourCycle: "h23"});
const dayTick = utc({day: "numeric", month: "short"});
const monthTick = utc({month: "short", year: "2-digit"});
const timeTick = utc({hour: "2-digit", minute: "2-digit", hourCycle: "h23"});

function fullDate(point) {
  return point.date.length === 10 ? longDay.format(point.time) : dateTime.format(point.time) + " UTC";
}

function addSvg(parent, tag, attrs, content) {
  const element = parent.ownerDocument.createElementNS(SVG_NS, tag);
  for (const [key, value] of Object.entries(attrs)) element.setAttribute(key, String(value));
  if (content !== undefined) element.textContent = content;
  parent.append(element);
  return element;
}

/** Render a dated series. Call the returned cleanup when a view is removed. */
export function mountChart(container, {
  points = [], formatValue, unit = "", label = "Observed values",
  emptyText = "No dated observations for this range.", height = 190
} = {}) {
  charts.get(container)?.();
  const doc = container.ownerDocument;
  const win = doc.defaultView;
  installStyles(doc);
  const root = doc.createElement("div");
  root.className = "mh-chart";
  container.replaceChildren(root);
  const frames = readFrames(points);
  const rows = frames.filter(point => point.value !== null);
  if (!rows.length) {
    const message = doc.createElement("p");
    message.className = "mh-chart__empty";
    message.textContent = emptyText;
    root.append(message);
    return () => root.remove();
  }

  const segments = segmentsOf(frames);
  const number = new Intl.NumberFormat("en-GB", {maximumFractionDigits: 4});
  const format = typeof formatValue === "function" ? v => String(formatValue(v)) : v => number.format(v) + (unit ? " " + unit : "");
  const svg = addSvg(root, "svg", {
    class: "mh-chart__surface", role: "slider", tabindex: 0,
    "aria-label": label + (unit ? ", " + unit : "") + ". Use arrow keys to inspect observations.",
    "aria-valuemin": 1, "aria-valuemax": rows.length
  });
  const tooltip = doc.createElement("div");
  tooltip.className = "mh-chart__tip";
  tooltip.setAttribute("aria-hidden", "true");
  const valueText = doc.createElement("strong"), dateText = doc.createElement("span");
  tooltip.append(valueText, dateText);
  root.append(tooltip);
  if (segments.length > 1 || rows.length === 1) {
    const note = doc.createElement("p");
    note.className = "mh-chart__note";
    note.textContent = rows.length === 1 ? "One dated observation in this range." : "Breaks mark gaps between observations.";
    root.append(note);
  }

  const first = frames[0].time, last = frames.at(-1).time;
  const sameDay = new Date(first).toISOString().slice(0, 10) === new Date(last).toISOString().slice(0, 10);
  const dateTicks = last - first > DAY * 350 ? monthTick : sameDay && rows.length > 1 ? timeTick : dayTick;
  const ticks = valueTicks(rows);
  const tickFormat = new Set(ticks.map(format)).size === ticks.length ? format : n => n.toLocaleString("en-GB", {maximumSignificantDigits: 8});
  const chartHeight = Number.isFinite(height) ? Math.max(120, Math.min(600, height)) : 190;
  const top = 10, bottom = chartHeight - 25;
  let width = 0, left, right, x, y, crosshair, dot;
  let selected = rows.length - 1, visible = false;

  function select(index, show = true) {
    selected = Math.max(0, Math.min(rows.length - 1, index));
    visible = show;
    const point = rows[selected];
    const px = x(point.time), py = y(point.value);
    svg.setAttribute("aria-valuenow", String(selected + 1));
    svg.setAttribute("aria-valuetext", fullDate(point) + ", " + format(point.value));
    for (const name of ["x1", "x2"]) crosshair.setAttribute(name, px);
    dot.setAttribute("cx", px);
    dot.setAttribute("cy", py);
    for (const marker of [crosshair, dot]) marker.setAttribute("visibility", show ? "visible" : "hidden");
    tooltip.hidden = !show;
    if (!show) return;
    valueText.textContent = format(point.value);
    dateText.textContent = fullDate(point);
    const tooltipWidth = tooltip.offsetWidth;
    const offset = px + 12 + tooltipWidth <= width - 2 ? px + 12 : px - tooltipWidth - 12;
    tooltip.style.left = Math.round(Math.max(2, Math.min(width - tooltipWidth - 2, offset))) + "px";
    tooltip.style.top = Math.round(Math.max(0, Math.min(bottom - tooltip.offsetHeight, py - tooltip.offsetHeight / 2))) + "px";
  }

  function draw() {
    const measured = Math.max(120, Math.floor(root.getBoundingClientRect().width));
    if (width === measured && crosshair) return;
    width = measured;
    const longestTick = Math.max(...ticks.map(n => tickFormat(n).length));
    left = Math.max(40, Math.min(width * 0.32, longestTick * 7.4 + 12));
    right = width - 10;
    x = t => last === first ? (left + right) / 2 : left + (t - first) / (last - first) * (right - left);
    y = v => bottom - (v - ticks[0]) / (ticks.at(-1) - ticks[0]) * (bottom - top);
    svg.setAttribute("viewBox", "0 0 " + width + " " + chartHeight);
    svg.setAttribute("height", chartHeight);
    svg.replaceChildren();
    addSvg(svg, "title", {}, label);
    const grid = addSvg(svg, "g", {"aria-hidden": "true"});
    for (const tick of ticks) {
      const py = y(tick);
      addSvg(grid, "line", {x1: left, x2: right, y1: py, y2: py, stroke: "#dcdcdc", "stroke-dasharray": "2 4"});
      addSvg(grid, "text", {x: left - 9, y: py, dy: 4, "text-anchor": "end"}, tickFormat(tick));
    }
    const tickCount = last === first ? 1 : Math.max(2, Math.min(6, Math.floor((right - left) / 90)));
    const used = new Set();
    for (let i = 0; i < tickCount; i++) {
      const t = tickCount === 1 ? first : first + (last - first) * i / (tickCount - 1);
      const text = dateTicks.format(t);
      if (used.has(text)) continue;
      used.add(text);
      const anchor = tickCount === 1 ? "middle" : i === 0 ? "start" : i === tickCount - 1 ? "end" : "middle";
      addSvg(grid, "text", {x: x(t), y: chartHeight - 4, "text-anchor": anchor}, text);
    }
    for (const segment of segments) {
      const coords = segment.map(p => [x(p.time).toFixed(2), y(p.value).toFixed(2)]);
      const line = coords.map(([px, py], i) => (i ? "L" : "M") + px + " " + py).join(" ");
      if (coords.length > 1) {
        const fill = line + " L" + coords.at(-1)[0] + " " + bottom + " L" + coords[0][0] + " " + bottom + " Z";
        addSvg(svg, "path", {d: fill, fill: "#cacaca", "fill-opacity": ".16"});
        addSvg(svg, "path", {d: line, fill: "none", stroke: "#1b1b1b", "stroke-width": 2.1, "stroke-linejoin": "round", "stroke-linecap": "round"});
      }
      if (rows.length <= 14 || coords.length === 1) {
        for (const [px, py] of coords) addSvg(svg, "circle", {cx: px, cy: py, r: 2.4, fill: "#252525"});
      }
    }
    const end = rows.at(-1);
    addSvg(svg, "circle", {cx: x(end.time), cy: y(end.value), r: 3.4, fill: "#151515", stroke: "white", "stroke-width": 1.5});
    crosshair = addSvg(svg, "line", {y1: top, y2: bottom, stroke: "#777", "stroke-dasharray": "3 3"});
    dot = addSvg(svg, "circle", {r: 4, fill: "#161616", stroke: "white", "stroke-width": 1.5});
    select(selected, visible);
  }

  function pointAt(event) {
    const box = svg.getBoundingClientRect();
    const px = (event.clientX - box.left) * width / (box.width || 1);
    const time = first + Math.max(0, Math.min(1, (px - left) / (right - left))) * (last - first);
    select(nearestIndex(rows, time));
  }
  svg.addEventListener("pointermove", pointAt);
  svg.addEventListener("pointerdown", pointAt);
  svg.addEventListener("pointerleave", () => { if (doc.activeElement !== svg) select(selected, false); });
  svg.addEventListener("focus", () => select(selected));
  svg.addEventListener("blur", () => select(selected, false));
  svg.addEventListener("keydown", event => {
    const keys = {ArrowLeft: selected - 1, ArrowRight: selected + 1, Home: 0, End: rows.length - 1};
    if (event.key === "Escape") { event.preventDefault(); select(selected, false); }
    else if (Object.hasOwn(keys, event.key)) { event.preventDefault(); select(keys[event.key]); }
  });
  draw();
  const observer = win?.ResizeObserver ? new win.ResizeObserver(draw) : null;
  if (observer) observer.observe(root);
  else win?.addEventListener("resize", draw);
  function dispose() {
    observer?.disconnect();
    if (!observer) win?.removeEventListener("resize", draw);
    root.remove();
    if (charts.get(container) === dispose) charts.delete(container);
  }
  charts.set(container, dispose);
  return dispose;
}
