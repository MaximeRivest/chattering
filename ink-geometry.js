'use strict';
// Runs in the calling tool process, never on the hub's request loop. Compile
// geometry to ordinary, lasso-able pen marks, not an opaque embedded picture.
const svgpath = require('./runtime/node_modules/svgpath');
const F = require('./ink-format');
const { randomInt } = require('node:crypto');
const finite = (x) => Number.isFinite(x) && Math.abs(x) <= 1e7;
const check = (ok, message) => {
  if (!ok) throw new Error(message);
};
function tuple(a, n) {
  check(Array.isArray(a) && a.length === n && a.every(finite), `Expected ${n} finite numbers`);
  return a;
}
const lerp = (a, b, t) => a + (b - a) * t;
const mid = (a, b) => a.map((x, i) => lerp(x, b[i], 0.5));
const dist = (a, b) => Math.hypot(a[0] - b[0], a[1] - b[1]);
function color(c) {
  if (c === 'ink') return '';
  check(typeof c === 'string' && /^#[\da-f]{6}$/i.test(c), 'Use ink, none or #rrggbb');
  return c;
}
function ramp(colors, t) {
  if (!Array.isArray(colors)) return color(colors);
  check(colors.length === 2 && colors.every((c) => color(c)), 'Gradient needs two hex colours');
  const channel = (i, j) => parseInt(colors[i].slice(j, j + 2), 16);
  return (
    '#' +
    [1, 3, 5]
      .map((j) =>
        Math.round(lerp(channel(0, j), channel(1, j), t))
          .toString(16)
          .padStart(2, '0')
      )
      .join('')
  );
}
function shapePath(o) {
  const fields = ['d', 'circle', 'ellipse', 'rect', 'points'].filter((k) => Object.hasOwn(o, k));
  check(fields.length === 1, 'Use one geometry: d, circle, ellipse, rect or points');
  if (o.circle || o.ellipse) {
    const [x, y, rx, ry = rx] = o.circle ? tuple(o.circle, 3) : tuple(o.ellipse, 4);
    check(rx > 0 && ry > 0, 'Expected positive radii');
    return `M${x - rx} ${y}a${rx} ${ry} 0 1 0 ${2 * rx} 0a${rx} ${ry} 0 1 0 ${-2 * rx} 0Z`;
  }
  if (o.rect) {
    const [x, y, w, h] = tuple(o.rect, 4);
    check(w > 0 && h > 0, 'Expected positive rectangle size');
    return `M${x} ${y}h${w}v${h}h${-w}Z`;
  }
  check(typeof o.d === 'string' && o.d.length <= 100000, 'Expected SVG path data');
  return o.d;
}
function contours(o, transform) {
  const [dx = 0, dy = 0, scale = 1, angle = 0] = transform || [];
  check([dx, dy, scale, angle].every(finite) && scale > 0, 'Invalid transform');
  const a = (angle * Math.PI) / 180,
    c = scale * Math.cos(a),
    s = scale * Math.sin(a);
  const map = ([x, y, p = 5 / 9]) => [dx + c * x - s * y, dy + s * x + c * y, p];
  if (o.points) {
    check(!o.d && !o.circle && !o.ellipse && !o.rect, 'Use one geometry per shape');
    check(Array.isArray(o.points) && o.points.length && o.points.length <= 32000, 'Use a list of [x,y,pressure?]');
    return [o.points.map((q) => map(tuple(q, q.length === 3 ? 3 : 2)))];
  }
  const path = svgpath(shapePath(o));
  check(!path.err && path.segments.length && path.segments.length <= 8192, path.err || 'Empty or too complex path');
  for (const seg of path.segments) check(seg.slice(1).every(finite), 'Invalid path coordinate');
  path.abs().unshort().unarc();
  const paths = [];
  let p,
    count = 0;
  function push(q) {
    check(++count <= 32000 && q.slice(0, 2).every(finite), 'Path too large or out of range');
    if (!p.length || dist(q, p.at(-1)) > 0.04) p.push(q);
  }
  // Adaptive de Casteljau splitting. Distance to the chord midpoint also
  // catches reversals and closed loops whose endpoints coincide.
  function bezier(points, depth = 0) {
    const start = points[0],
      end = points.at(-1);
    const flat = points.slice(1, -1).every(
      (q, k) =>
        dist(
          q,
          [0, 1].map((j) => lerp(start[j], end[j], (k + 1) / (points.length - 1)))
        ) < 0.32
    );
    if (flat || depth >= 16) return push(end);
    const left = [start],
      right = [end];
    while (points.length > 1) {
      points = points.slice(1).map((q, i) => mid(points[i], q));
      left.push(points[0]);
      right.unshift(points.at(-1));
    }
    bezier(left, depth + 1);
    bezier(right, depth + 1);
  }
  let x = 0,
    y = 0,
    start;
  for (const [cmd, ...v] of path.segments) {
    check(v.every(finite), 'Invalid curve');
    if (cmd === 'M') {
      p = [];
      paths.push(p);
      start = v;
    }
    const q = cmd === 'H' ? [v[0], y] : cmd === 'V' ? [x, v[0]] : cmd === 'Z' ? start : v.slice(-2);
    if (cmd === 'C' || cmd === 'Q') {
      const controls = [map([x, y]), map(v.slice(0, 2))];
      if (cmd === 'C') controls.push(map(v.slice(2, 4)));
      bezier([...controls, map(q)]);
    } else push(map(q));
    [x, y] = q;
  }
  // The pen interpolates a smooth curve between samples. Anchor sharp
  // corners on both sides or the interpolator bows a rectangle outward.
  return paths.map((points) => {
    const result = [points[0]];
    const sharp = (i) => {
      if (i === 0 || i === points.length - 1) return false;
      const a = points[i - 1],
        b = points[i],
        c = points[i + 1];
      return (b[0] - a[0]) * (c[0] - b[0]) + (b[1] - a[1]) * (c[1] - b[1]) < 0.94 * dist(a, b) * dist(b, c);
    };
    for (let i = 1; i < points.length; i++) {
      const a = points[i - 1],
        b = points[i],
        len = dist(a, b);
      const at = (t) => [lerp(a[0], b[0], t), lerp(a[1], b[1], t)];
      if (len > 3 && sharp(i - 1)) result.push(at(1 / len));
      if (len > 3 && sharp(i)) result.push(at(1 - 1 / len));
      result.push(b);
    }
    return result;
  });
}
// Scan a compound path with even/odd holes. Round pen caps stay inside
// the boundary; consecutive rows join only on the same side of a span.
function fill(paths, paint, emit) {
  const edges = [];
  let low = Infinity,
    high = -Infinity;
  for (const p of paths) {
    check(p.length >= 3, 'A fill needs at least three points');
    for (let i = 0; i < p.length; i++) {
      const a = p[i],
        b = p[(i + 1) % p.length];
      if (a[1] !== b[1]) edges.push(a[1] < b[1] ? [a, b] : [b, a]);
      low = Math.min(low, a[1]);
      high = Math.max(high, a[1]);
    }
  }
  const height = high - low;
  check(height > 0.1, 'Flat fill');
  const width = Math.min(height, Math.max(1.2, Math.min(8, height / 52)));
  const rows = Math.max(1, Math.ceil((height - width) / (width * 0.65)) + 1);
  check(rows < 2048 && rows * edges.length < 4e6, 'Fill too complex. Split it or use a smaller scale.');
  let runs = [];
  const finish = (r) => emit(r, width, color(paint), 'marker');
  for (let i = 0; i < rows; i++) {
    const t = rows === 1 ? 0.5 : i / (rows - 1),
      y = low + width / 2 + t * (height - width);
    const cuts = [];
    for (const [a, b] of edges) if (a[1] <= y && y < b[1]) cuts.push(lerp(a[0], b[0], (y - a[1]) / (b[1] - a[1])));
    cuts.sort((a, b) => a - b);
    const next = [];
    for (let j = 0; j + 1 < cuts.length; j += 2) {
      const span = cuts[j + 1] - cuts[j];
      if (span < 0.1) continue;
      const w = Math.min(width, span);
      let l = cuts[j] + w / 2,
        r = cuts[j + 1] - w / 2;
      const k = runs.findIndex(
        (run) => run.length < 4000 && Math.min(Math.abs(run.at(-1)[0] - l), Math.abs(run.at(-1)[0] - r)) < width * 0.7
      );
      const run = k < 0 || w < width ? [] : runs.splice(k, 1)[0];
      if (run.length && Math.abs(run.at(-1)[0] - r) < Math.abs(run.at(-1)[0] - l)) [l, r] = [r, l];
      const count = Math.max(1, Math.ceil(Math.abs(r - l) / Math.max(5, width * 2)));
      check(count < 32000, 'Fill too wide');
      for (let z = 0; z <= count; z++) run.push([lerp(l, r, z / count), y]);
      if (Array.isArray(paint) || w < width) emit(run, w, ramp(paint, t), 'marker');
      else next.push(run);
    }
    runs.forEach(finish);
    runs = next;
  }
  runs.forEach(finish);
}
function compile(shapes, transform) {
  check(Array.isArray(shapes) && shapes.length <= 256, 'Expected up to 256 shapes');
  const lines = [];
  let count = 0;
  const stamp = Date.now() + randomInt(1, 1000);
  function emit(p, w, color, pen, brush) {
    check(brush == null || F.validBrush(brush), 'Invalid brush settings');
    check(
      (count += p.length) <= 100000 && lines.length < 2048 && p.length <= 32000,
      'Drawing too complex. Split it into parts.'
    );
    check(Object.hasOwn(F.PENS, pen) && w > 0 && w <= 200 && finite(w), 'Invalid pen or width');
    const pts = p.flatMap(([x, y, pressure = 5 / 9]) => {
      check(finite(x) && finite(y) && finite(pressure) && pressure >= 0 && pressure <= 1, 'Invalid point or pressure');
      return [Math.round(x * 10) / 10, Math.round(y * 10) / 10, Math.round(pressure * 9) / 9];
    });
    lines.push({ pts, w: Math.max(0.1, Math.round(w * 10) / 10), color, pen, t0: stamp + lines.length, dur: 0, ...(brush ? {brush} : {}) });
  }
  for (const shape of shapes) {
    const o = typeof shape === 'string' ? { d: shape } : shape;
    const paths = contours(o, o.transform ?? transform);
    if (o.fill != null && o.fill !== 'none') fill(paths, o.fill, emit);
    if (o.stroke !== 'none')
      for (const p of paths) emit(p, o.width ?? 2.6, color(o.stroke ?? 'ink'), o.pen ?? 'ballpoint', o.brush);
    else check(o.fill && o.fill !== 'none', 'Invisible shape');
  }
  return lines;
}
module.exports = { compile, contours };
