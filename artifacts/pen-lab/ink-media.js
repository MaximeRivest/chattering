'use strict';
// The same mark, on paper, in a thumbnail, and in a portable vector copy.
// No DOM, clocks, device pixels, saved bitmaps, or calls to Math.random.
(function (root, make) {
  if (typeof module === 'object' && module.exports) module.exports = make(require('./ink-format.js'));
  else root.InkMedia = make(root.InkFormat);
})(typeof self !== 'undefined' ? self : this, function (F) {
  const clamp = (x) => Math.min(1, Math.max(0, x));
  const round = (x) => Math.round(100 * x) / 100;
  const xy = (x, y) => `${round(x)} ${round(y)}`;
  const TAU = Math.PI * 2;
  const mix = (a, b, t) => a + (b - a) * t;
  const powder = new Set(['charcoal', 'pastel', 'crayon']);
  const rolling = new Set(['ballpoint', 'gel', 'fountain', 'comic']);
  const flat = new Set(['flat', 'calligraphy', 'highlighter', 'marker', 'translucent']);

  // Stationary paper tooth. A second pass encounters exactly the same high
  // fibres. A wider/softer medium also deposits pigment in the valleys.
  function hash(x, y, salt = 0) {
    let h = Math.imul(x, 0x1f123bb5) ^ Math.imul(y, 0x5f356495) ^ salt;
    h = Math.imul(h ^ (h >>> 16), 0x7feb352d);
    h = Math.imul(h ^ (h >>> 15), 0x846ca68b);
    return ((h ^ (h >>> 16)) >>> 0) / 4294967296;
  }
  function paper(x, y) {
    return (
      0.67 * hash(Math.floor(x * 1.7), Math.floor(y * 1.7)) +
      0.33 * hash(Math.floor(x * 0.34), Math.floor(y * 0.46), 47)
    );
  }
  function controls(id) {
    const pen = F.PENS[id],
      lead = F.isLead(pen);
    const result = { opacity: 1, smoothing: 0.5 };
    if (!['technical', 'highlighter'].includes(id)) result.pressure = 1;
    if (lead || powder.has(id) || rolling.has(id) || pen.bristles || id === 'wash') result.flow = 1;
    if (lead || pen.tilt || pen.chisel) result.tilt = 1;
    if (pen.chisel) result.angle = 0;
    if (pen.fill === 'grain' || pen.bristles) result.grain = F.appearance({ pen: id }).grain || 0.2;
    if (pen.bristles || id === 'wash') result.load = id === 'dry' ? 0.55 : 1;
    if (lead || pen.bristles || ['comic', 'fountain', 'ballpoint'].includes(id)) result.flex = 1;
    if (pen.taper && pen.tip < 0.8) result.taper = 1;
    return result;
  }
  // A slow tip leaves a pool. An emptied brush separates into individual
  // hairs. The live pen uses the same coarse pigment estimate as the page.
  function deposit(id, pressure, speed, brush, distance = 0, side = 0) {
    const slow = 1 / (1 + speed * 2.6),
      flow = brush?.flow ?? 1;
    const load = brush?.load ?? (id === 'dry' ? 0.55 : 1);
    let alpha = 1;
    if (id === 'ballpoint') alpha = 0.34 + 0.56 * pressure + 0.26 * slow;
    else if (id === 'fountain') alpha = 0.46 + 0.38 * pressure + 0.34 * slow;
    else if (id === 'gel') alpha = 0.83 + 0.14 * pressure + 0.06 * slow;
    else if (id === 'comic') alpha = 0.72 + 0.38 * pressure;
    else if (id === 'wash') alpha = (0.4 + 0.55 * pressure + 0.35 * slow) * load;
    else if (F.PENS[id]?.bristles) {
      const left = load / (1 + distance / (240 + 1300 * load));
      alpha = (0.44 + 0.65 * pressure + 0.12 * slow) * (0.12 + 0.88 * left);
    } else if (powder.has(id)) alpha = (0.2 + 0.84 * pressure) * (1 - 0.18 * side);
    else if (F.isLead(F.PENS[id] || F.PENS.ballpoint)) alpha = (0.07 + 0.93 * pressure) * (1 - 0.29 * side);
    return clamp(alpha * flow);
  }
  function wet(pen, q, brush, tilt = 0, speed = 0.4, distance = 0) {
    const force = pen.absolute ? F.leadPressure(q, brush) : Math.pow(q, 1 / (brush?.pressure ?? 1));
    const t = clamp((tilt - 8) / 65),
      side = clamp(t * t * (3 - 2 * t) * (brush?.tilt ?? 1));
    return deposit(pen.id, force, speed, brush, distance, side);
  }
  // The geometric samples are tied to distance, not the native sampling
  // rate. A low-detail pass spends less geometry on subpixel differences.
  function hand(stroke, detail = 1, minR = 0.3) {
    const contacts = [],
      discs = F.discs(stroke, { contact: contacts, minR, pointBudget: detail ? 16000 : 6000 });
    const points = [];
    let last,
      velocity = 0;
    const id = F.penOf(stroke).id;
    for (let i = 0; i < contacts.length; i++) {
      const p = contacts[i],
        x = discs[i * 3],
        y = discs[i * 3 + 1];
      const ds = last ? p.distance - last.distance : 0;
      if (
        last &&
        i + 1 < contacts.length &&
        ds < (detail ? 0.9 : 3.8) &&
        Math.abs(p.pressure - last.pressure) < 0.06 &&
        Math.cos(p.angle - last.angle) > 0.94
      )
        continue;
      const speed = last ? mix(velocity, p.speed, 1 - Math.exp(-ds / 5)) : p.speed;
      const turn = last ? Math.sin(p.angle - last.angle) : 0;
      const acceleration = last ? (speed - velocity) / Math.max(1, p.time - last.time) : 0;
      velocity = speed;
      const r = discs[i * 3 + 2];
      const density = deposit(id, p.pressure, speed, stroke.brush, p.distance, p.side ?? clamp(p.tilt / 70));
      const point = {
        ...p,
        x,
        y,
        r,
        speed,
        acceleration,
        density,
        turn,
        ds,
        nx: -Math.sin(p.angle),
        ny: Math.cos(p.angle),
        tooth: paper(x, y),
      };
      points.push(point);
      last = point;
    }
    return points;
  }
  function dot(p, r) {
    r = round(Math.max(0.04, r));
    return `M${xy(p.x - r, p.y)}a${r} ${r} 0 1 0 ${round(2 * r)} 0a${r} ${r} 0 1 0 ${round(-2 * r)} 0Z`;
  }
  function offset(p, side) {
    return xy(p.x + p.nx * side, p.y + p.ny * side);
  }
  // Single swept contours, no repeated translucent stamps at a slow point.
  // Never bridge a reversal, lifted bristle or missing span of pigment.
  function ribbon(points, radius, center = () => 0, cap = true) {
    let from,
      to,
      left = [],
      right = [],
      d = '';
    const close = () => {
      if (!left.length) return;
      if (left.length === 1) d += dot(from, from.radius);
      else {
        const arc = (p) => (cap ? `A${round(p.radius)} ${round(p.radius)} 0 0 0 ` : 'L');
        d += `M${left.join('L')}${arc(to)}${right.reverse().join('L')}${arc(from)}${left[0]}Z`;
      }
      left = [];
      right = [];
    };
    for (const p of points) {
      const r = radius(p);
      if (!(r > 0.025)) {
        close();
        continue;
      }
      if (left.length && p.nx * to.nx + p.ny * to.ny < 0.12) close();
      const c = center(p);
      to = { nx: p.nx, ny: p.ny, radius: r, x: p.x + c * p.nx, y: p.y + c * p.ny };
      if (!left.length) from = to;
      left.push(offset(p, c + r));
      right.push(offset(p, c - r));
    }
    close();
    return d;
  }
  // Visit paper cells intersected by a swath. The cell, not the stroke or
  // its tile, owns the location and size of each fleck. Limit work by
  // increasing the spacing on very long marks, never dropping the tail.
  function pigment(points, grain, id, add) {
    const charcoal = id === 'charcoal',
      wax = id === 'crayon',
      pastel = id === 'pastel';
    const swept = points.reduce((n, p) => n + p.ds * Math.max(1, 2 * p.r), 0);
    const pitch = Math.max(charcoal ? 1.15 : wax ? 1.3 : pastel ? 0.96 : 0.68, Math.sqrt(swept / 5500));
    const seen = new Set(),
      paths = ['', '', ''];
    let carry = 1;
    for (let i = 0; i < points.length; i++) {
      const p = points[i],
        a = points[i - 1] || p;
      carry += p.ds / pitch;
      const count = Math.min(64, Math.floor(carry));
      carry -= Math.floor(carry);
      for (let step = 1; step <= count; step++) {
        const x = mix(a.x, p.x, step / count),
          y = mix(a.y, p.y, step / count);
        const edge = (charcoal ? 1.36 : pastel ? 1.15 : 1.03) * p.r;
        for (let v = -edge; v <= edge; v += Math.max(pitch * 0.82, edge / 96)) {
          const gx = Math.floor((x + p.nx * v) / pitch),
            gy = Math.floor((y + p.ny * v) / pitch);
          const key = gx + ':' + gy;
          if (seen.has(key)) continue;
          const h = hash(gx, gy, 5),
            u = v / Math.max(0.1, edge);
          const fade = 1 - (pastel ? 0.86 : charcoal ? 0.68 : 0.43) * Math.abs(u);
          if (h > fade * (0.14 + p.density)) continue;
          seen.add(key);
          const xx = (gx + hash(gx, gy, 51)) * pitch,
            yy = (gy + hash(gx, gy, 53)) * pitch;
          const size = hash(gx, gy, 22),
            k = Math.floor(3 * size);
          const length = (0.22 + size * size * (wax ? 0.54 : charcoal ? 0.92 : 1.65)) * Math.min(1, p.r);
          paths[k] += `M${xy(xx, yy)}l${xy(p.ny * length, -p.nx * length)}`;
        }
      }
    }
    paths.forEach((d, i) => add(d, grain * (0.41 + i * 0.21), (0.32 + 0.23 * i) * (charcoal ? 1.6 : wax ? 1.9 : 1)));
  }
  function dryMedia(points, id, grain, detail, add) {
    const charcoal = id === 'charcoal',
      pastel = id === 'pastel',
      wax = id === 'crayon';
    const broad = charcoal || pastel || wax;
    const levels = detail ? [0, 0.12, 0.26, 0.43, 0.62, 0.8] : [0, 0.3, 0.63];
    const alphas = detail ? [0.14, 0.19, 0.25, 0.33, 0.46, 0.58] : [0.26, 0.38, 0.55];
    for (let i = 0; i < levels.length; i++) {
      const threshold = levels[i];
      const radius = (p) => {
        const noise = (p.tooth - 0.5) * grain;
        const amount = Math.max(0.01, p.density + noise * (broad ? 0.17 : 0.1));
        const coverage = clamp(1 - threshold / amount);
        const softness = pastel ? 0.8 : wax ? 0.17 : 0.5;
        return p.r * Math.pow(coverage, softness) * (1 + noise * (charcoal ? 0.57 : pastel ? 0.29 : 0.16));
      };
      const bias = (p) => -0.36 * (p.side || 0) * (p.cross || 0) * p.r * clamp(threshold / Math.max(0.01, p.density));
      add(ribbon(points, radius, bias), alphas[i] * (1 - (detail ? 0.36 : 0.13) * grain) * (charcoal ? 1.3 : 1));
    }
    if (detail && grain) pigment(points, grain, id, add);
  }
  function writing(points, id, detail, add) {
    const base = id === 'ballpoint' ? 0.32 : id === 'gel' ? 0.76 : 0.45;
    const radius = (p) => {
      if (id === 'fountain') return p.r * (1 + 0.14 * Math.abs(p.turn));
      if (id === 'ballpoint' && p.density < 0.55 && p.speed > 0.8 && p.tooth > 0.78) return 0;
      return p.r;
    };
    add(
      ribbon(points, (p) => radius(p) * (0.65 + 0.35 * p.density)),
      base
    );
    for (const level of [0.33, 0.56, 0.78]) {
      // Less deposited ink on the fast, lightly loaded return stroke.
      add(
        ribbon(points, (p) => radius(p) * Math.sqrt(clamp((p.density - level + 0.12) * 4))),
        id === 'gel' ? 0.65 : 0.5
      );
    }
    if (!detail || id === 'comic') return;
    let pools = '',
      gap = 0;
    for (const p of points) {
      gap += p.ds;
      const dwell = clamp(1 - 3 * p.speed + Math.abs(p.turn) * 0.55 - p.acceleration);
      if (gap > p.r * 3 && dwell > 0.4 && p.pressure > 0.12) {
        pools += dot(p, p.r * (1 + dwell * (id === 'fountain' ? 0.5 : 0.18)));
        gap = 0;
      }
    }
    add(pools, id === 'fountain' ? 0.53 : 0.3);
  }
  function bristles(points, id, grain, detail, add) {
    const dry = id === 'dry',
      flatTip = id === 'flat';
    const fullness = dry ? 0.35 : flatTip ? 0.8 : 0.95;
    const budget = Math.max(4, Math.floor(60000 / points.length));
    const count = detail
      ? Math.min(30, budget, Math.max(7, Math.ceil(points.reduce((r, p) => Math.max(r, p.r), 0) * 1.55)))
      : 4;
    // Tufts share a bending centre. The outside hairs trail the inner ones
    // in a turn; the less pigment remains, the wider the channels between.
    let bend = 0;
    for (const p of points) {
      bend = mix(bend, Math.max(-1, Math.min(1, p.turn * 4)), 0.22);
      p.bend = bend;
    }
    add(
      ribbon(
        points,
        (p) => p.r * (0.28 + 0.72 * p.density),
        (p) => p.r * p.bend * 0.18,
        !flatTip
      ),
      fullness * (1 - grain * 0.6)
    );
    const tracks = ['', '', ''];
    for (let j = 0; j < count; j++) {
      const side = (2 * (j + 0.5)) / count - 1,
        seed = hash(j, 0, 94);
      const center = (p) =>
        p.r *
        (side * (0.82 + 0.21 * p.pressure) +
          p.bend * (0.12 + 0.13 * Math.abs(side)) +
          0.1 * grain * Math.sin(p.distance / 16 + seed * TAU));
      const radius = (p) => {
        const pickup = paper(p.x + p.nx * center(p), p.y + p.ny * center(p));
        const coat = clamp(p.density * (dry ? 1.2 : 1.65) + (pickup - 0.42) * grain + (seed - 0.52) * 0.35);
        if (detail && coat < grain * (dry ? 0.63 : 0.27)) return 0;
        return Math.max(0.1, (p.r / count) * (dry ? 0.2 + 0.93 * coat : 0.45 + 1.16 * coat));
      };
      tracks[j % 3] += ribbon(points, radius, center, !flatTip);
    }
    tracks.forEach((d, j) => add(d, (dry ? 0.5 : 0.7) + j * 0.1));
  }
  function wash(points, add) {
    // Translucent interior and a narrow, more concentrated drying front.
    add(
      ribbon(points, (p) => p.r),
      0.45
    );
    add(
      ribbon(points, (p) => p.r * clamp(0.25 + p.density)),
      0.48
    );
    for (const sign of [-1, 1])
      add(
        ribbon(
          points,
          (p) => p.r * (0.03 + 0.025 * p.tooth),
          (p) => sign * p.r * 0.94
        ),
        0.57
      );
  }
  function layers(stroke, { detail = 1, minR = 0.3 } = {}) {
    const pen = F.penOf(stroke),
      id = pen.id;
    const { opacity, grain: stock } = F.appearance(stroke),
      grain = stroke.brush?.grain ?? (stock || (pen.bristles ? 0.2 : 0));
    // Geometric fills, technical lines and fixed nib paths need no texture
    // tessellation. Use the actual centre line with round joins, not a
    // series of overlapping contours (especially at fill turnarounds).
    if (
      id === 'technical' ||
      (!stroke.samples &&
        ['marker', 'fineliner'].includes(id) &&
        !stroke.brush &&
        stroke.pts.every((v, i) => i % 3 !== 2 || v === stroke.pts[2]))
    ) {
      const width = Math.max(2 * minR, stroke.w * pen.factor(stroke.pts[2]));
      const d =
        stroke.pts.length === 3 ? dot({ x: stroke.pts[0], y: stroke.pts[1] }, width / 2) : F.pathData(stroke.pts);
      return [{ d, width: stroke.pts.length === 3 ? 0 : width, alpha: opacity }];
    }
    const points = hand(stroke, detail, minR);
    if (!points.length) return [];
    if (points.length === 1)
      return [
        { d: dot(points[0], points[0].r), alpha: opacity * (id === 'highlighter' ? 0.4 : points[0].density), width: 0 },
      ];
    const out = [];
    const add = (d, alpha, width = 0) => {
      if (d && alpha > 0) out.push({ d, alpha: +clamp(alpha * opacity).toFixed(4), width });
    };
    if (F.isLead(pen) || powder.has(id)) dryMedia(points, id, grain, detail, add);
    else if (rolling.has(id)) writing(points, id, detail, add);
    else if (pen.bristles) bristles(points, id, grain, detail, add);
    else if (id === 'wash') wash(points, add);
    else
      add(
        ribbon(points, (p) => p.r, undefined, !flat.has(id)),
        id === 'highlighter' ? 0.4 : 1
      );
    return out;
  }
  function svg(stroke, color = stroke.color, opts) {
    const c = /^#[\da-f]{6}$/i.test(color) ? color : stroke.pen === 'highlighter' ? '#f4c430' : 'currentColor';
    return layers(stroke, opts)
      .map(({ d, width, alpha }) =>
        width
          ? `<path d="${d}" fill="none" stroke="${c}" stroke-width="${width}" stroke-linecap="round" stroke-linejoin="round" opacity="${alpha}"/>`
          : `<path d="${d}" fill="${c}" opacity="${alpha}"/>`
      )
      .join('');
  }
  return { hand, paper, controls, deposit, wet, layers, svg };
});
