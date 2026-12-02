export const symbols = ["●", "▲", "■", "◆", "+"];
const chartFont = '"MiSans VF", "Microsoft YaHei", system-ui, sans-serif';
export const themes = {
  light: {
    bg: "#ffffff",
    ink: "#1f1419",
    text: "#63545b",
    grid: "#f0e4ea",
    colors: ["#0072b2", "#c44900", "#007f68", "#8055a2", "#946b00"],
  },
  dark: {
    bg: "#1e1419",
    ink: "#fbeff4",
    text: "#cdb8c2",
    grid: "#33252b",
    colors: ["#69bfff", "#ff916b", "#4bd3ad", "#c59af2", "#e9c45f"],
  },
};
export const theme = () =>
  themes[document.documentElement.dataset.theme] || themes.light;
const clock = new Intl.DateTimeFormat("zh-CN", {
  hour: "2-digit",
  minute: "2-digit",
  hourCycle: "h23",
});
export const hhmm = (t) => clock.format(t * 1000);
export const hms = (t) =>
  new Date(t * 1000).toLocaleTimeString("zh-CN", { hour12: false });
export const lineDash = (style) =>
  style === 0 ? [] : [3 + 2 * (style % 7), 3, ...(style > 7 ? [2, 3] : [])];

function lowerBound(points, t) {
  let lo = 0,
    hi = points.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (points[mid][0] < t) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

export class Trace {
  points = [];
  add(batch) {
    if (!batch.length) return;
    if (!this.points.length || this.points.at(-1)[0] < batch[0][0]) {
      this.points.push(...batch);
      return;
    }
    // Historical pages and replayed archives can arrive after live samples.
    const start = lowerBound(this.points, batch[0][0]);
    const stop = lowerBound(this.points, batch.at(-1)[0] + 1);
    const merged = new Map(
      this.points.slice(start, stop).map((p) => [p[0], p]),
    );
    for (const p of batch) merged.set(p[0], p);
    this.points.splice(
      start,
      stop - start,
      ...[...merged.values()].sort((a, b) => a[0] - b[0]),
    );
  }
  between(start, end) {
    return this.points.slice(
      lowerBound(this.points, start),
      lowerBound(this.points, end + 1),
    );
  }
  at(t, start = -Infinity) {
    const p = this.points[lowerBound(this.points, t + 1) - 1];
    return p && p[0] >= start && t - p[0] <= 2 ? p : null;
  }
}

function marker(ctx, color, x, y, size) {
  ctx.beginPath();
  if (color === 0) ctx.arc(x, y, size, 0, Math.PI * 2);
  if (color === 1) {
    ctx.moveTo(x, y - size);
    ctx.lineTo(x + size, y + size);
    ctx.lineTo(x - size, y + size);
    ctx.closePath();
  }
  if (color === 2) ctx.rect(x - size, y - size, size * 2, size * 2);
  if (color === 3) {
    ctx.moveTo(x, y - size);
    ctx.lineTo(x + size, y);
    ctx.lineTo(x, y + size);
    ctx.lineTo(x - size, y);
    ctx.closePath();
  }
  if (color === 4) {
    ctx.moveTo(x - size, y);
    ctx.lineTo(x + size, y);
    ctx.moveTo(x, y - size);
    ctx.lineTo(x, y + size);
    ctx.stroke();
  } else ctx.fill();
}

export function draw(canvas, members, traces, start, end, options = {}) {
  const {
    small = false,
    focus,
    selected,
    palette = theme(),
    scale = devicePixelRatio || 1,
  } = options;
  const w = options.width || canvas.clientWidth,
    h = options.height || canvas.clientHeight;
  if (!w || !h) return;
  const ctx = canvas.getContext("2d");
  const pw = Math.round(w * scale),
    ph = Math.round(h * scale);
  if (canvas.width !== pw || canvas.height !== ph) {
    canvas.width = pw;
    canvas.height = ph;
  }
  ctx.setTransform(scale, 0, 0, scale, 0, 0);
  ctx.fillStyle = palette.bg;
  ctx.fillRect(0, 0, w, h);
  const left = small ? 3 : 42,
    right = w - (small ? 3 : 12);
  const top = small ? 8 : 26,
    bottom = h - (small ? 18 : 28);
  const groups = members.map((m) => ({
    m,
    pts: traces.get(m.id)?.between(start, end) || [],
  }));
  let low = Infinity,
    high = -Infinity;
  for (const { pts } of groups)
    for (const p of pts) {
      low = Math.min(low, p[1]);
      high = Math.max(high, p[1]);
    }
  if (!Number.isFinite(low)) {
    low = 60;
    high = 100;
  }
  const step = Math.max(5, Math.ceil((high - low + 10) / 25) * 5);
  low = Math.max(0, Math.floor((low - 4) / step) * step);
  high = Math.ceil((high + 4) / step) * step;
  const x = (t) =>
    left + ((right - left) * (t - start)) / Math.max(1, end - start);
  const y = (bpm) => bottom - ((bottom - top) * (bpm - low)) / (high - low);
  ctx.font = (small ? "10px " : "12px ") + chartFont;
  ctx.fillStyle = palette.text;
  ctx.strokeStyle = palette.grid;
  ctx.lineWidth = 1;
  if (!small) {
    ctx.textAlign = "left";
    ctx.fillText("BPM", 1, 13);
  }
  for (let v = low; v <= high; v += step) {
    const py = y(v);
    ctx.beginPath();
    ctx.moveTo(left, py);
    ctx.lineTo(right, py);
    ctx.stroke();
    if (!small) {
      ctx.textAlign = "right";
      ctx.fillText(v, left - 8, py + 4);
    }
  }
  // Keep minute gridlines when legible; long sessions retain a readable time axis.
  const minutes = Math.max(1, (end - start) / 60);
  const tick =
    60 * Math.max(1, Math.ceil(minutes / Math.max(1, (right - left) / 5)));
  const labels = Math.max(
    1,
    Math.ceil((minutes * 60) / tick / Math.max(1, (right - left) / 60)),
  );
  for (let t = Math.ceil(start / tick) * tick; t <= end; t += tick) {
    const px = x(t);
    ctx.beginPath();
    ctx.moveTo(px, top);
    ctx.lineTo(px, bottom);
    ctx.stroke();
    if (Math.round(t / tick) % labels === 0) {
      ctx.textAlign = "center";
      ctx.fillText(hhmm(t), Math.max(19, Math.min(w - 20, px)), h - 4);
    }
  }
  if (selected != null && selected >= start && selected <= end) {
    ctx.strokeStyle = palette.text;
    ctx.setLineDash([3, 4]);
    ctx.beginPath();
    ctx.moveTo(x(selected), top);
    ctx.lineTo(x(selected), bottom);
    ctx.stroke();
    ctx.setLineDash([]);
  }
  groups.sort((a, b) => Number(a.m.id === focus) - Number(b.m.id === focus));
  for (const { m, pts } of groups) {
    if (!pts.length) continue;
    ctx.strokeStyle = ctx.fillStyle = palette.colors[m.color];
    ctx.globalAlpha = focus && m.id !== focus ? 0.28 : 1;
    ctx.lineWidth = m.id === focus ? 3 : small ? 1.65 : 2.1;
    ctx.lineJoin = "round";
    ctx.setLineDash(lineDash(m.style));
    ctx.beginPath();
    let prev;
    const marks = [];
    for (const p of pts) {
      if (!prev || p[2] || p[0] - prev[0] > 8) {
        ctx.moveTo(x(p[0]), y(p[1]));
        marks.push(p);
      } else ctx.lineTo(x(p[0]), y(p[1]));
      prev = p;
    }
    ctx.stroke();
    ctx.setLineDash([]);
    marks.push(pts.at(-1));
    if (selected != null) {
      const hit = traces.get(m.id)?.at(selected, start);
      if (hit) marks.push(hit);
    }
    for (const p of marks)
      marker(ctx, m.color, x(p[0]), y(p[1]), small ? 2 : 3);
    ctx.globalAlpha = 1;
  }
  return { left, right, start, end };
}

export async function exportChart({
  members,
  traces,
  start,
  end,
  code,
  title = "",
  palette,
  pending,
}) {
  const heading = title.trim() || "Heartmate · 全员心率";
  const when = (t) =>
    new Date(t * 1000).toLocaleString("zh-CN", { hour12: false });
  const period = "房间 " + code + "    " + when(start) + " — " + when(end);
  const pendingLabel = pending ? "含尚未归档的时段" : "";
  const headingFont = "bold 34px " + chartFont;
  const labelFont = "18px " + chartFont;
  // A custom title or nickname may need a font subset the page hasn't used yet.
  await Promise.allSettled([
    document.fonts.load(headingFont, heading),
    document.fonts.load(
      labelFont,
      period +
        pendingLabel +
        members.map((m) => m.name).join("") +
        "BPM0123456789:",
    ),
  ]);
  const w = 1440,
    columns = 4,
    legendRows = Math.ceil(members.length / columns);
  const plotHeight = 540,
    plotTop = 164 + legendRows * 34,
    h = plotTop + plotHeight + 46;
  const canvas = document.createElement("canvas");
  canvas.width = w;
  canvas.height = h;
  const c = canvas.getContext("2d");
  c.fillStyle = palette.bg;
  c.fillRect(0, 0, w, h);
  c.fillStyle = palette.ink;
  c.font = headingFont;
  c.fillText(heading, 42, 62, w - 84);
  c.font = labelFont;
  c.fillStyle = palette.text;
  c.fillText(period, 44, 103);
  if (pendingLabel) c.fillText(pendingLabel, 44, 131);
  members.forEach((m, i) => {
    const x = 44 + (i % columns) * 345,
      y = 158 + Math.floor(i / columns) * 34;
    c.strokeStyle = c.fillStyle = palette.colors[m.color];
    c.lineWidth = 3;
    c.setLineDash(lineDash(m.style));
    c.beginPath();
    c.moveTo(x, y - 5);
    c.lineTo(x + 32, y - 5);
    c.stroke();
    c.setLineDash([]);
    marker(c, m.color, x + 16, y - 5, 4);
    c.fillStyle = palette.ink;
    c.fillText(m.name, x + 42, y, 280);
  });
  const plot = document.createElement("canvas");
  draw(plot, members, traces, start, end, {
    palette,
    width: w - 88,
    height: plotHeight,
    scale: 1,
  });
  c.drawImage(plot, 44, plotTop);
  const blob = await new Promise((resolve) =>
    canvas.toBlob(resolve, "image/png"),
  );
  if (!blob) throw new Error("图片生成失败");
  const url = URL.createObjectURL(blob),
    link = document.createElement("a");
  link.href = url;
  link.download =
    "Heartmate-" +
    code +
    "-" +
    new Date(end * 1000).toISOString().slice(0, 10) +
    ".png";
  link.click();
  setTimeout(() => URL.revokeObjectURL(url), 30_000);
}
