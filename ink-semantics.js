'use strict';
// ink-semantics.js — deterministic ink layout, writing-vs-drawing detection,
// per-line baseline/slant geometry, and structured semantic schema for .ink.svg.
// Shared UMD module (browser + Node); zero DOM or filesystem dependencies.
(function (root, make) {
  if (typeof module === 'object' && module.exports) module.exports = make(require('./ink-format.js'));
  else root.InkSemantics = make(root.InkFormat);
})(typeof self !== 'undefined' ? self : this, function (F) {
  const SCHEMA_VERSION = 1;

  function clamp(v, lo, hi) { return v < lo ? lo : v > hi ? hi : v; }
  function median(arr) {
    if (!arr.length) return 0;
    const s = arr.slice().sort((a, b) => a - b);
    const m = s.length >> 1;
    return s.length & 1 ? s[m] : 0.5 * (s[m - 1] + s[m]);
  }
  function percentile(arr, p) {
    if (!arr.length) return 0;
    const s = arr.slice().sort((a, b) => a - b);
    const idx = clamp(p, 0, 1) * (s.length - 1);
    const lo = Math.floor(idx), hi = Math.ceil(idx);
    return lo === hi ? s[lo] : s[lo] + (s[hi] - s[lo]) * (idx - lo);
  }
  function weightedMedian(items) {
    // items: [{ v, w }]
    const clean = items.filter(it => Number.isFinite(it.v) && it.w > 0).sort((a, b) => a.v - b.v);
    if (!clean.length) return 0;
    let total = 0;
    for (const it of clean) total += it.w;
    let acc = 0;
    for (const it of clean) {
      acc += it.w;
      if (acc >= total * 0.5) return it.v;
    }
    return clean[clean.length - 1].v;
  }

  // Deterministic, cross-runtime (browser + Node) 64-bit hex fingerprint over
  // two independent FNV-1a hashes so semantic freshness is known without crypto.
  function hashStrings(parts) {
    let h1 = 0x811c9dc5 >>> 0;
    let h2 = 0x9e3779b9 >>> 0;
    for (const s of parts) {
      const str = String(s || '');
      for (let i = 0; i < str.length; i++) {
        const c = str.charCodeAt(i);
        h1 ^= c;
        h1 = Math.imul(h1, 0x01000193) >>> 0;
        h2 ^= (c + i) & 0xffff;
        h2 = Math.imul(h2, 0x85ebca6b) >>> 0;
      }
      h1 ^= 0xff; h1 = Math.imul(h1, 0x01000193) >>> 0;
      h2 ^= 0xa5; h2 = Math.imul(h2, 0x85ebca6b) >>> 0;
    }
    return h1.toString(16).padStart(8, '0') + h2.toString(16).padStart(8, '0');
  }

  function strokesFingerprint(strokes, pageIndex = 0) {
    const keys = (strokes || []).map(s => F.strokeKey(s, pageIndex));
    keys.sort();
    return 's:' + hashStrings(keys);
  }

  function pageFingerprint(page, pageIndex = 0) {
    if (!page) return 'p:0000000000000000';
    const keys = [];
    for (const s of page.strokes || []) keys.push('S:' + F.strokeKey(s, pageIndex));
    for (const t of page.texts || []) keys.push('T:' + F.textKey(t, pageIndex) + ':' + (t.text || ''));
    keys.sort();
    return 'p:' + hashStrings(keys);
  }

  function isFresh(page, pageIndex = 0) {
    if (!page || !page.semantics || page.semantics.v !== SCHEMA_VERSION) return false;
    return page.semantics.fingerprint === pageFingerprint(page, pageIndex);
  }

  function boxOf(b) {
    return [
      Math.round(b.x0 * 10) / 10,
      Math.round(b.y0 * 10) / 10,
      Math.round((b.x1 - b.x0) * 10) / 10,
      Math.round((b.y1 - b.y0) * 10) / 10,
    ];
  }

  function unionBoxes(items) {
    let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
    for (const it of items) {
      const b = it.box || it;
      if (b.x0 < x0) x0 = b.x0;
      if (b.y0 < y0) y0 = b.y0;
      if (b.x1 > x1) x1 = b.x1;
      if (b.y1 > y1) y1 = b.y1;
    }
    if (!Number.isFinite(x0)) return { x0: 0, y0: 0, x1: 0, y1: 0, w: 0, h: 0, cx: 0, cy: 0 };
    return { x0, y0, x1, y1, w: x1 - x0, h: y1 - y0, cx: 0.5 * (x0 + x1), cy: 0.5 * (y0 + y1) };
  }

  function extractFeatures(stroke, index, pageIndex) {
    const p = stroke.pts || [];
    const n = (p.length / 3) | 0;
    let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
    let arcLen = 0;
    for (let i = 0; i < n; i++) {
      const x = p[i * 3], y = p[i * 3 + 1];
      if (x < x0) x0 = x;
      if (x > x1) x1 = x;
      if (y < y0) y0 = y;
      if (y > y1) y1 = y;
      if (i > 0) arcLen += Math.hypot(x - p[(i - 1) * 3], y - p[(i - 1) * 3 + 1]);
    }
    if (!Number.isFinite(x0)) x0 = y0 = x1 = y1 = 0;
    const w = x1 - x0, h = y1 - y0;
    const chord = n >= 2 ? Math.hypot(p[(n - 1) * 3] - p[0], p[(n - 1) * 3 + 1] - p[1]) : 0;
    const straightness = arcLen > 1e-4 ? chord / arcLen : 1;
    const closed = n >= 5 && arcLen > Math.max(w, h) * 2.2 && chord <= Math.max(w, h) * 0.28;

    // Extract local vertical turning points (valleys = y-maxima, arches = y-minima)
    // using a small prominence window so micro-jitter does not create fake extrema.
    const valleys = [];
    const arches = [];
    const downSlants = [];
    const minProm = Math.max(1.2, Math.min(4.0, h * 0.08));

    // Downstroke slant samples: positive = rightward italic lean (top-right to bottom-left).
    for (let i = 1; i < n; i++) {
      const dx = p[i * 3] - p[(i - 1) * 3];
      const dy = p[i * 3 + 1] - p[(i - 1) * 3 + 1];
      const len = Math.hypot(dx, dy);
      if (len < 0.25) continue;
      if (dy > 0.35 && dy >= Math.abs(dx) * 0.85) {
        const ang = Math.atan2(-dx, dy);
        if (Math.abs(ang) <= 0.75) downSlants.push({ v: ang, w: len });
      }
    }

    if (n >= 3) {
      // Compress monotonic runs in y to get clean turning points.
      let dir = 0; // +1 going down (increasing y), -1 going up (decreasing y)
      let extIdx = 0, extY = p[1], lastMarkY = p[1];
      for (let i = 1; i < n; i++) {
        const y = p[i * 3 + 1];
        if (dir === 0) {
          if (y - extY >= minProm) { dir = 1; extIdx = i; extY = y; }
          else if (extY - y >= minProm) { dir = -1; extIdx = i; extY = y; }
        } else if (dir === 1) {
          if (y >= extY) { extIdx = i; extY = y; }
          else if (extY - y >= minProm) {
            valleys.push({ x: p[extIdx * 3], y: extY, strokeIdx: index });
            lastMarkY = extY;
            dir = -1; extIdx = i; extY = y;
          }
        } else {
          if (y <= extY) { extIdx = i; extY = y; }
          else if (y - extY >= minProm) {
            arches.push({ x: p[extIdx * 3], y: extY, strokeIdx: index });
            lastMarkY = extY;
            dir = 1; extIdx = i; extY = y;
          }
        }
      }
      // Include final endpoint if it ends a significant downward stroke (like end of 'l', 't', 'd', 'n').
      const endY = p[(n - 1) * 3 + 1];
      if (dir === 1 && endY - lastMarkY >= minProm) {
        valleys.push({ x: p[(n - 1) * 3], y: endY, strokeIdx: index });
      } else if (dir === -1 && lastMarkY - endY >= minProm) {
        arches.push({ x: p[(n - 1) * 3], y: endY, strokeIdx: index });
      }
    }
    if (!valleys.length && n >= 1) {
      // Single-segment stroke (e.g. 'I', '1', slash): lowest point is its baseline contact.
      const i0 = p[1] >= p[(n - 1) * 3 + 1] ? 0 : n - 1;
      valleys.push({ x: p[i0 * 3], y: p[i0 * 3 + 1], strokeIdx: index });
    }
    if (!arches.length && n >= 1) {
      const i0 = p[1] <= p[(n - 1) * 3 + 1] ? 0 : n - 1;
      arches.push({ x: p[i0 * 3], y: p[i0 * 3 + 1], strokeIdx: index });
    }

    const pen = stroke.pen || 'ballpoint';
    const penDef = F.PENS[pen] || F.PENS.ballpoint;
    const isHighlight = pen === 'highlighter' || pen === 'translucent' || (penDef && penDef.fill === 'highlight');

    // Local left-edge and right-edge vertical anchors (critical for chaining sloped long cursive words).
    const leftYs = [], rightYs = [];
    const cutL = x0 + Math.max(4, w * 0.22);
    const cutR = x1 - Math.max(4, w * 0.22);
    for (let i = 0; i < n; i++) {
      const px = p[i * 3], py = p[i * 3 + 1];
      if (px <= cutL) leftYs.push(py);
      if (px >= cutR) rightYs.push(py);
    }
    const yLeft = leftYs.length ? median(leftYs) : 0.5 * (y0 + y1);
    const yRight = rightYs.length ? median(rightYs) : 0.5 * (y0 + y1);
    const localSlope = w > 18 ? clamp((yRight - yLeft) / Math.max(12, w * 0.78), -0.35, 0.35) : 0;

    return {
      index,
      stroke,
      key: F.strokeKey(stroke, pageIndex),
      box: { x0, y0, x1, y1, w, h, cx: 0.5 * (x0 + x1), cy: 0.5 * (y0 + y1) },
      yLeft,
      yRight,
      localSlope,
      n,
      arcLen,
      chord,
      straightness,
      closed,
      pen,
      strokeW: stroke.w || 2.4,
      t0: stroke.t0 || 0,
      dur: stroke.dur || 0,
      isHighlight,
      valleys,
      arches,
      downSlants,
      yTurnings: valleys.length + arches.length,
    };
  }

  // Classify each stroke into: 'highlight' | 'drawing' | 'dot' | 'handwriting'
  // When opts.treatAllAsWriting is true (explicit user lasso), highlights stay
  // highlight and stray specks far away stay noise, but geometric shapes in the
  // selection are respected as writing if the user asked to read/tidy them.
  function classifyStrokes(feats, texts, opts = {}) {
    const treatAll = !!opts.treatAllAsWriting;
    const kinds = new Array(feats.length).fill('handwriting');

    // Detect programmatic/synthetic drawing batches (e.g. ink-geometry.js / ink_draw:
    // >= 3 strokes with dur===0 and timestamps stepping by exactly 1 ms).
    const syntheticBatch = new Uint8Array(feats.length);
    if (!treatAll && feats.length >= 3) {
      let runStart = 0;
      for (let i = 1; i <= feats.length; i++) {
        const cont = i < feats.length && feats[i].dur === 0 && feats[i - 1].dur === 0 &&
          feats[i].t0 > 0 && feats[i].t0 - feats[i - 1].t0 === 1;
        if (!cont) {
          if (i - runStart >= 3) for (let k = runStart; k < i; k++) syntheticBatch[k] = 1;
          runStart = i;
        }
      }
    }

    // First pass: highlights, synthetic drawing batches, & tiny dots.
    const candidateHeights = [];
    for (let i = 0; i < feats.length; i++) {
      const f = feats[i];
      if (f.isHighlight) { kinds[i] = 'highlight'; continue; }
      if (syntheticBatch[i]) { kinds[i] = 'drawing'; continue; }
      if (f.box.w <= 6.0 && f.box.h <= 6.0 && f.arcLen <= 9.5) { kinds[i] = 'dot'; continue; }
      // Exclude obvious synthetic grid/diagram strokes when estimating writing unitH.
      const syntheticRule = f.dur === 0 && f.n <= 8 && f.straightness > 0.96 && f.arcLen > 35;
      const hugeBox = f.closed && f.box.w > 120 && f.box.h > 80 && f.yTurnings <= 4;
      const veryFlatLong = f.straightness > 0.94 && f.arcLen > 120 && (f.box.h / Math.max(f.box.w, 1) < 0.12 || f.box.w / Math.max(f.box.h, 1) < 0.12);
      if (!syntheticRule && !hugeBox && !veryFlatLong && f.box.h >= 6) {
        candidateHeights.push(f.box.h);
      }
    }
    const unitH = clamp(candidateHeights.length ? median(candidateHeights) : 26, 12, 110);

    if (!treatAll) {
      // Precompute text boxes for enclosing-frame checks.
      const textBoxes = (texts || []).map(t => F.textBounds(t));
      for (let i = 0; i < feats.length; i++) {
        if (kinds[i] !== 'handwriting') continue;
        const f = feats[i];
        const b = f.box;

        // 1. Zero-duration synthetic straight/geometric diagram strokes (e.g. agent-drawn diagrams/tables).
        if (f.dur === 0 && f.n <= 16 && (f.straightness > 0.95 || f.closed) && f.arcLen > 24) {
          kinds[i] = 'drawing';
          continue;
        }
        // 2. Wide synthetic fill bands / marker chart bars.
        if (f.dur === 0 && f.strokeW >= 8 && f.straightness > 0.85) {
          kinds[i] = 'drawing';
          continue;
        }
        // 3. Long straight rule lines, table dividers, underlines, axes, arrows.
        const longStraight = f.straightness > 0.93 && f.arcLen > Math.max(85, unitH * 4.2);
        const flatOrVert = (b.h / Math.max(b.w, 1) < 0.16) || (b.w / Math.max(b.h, 1) < 0.16);
        if (longStraight && (flatOrVert || f.arcLen > Math.max(140, unitH * 6))) {
          kinds[i] = 'drawing';
          continue;
        }
        // 4. Enclosing container/frame (rectangle, circle, callout box around other strokes or text).
        if (b.w > unitH * 2.2 && b.h > unitH * 2.2 && (f.closed || f.yTurnings <= 5)) {
          let enclosed = 0;
          for (let j = 0; j < feats.length; j++) {
            if (j === i || kinds[j] === 'dot') continue;
            const o = feats[j].box;
            if (o.x0 >= b.x0 - 4 && o.x1 <= b.x1 + 4 && o.y0 >= b.y0 - 4 && o.y1 <= b.y1 + 4 && (o.w < b.w * 0.92 || o.h < b.h * 0.92)) {
              enclosed++;
            }
          }
          for (const tb of textBoxes) {
            if (tb.x0 >= b.x0 - 8 && tb.x1 <= b.x1 + 8 && tb.y0 >= b.y0 - 8 && tb.y1 <= b.y1 + 8) enclosed++;
          }
          if (enclosed >= 1) { kinds[i] = 'drawing'; continue; }
        }
        // 5. Tall non-writing artwork contours (huge vertical span without multi-letter cursive oscillations).
        if (b.h > Math.max(130, unitH * 4.2) && f.yTurnings < 8) {
          kinds[i] = 'drawing';
          continue;
        }
        // 6. Closed large geometric shapes (circles/polygons > 2.8x writing height with few turns).
        if (f.closed && Math.max(b.w, b.h) > Math.max(70, unitH * 2.8) && f.yTurnings <= 5) {
          kinds[i] = 'drawing';
          continue;
        }
      }
    }

    return { kinds, unitH };
  }

  // Fit a robust baseline y(x) = y0 + slope * (x - xMean) + smoothDrift(x)
  // to a line's strokes using valley points + Huber IRLS so descenders ('y','g','p')
  // and tall ascenders ('W','h','t') never pull the baseline off true writing.
  function fitLineGeometry(lineFeats, unitH) {
    const allValleys = [];
    const allArches = [];
    const allSlants = [];
    let xMin = Infinity, xMax = -Infinity;
    for (const f of lineFeats) {
      if (f.box.x0 < xMin) xMin = f.box.x0;
      if (f.box.x1 > xMax) xMax = f.box.x1;
      for (const v of f.valleys) allValleys.push(v);
      for (const a of f.arches) allArches.push(a);
      for (const sl of f.downSlants) allSlants.push(sl);
    }
    const spanX = Math.max(1, xMax - xMin);

    // Filter out extreme outlier valleys from high floating bars/dots when body valleys exist.
    const rawYs = allValleys.map(v => v.y);
    const yMed = median(rawYs);
    const yQ75 = percentile(rawYs, 0.72);
    const yQ25 = percentile(rawYs, 0.25);
    const iqr = Math.max(4, yQ75 - yQ25);
    // Body valleys live near the lower half of the line (not high t-bars or i-dots).
    let valleys = allValleys.filter(v => v.y >= yMed - 1.1 * iqr && v.y <= yQ75 + 1.4 * iqr);
    if (valleys.length < 2) valleys = allValleys;

    const xMean = valleys.reduce((s, v) => s + v.x, 0) / Math.max(1, valleys.length);

    // Initial slope via bounded Theil-Sen pairwise median over well-separated valleys.
    const slopes = [];
    const minDx = Math.max(12, spanX * 0.12);
    const step = Math.max(1, Math.floor(valleys.length / 28));
    for (let i = 0; i < valleys.length; i += step) {
      for (let j = i + step; j < valleys.length; j += step) {
        const dx = valleys[j].x - valleys[i].x;
        if (Math.abs(dx) < minDx) continue;
        const sl = (valleys[j].y - valleys[i].y) / dx;
        if (Math.abs(sl) <= 0.45) slopes.push(sl);
      }
    }
    let slope = slopes.length >= 2 && spanX > Math.max(40, unitH * 1.6) ? clamp(median(slopes), -0.35, 0.35) : 0;
    let intercept = median(valleys.map(v => v.y - slope * (v.x - xMean)));

    // Huber IRLS refinement (asymmetric: gently downweights descenders below and bars above).
    const huberDelta = Math.max(2.5, unitH * 0.18);
    if (valleys.length >= 3 && spanX > Math.max(35, unitH * 1.4)) {
      for (let iter = 0; iter < 6; iter++) {
        let sw = 0, sx = 0, sy = 0, sxx = 0, sxy = 0;
        for (const v of valleys) {
          const dx = v.x - xMean;
          const res = v.y - (intercept + slope * dx);
          // Descenders sit at res > 0 (y-down); high bars sit at res < 0.
          const scale = res > huberDelta * 1.4 ? 0.45 : (res < -huberDelta * 1.2 ? 0.55 : 1.0);
          const absR = Math.abs(res);
          const w = scale * (absR <= huberDelta ? 1 : huberDelta / absR);
          sw += w; sx += w * dx; sy += w * v.y; sxx += w * dx * dx; sxy += w * dx * v.y;
        }
        const det = sw * sxx - sx * sx;
        if (det > 1e-6) {
          const nextSlope = (sw * sxy - sx * sy) / det;
          const nextInt = (sy - nextSlope * sx) / sw;
          slope = clamp(nextSlope, -0.35, 0.35);
          intercept = nextInt;
        }
      }
    } else if (valleys.length) {
      slope = 0;
      intercept = median(valleys.map(v => v.y));
    }

    // Core x-height: distance from baseline up to arches (lowercase tops).
    const archHeights = [];
    const pointHeights = [];
    for (const a of allArches) {
      const h = (intercept + slope * (a.x - xMean)) - a.y;
      if (h > 3) archHeights.push(h);
    }
    for (const f of lineFeats) {
      const p = f.stroke.pts;
      for (let i = 0; i < p.length; i += 3) {
        const h = (intercept + slope * (p[i] - xMean)) - p[i + 1];
        if (h > 1) pointHeights.push(h);
      }
    }
    // Lowercase x-height sits around the 45th-55th percentile of arches (below tall ascenders)
    // and agrees closely with the 65th percentile of all ink point heights above baseline.
    let xHeight = unitH * 0.6;
    if (archHeights.length >= 3) {
      xHeight = clamp(percentile(archHeights, 0.52), 8, unitH * 1.4);
    } else if (pointHeights.length >= 4) {
      xHeight = clamp(percentile(pointHeights, 0.68), 8, unitH * 1.4);
    }

    // Smooth non-linear baseline bowing/drift residual (Gaussian kernel along x
    // with wide bandwidth >= 3.2 * xHeight so individual letters are NEVER flattened).
    const driftKnots = [];
    const bw = Math.max(65, xHeight * 3.4);
    if (spanX > bw * 1.15 && valleys.length >= 6) {
      const knotCount = Math.min(12, Math.max(4, Math.round(spanX / (bw * 0.7)) + 1));
      for (let k = 0; k < knotCount; k++) {
        const kx = xMin + (spanX * k) / (knotCount - 1);
        let sw = 0, sr = 0;
        for (const v of valleys) {
          const res = v.y - (intercept + slope * (v.x - xMean));
          // Exclude descender/high-bar residuals from curve drift.
          if (res > xHeight * 0.45 || res < -xHeight * 0.45) continue;
          const dist = (v.x - kx) / bw;
          const w = Math.exp(-0.5 * dist * dist);
          sw += w;
          sr += w * res;
        }
        driftKnots.push({ x: kx, dy: sw > 0.6 ? clamp(sr / sw, -xHeight * 0.65, xHeight * 0.65) : 0 });
      }
      // Zero-mean the drift so intercept stays true.
      const meanDrift = driftKnots.reduce((s, k) => s + k.dy, 0) / driftKnots.length;
      for (const k of driftKnots) k.dy -= meanDrift;
    }

    function driftAt(x) {
      if (!driftKnots.length) return 0;
      if (x <= driftKnots[0].x) return driftKnots[0].dy;
      const last = driftKnots[driftKnots.length - 1];
      if (x >= last.x) return last.dy;
      for (let k = 1; k < driftKnots.length; k++) {
        if (x <= driftKnots[k].x) {
          const a = driftKnots[k - 1], b = driftKnots[k];
          const t = (x - a.x) / Math.max(1e-6, b.x - a.x);
          return a.dy + (b.dy - a.dy) * t;
        }
      }
      return 0;
    }

    function baselineAt(x) {
      return intercept + slope * (x - xMean) + driftAt(x);
    }

    function slopeAt(x) {
      if (!driftKnots.length) return slope;
      const eps = 6;
      return slope + (driftAt(x + eps) - driftAt(x - eps)) / (2 * eps);
    }

    const slantRad = allSlants.length >= 2 ? clamp(weightedMedian(allSlants), -0.55, 0.55) : 0;

    return {
      xMean,
      xMin,
      xMax,
      yBase: intercept,
      slope,
      angleDeg: Math.round(Math.atan(slope) * 1800 / Math.PI) / 10,
      xHeight: Math.round(xHeight * 10) / 10,
      slantRad,
      slantDeg: Math.round(slantRad * 1800 / Math.PI) / 10,
      driftKnots,
      baselineAt,
      slopeAt,
    };
  }

  // Group handwriting strokes into lines (sloped-baseline safe, diacritic aware),
  // words within each line, and blocks across lines.
  function analyzeStrokes(strokes, opts = {}) {
    const pageIndex = opts.pageIndex || 0;
    const texts = opts.texts || [];
    const feats = (strokes || []).map((s, i) => extractFeatures(s, i, pageIndex));
    const { kinds, unitH } = classifyStrokes(feats, texts, opts);

    const primary = [];
    const diacritics = [];
    const dots = [];
    const drawings = [];
    const highlights = [];

    for (let i = 0; i < feats.length; i++) {
      const f = feats[i], k = kinds[i];
      if (k === 'highlight') { highlights.push(f); continue; }
      if (k === 'drawing') { drawings.push(f); continue; }
      if (k === 'dot') { dots.push(f); continue; }
      // Small horizontal bars / accents / short punctuation (e.g. t-cross, comma, hyphen)
      const isSmallMark = f.box.h < unitH * 0.42 && f.box.w < unitH * 1.45 && f.arcLen < unitH * 2.4;
      if (isSmallMark) diacritics.push(f);
      else primary.push(f);
    }

    // If all writing strokes were classified as small marks (e.g. tiny note), promote them.
    if (!primary.length && diacritics.length) {
      while (diacritics.length) primary.push(diacritics.shift());
    }

    // --- Line clustering of primary strokes ---
    // Sort primarily left-to-right so lines grow smoothly even when tilted.
    const sorted = primary.slice().sort((a, b) => a.box.x0 - b.box.x0 || a.box.cy - b.box.cy);
    const rawLines = []; // { feats, yRef, slope, x0, x1, y0, y1, lastT }

    for (const f of sorted) {
      const b = f.box;
      let best = null, bestScore = Infinity;
      for (const ln of rawLines) {
        // Find rightmost predecessor on this line and check local sloped continuity
        // (comparing prev's right-end y + extrapolated slope against f's left-end y).
        let rightFeat = ln.feats[0];
        let sameXOverlap = false;
        for (const lf of ln.feats) {
          if (lf.box.x1 > rightFeat.box.x1) rightFeat = lf;
          // Check if directly stacked above/below an existing stroke on this line.
          const ovX = Math.min(b.x1, lf.box.x1) - Math.max(b.x0, lf.box.x0);
          const ovY = Math.min(b.y1, lf.box.y1) - Math.max(b.y0, lf.box.y0);
          if (ovX > Math.min(b.w, lf.box.w) * 0.35 && ovY < -unitH * 0.25) {
            sameXOverlap = true;
          }
        }
        if (sameXOverlap) continue;
        const maxRight = rightFeat.box.x1;
        const gapX = b.x0 - maxRight;
        // Do not jump across a massive column gap into an unrelated margin column.
        if (gapX > Math.max(unitH * 7.5, 220)) continue;

        const extrapY = rightFeat.yRight + rightFeat.localSlope * Math.max(0, Math.min(gapX, unitH * 3));
        const dyEdge = Math.abs(f.yLeft - extrapY);
        const dyCenter = Math.abs(b.cy - rightFeat.box.cy);
        const dy = Math.min(dyEdge, dyCenter);
        // Check vertical overlap with the rightmost neighbor's vertical band.
        const ovY = Math.min(b.y1, rightFeat.box.y1) - Math.max(b.y0, rightFeat.box.y0);
        const minH = Math.max(6, Math.min(b.h, rightFeat.box.h));
        const maxDy = Math.max(unitH * 0.72, minH * 0.72);

        const vertOk = ovY >= minH * 0.22 || dy <= maxDy;
        if (!vertOk) continue;

        // Score prefers close local edge alignment, small horizontal gap, and temporal flow.
        const dt = f.t0 && ln.lastT ? Math.abs(f.t0 - ln.lastT) : 0;
        const timeBonus = dt > 0 && dt < 6000 ? -unitH * 0.25 : 0;
        const score = dy * 1.6 + Math.max(0, gapX) * 0.14 + timeBonus;
        if (score < bestScore) { bestScore = score; best = ln; }
      }
      if (best) {
        best.feats.push(f);
        best.x0 = Math.min(best.x0, b.x0);
        best.x1 = Math.max(best.x1, b.x1);
        best.y0 = Math.min(best.y0, b.y0);
        best.y1 = Math.max(best.y1, b.y1);
        best.yRef = median(best.feats.map(x => x.box.cy));
        if (f.t0) best.lastT = Math.max(best.lastT, f.t0 + (f.dur || 0));
      } else {
        rawLines.push({ feats: [f], yRef: b.cy, x0: b.x0, x1: b.x1, y0: b.y0, y1: b.y1, lastT: f.t0 + (f.dur || 0) });
      }
    }

    // Attach diacritics (t-bars, accents, hyphens, commas) and dots (i-dots, periods)
    // to their host line; isolated faraway dots become 'noise', unattached diacritics
    // become their own lines if multiple sit together.
    const noise = [];
    const attachSmall = (items, isDot) => {
      const orphans = [];
      for (const f of items) {
        const b = f.box;
        let bestLn = null, bestScore = Infinity;
        for (const ln of rawLines) {
          const padX = isDot ? Math.max(unitH * 0.9, 26) : Math.max(unitH * 1.4, 38);
          if (b.cx < ln.x0 - padX || b.cx > ln.x1 + padX) continue;
          // Distance to closest stroke in this line.
          let minStrokeDist = Infinity, bestDt = Infinity;
          for (const lf of ln.feats) {
            const dx = Math.max(0, lf.box.x0 - b.x1, b.x0 - lf.box.x1);
            const dy = Math.max(0, lf.box.y0 - b.y1, b.y0 - lf.box.y1);
            const d = Math.hypot(dx, dy);
            if (d < minStrokeDist) minStrokeDist = d;
            if (f.t0 && lf.t0) {
              const dt = Math.abs(f.t0 - (lf.t0 + (lf.dur || 0)));
              if (dt < bestDt) bestDt = dt;
            }
          }
          const maxReach = isDot ? Math.max(unitH * 1.15, 32) : Math.max(unitH * 1.35, 42);
          if (minStrokeDist > maxReach) continue;
          const timePenalty = bestDt < 4000 ? -unitH * 0.35 : 0;
          const score = minStrokeDist + timePenalty;
          if (score < bestScore) { bestScore = score; bestLn = ln; }
        }
        if (bestLn) {
          bestLn.feats.push(f);
          bestLn.x0 = Math.min(bestLn.x0, b.x0);
          bestLn.x1 = Math.max(bestLn.x1, b.x1);
          bestLn.y0 = Math.min(bestLn.y0, b.y0);
          bestLn.y1 = Math.max(bestLn.y1, b.y1);
        } else {
          orphans.push(f);
        }
      }
      return orphans;
    };

    const orphanDiacritics = attachSmall(diacritics, false);
    const orphanDots = attachSmall(dots, true);
    for (const d of orphanDots) noise.push(d);
    for (const d of orphanDiacritics) {
      // Unattached short strokes: keep as standalone short line (e.g. a lone dash/math symbol).
      rawLines.push({ feats: [d], yRef: d.box.cy, x0: d.box.x0, x1: d.box.x1, y0: d.box.y0, y1: d.box.y1, lastT: d.t0 });
    }

    // Build full line objects with fitted geometry and word segmentation.
    const lines = rawLines.map(ln => {
      ln.feats.sort((a, b) => a.box.x0 - b.box.x0 || a.t0 - b.t0);
      const geom = fitLineGeometry(ln.feats, unitH);
      const box = unionBoxes(ln.feats);

      // Segment line into words along the baseline direction.
      const ang = Math.atan(geom.slope);
      const ca = Math.cos(ang), sa = Math.sin(ang);
      const proj = ln.feats.map(f => {
        const p = f.stroke.pts;
        let u0 = Infinity, u1 = -Infinity;
        for (let i = 0; i < p.length; i += 3) {
          const u = (p[i] - geom.xMean) * ca + (p[i + 1] - geom.yBase) * sa;
          if (u < u0) u0 = u;
          if (u > u1) u1 = u;
        }
        return { f, u0, u1 };
      }).sort((a, b) => a.u0 - b.u0);

      // First merge overlapping/touching strokes (incl. t-bars & i-dots) into glyph clusters.
      const clusters = [];
      for (const item of proj) {
        const last = clusters[clusters.length - 1];
        if (!last || item.u0 > last.u1 + Math.max(1.5, geom.xHeight * 0.08)) {
          clusters.push({ items: [item], u0: item.u0, u1: item.u1 });
        } else {
          last.items.push(item);
          if (item.u1 > last.u1) last.u1 = item.u1;
        }
      }

      // Compute inter-cluster horizontal gaps and adaptively split into words.
      const gaps = [];
      for (let i = 1; i < clusters.length; i++) {
        gaps.push(clusters[i].u0 - clusters[i - 1].u1);
      }
      let wordThreshold = Math.max(geom.xHeight * 0.44, unitH * 0.28, 7);
      if (gaps.length >= 4) {
        // Simple 1D two-cluster threshold check when both letter gaps and word gaps exist.
        const sortedGaps = gaps.slice().sort((a, b) => a - b);
        const gLow = percentile(sortedGaps, 0.3), gHigh = percentile(sortedGaps, 0.85);
        if (gHigh > Math.max(gLow * 2.2, wordThreshold * 0.8)) {
          wordThreshold = clamp(0.5 * (gLow + gHigh), geom.xHeight * 0.34, geom.xHeight * 0.85);
        }
      }

      const words = [];
      for (let i = 0; i < clusters.length; i++) {
        const cl = clusters[i];
        const prev = words[words.length - 1];
        const gap = prev ? cl.u0 - prev.u1 : Infinity;
        // Temporal pause confirms a borderline word break.
        const prevMaxT = prev ? Math.max(...prev.feats.map(f => f.t0 + (f.dur || 0))) : 0;
        const curMinT = Math.min(...cl.items.map(it => it.f.t0 || 0));
        const timeGap = prevMaxT && curMinT ? curMinT - prevMaxT : 0;
        const isBreak = !prev || gap >= wordThreshold || (gap >= wordThreshold * 0.72 && timeGap >= 320);
        if (isBreak) {
          words.push({ feats: cl.items.map(it => it.f), u0: cl.u0, u1: cl.u1 });
        } else {
          for (const it of cl.items) prev.feats.push(it.f);
          if (cl.u1 > prev.u1) prev.u1 = cl.u1;
        }
      }

      const wordObjs = words.map((w, wi) => {
        const wBox = unionBoxes(w.feats);
        const wSlants = [];
        const wArchH = [];
        for (const f of w.feats) {
          for (const sl of f.downSlants) wSlants.push(sl);
          for (const a of f.arches) {
            const h = geom.baselineAt(a.x) - a.y;
            if (h > 3) wArchH.push(h);
          }
        }
        const coreH = wArchH.length ? percentile(wArchH, 0.55) : Math.max(8, geom.baselineAt(wBox.cx) - wBox.y0);
        return {
          id: '', // assigned after line reading-order sort
          box: wBox,
          u0: w.u0,
          u1: w.u1,
          feats: w.feats,
          strokeIndices: w.feats.map(f => f.index),
          strokeKeys: w.feats.map(f => f.key),
          slantRad: wSlants.length >= 2 ? clamp(weightedMedian(wSlants), -0.55, 0.55) : geom.slantRad,
          coreHeight: coreH,
          baselineY: geom.baselineAt(wBox.cx),
          _wi: wi,
        };
      });

      return {
        id: '',
        box,
        geom,
        feats: ln.feats,
        strokeIndices: ln.feats.map(f => f.index),
        strokeKeys: ln.feats.map(f => f.key),
        words: wordObjs,
      };
    });

    // --- Group lines into reading-order blocks ---
    // Sort lines top-to-bottom first, then group vertically stacked overlapping lines.
    lines.sort((a, b) => a.geom.yBase - b.geom.yBase || a.box.x0 - b.box.x0);
    const lineSpacings = [];
    for (let i = 1; i < lines.length; i++) {
      const a = lines[i - 1], b = lines[i];
      const ovX = Math.min(a.box.x1, b.box.x1) - Math.max(a.box.x0, b.box.x0);
      if (ovX > 0) {
        const dy = b.geom.yBase - a.geom.yBase;
        if (dy > unitH * 0.7 && dy < unitH * 5) lineSpacings.push(dy);
      }
    }
    const lineStep = lineSpacings.length ? median(lineSpacings) : Math.max(unitH * 1.9, 38);

    const blocks = [];
    for (const ln of lines) {
      let bestBlk = null, bestDy = Infinity;
      for (const blk of blocks) {
        const lastLn = blk.lines[blk.lines.length - 1];
        const dy = ln.geom.yBase - lastLn.geom.yBase;
        if (dy < 0 || dy > Math.max(lineStep * 2.35, unitH * 4.2)) continue;
        const ovX = Math.min(blk.box.x1, ln.box.x1) - Math.max(blk.box.x0, ln.box.x0);
        const leftClose = Math.abs(ln.box.x0 - blk.box.x0) <= Math.max(unitH * 4.5, 110);
        if (ovX > -unitH * 1.5 || leftClose) {
          if (dy < bestDy) { bestDy = dy; bestBlk = blk; }
        }
      }
      if (bestBlk) {
        bestBlk.lines.push(ln);
        bestBlk.box = unionBoxes(bestBlk.lines.map(l => l.box));
      } else {
        blocks.push({ id: '', lines: [ln], box: { ...ln.box } });
      }
    }

    // Sort blocks in reading order: side-by-side columns left-to-right, else top-to-bottom.
    blocks.sort((a, b) => {
      const ovY = Math.min(a.box.y1, b.box.y1) - Math.max(a.box.y0, b.box.y0);
      const minH = Math.max(1, Math.min(a.box.h, b.box.h));
      if (ovY / minH > 0.45 && (a.box.x1 < b.box.x0 || b.box.x1 < a.box.x0)) {
        return a.box.x0 - b.box.x0;
      }
      return a.box.y0 - b.box.y0 || a.box.x0 - b.box.x0;
    });

    // Assign stable reading-order IDs: B1..Bm, L1..Ln, W1..Wk.
    const orderedLines = [];
    let lineSeq = 0;
    blocks.forEach((blk, bi) => {
      blk.id = 'B' + (bi + 1);
      blk.lines.sort((a, b) => a.geom.yBase - b.geom.yBase || a.box.x0 - b.box.x0);
      const blkSlants = [];
      for (const ln of blk.lines) {
        ln.id = 'L' + (++lineSeq);
        ln.blockId = blk.id;
        ln.words.forEach((w, wi) => {
          w.id = ln.id + ':W' + (wi + 1);
          delete w._wi;
        });
        for (const f of ln.feats) for (const sl of f.downSlants) blkSlants.push(sl);
        orderedLines.push(ln);
      }
      blk.slantRad = blkSlants.length >= 2 ? clamp(weightedMedian(blkSlants), -0.55, 0.55) : 0;
      blk.lineStep = lineStep;
    });

    // Cluster drawing strokes spatially into diagram regions.
    const drawingRegions = [];
    for (const f of drawings) {
      const pad = Math.max(unitH * 1.2, 28);
      const hits = [];
      for (let i = 0; i < drawingRegions.length; i++) {
        const rb = drawingRegions[i].box;
        if (f.box.x0 <= rb.x1 + pad && f.box.x1 >= rb.x0 - pad && f.box.y0 <= rb.y1 + pad && f.box.y1 >= rb.y0 - pad) {
          hits.push(i);
        }
      }
      if (!hits.length) {
        drawingRegions.push({ feats: [f], box: { ...f.box } });
      } else {
        const target = drawingRegions[hits[0]];
        target.feats.push(f);
        for (let k = hits.length - 1; k >= 1; k--) {
          target.feats.push(...drawingRegions[hits[k]].feats);
          drawingRegions.splice(hits[k], 1);
        }
        target.box = unionBoxes(target.feats);
      }
    }
    const diagramObjs = drawingRegions.map((r, i) => ({
      id: 'D' + (i + 1),
      box: r.box,
      strokeIndices: r.feats.map(f => f.index),
      strokeKeys: r.feats.map(f => f.key),
    }));

    return {
      pageIndex,
      unitH,
      lineStep,
      strokeCount: feats.length,
      handwritingCount: orderedLines.reduce((n, l) => n + l.feats.length, 0),
      drawingCount: drawings.length,
      highlightCount: highlights.length,
      noiseCount: noise.length,
      blocks,
      lines: orderedLines,
      drawings: diagramObjs,
      highlights: highlights.map(f => ({ index: f.index, key: f.key, box: f.box })),
      noise: noise.map(f => ({ index: f.index, key: f.key, box: f.box })),
      fingerprint: strokesFingerprint(strokes, pageIndex),
    };
  }

  function analyzePage(page, opts = {}) {
    const pageIndex = opts.pageIndex || 0;
    const strokes = (page && page.strokes) || [];
    const texts = (page && page.texts) || [];
    const res = analyzeStrokes(strokes, { ...opts, pageIndex, texts });
    res.fingerprint = pageFingerprint(page, pageIndex);
    res.typedBlocks = texts.map((b, i) => ({
      id: 'T' + (i + 1),
      text: b.text || '',
      box: F.textBounds(b),
    }));
    return res;
  }

  // Merge deterministic geometry (analysis) with model/OCR recognition output
  // into the persisted <metadata data-ink-semantics="1"> schema (v: 1) and
  // clean Markdown plainText for <desc data-ink-text="1">.
  function buildSemantics(analysis, recognized = {}, meta = {}) {
    const recLines = Array.isArray(recognized.lines) ? recognized.lines : [];
    const byId = new Map();
    for (const rl of recLines) {
      if (rl && typeof rl.id === 'string') byId.set(rl.id.toUpperCase(), rl);
    }

    const semLines = analysis.lines.map((ln, idx) => {
      const hit = byId.get(ln.id) || (recLines[idx] && !recLines[idx].id ? recLines[idx] : null);
      const text = String((hit && hit.text) || '').trim();
      const kind = hit && ['text', 'heading', 'todo', 'math', 'label', 'list'].includes(hit.kind) ? hit.kind : 'text';
      const conf = hit && Number.isFinite(Number(hit.confidence)) ? clamp(Number(hit.confidence), 0, 1) : null;
      return {
        id: ln.id,
        blockId: ln.blockId,
        text,
        kind,
        ...(conf != null ? { confidence: Math.round(conf * 100) / 100 } : {}),
        box: boxOf(ln.box),
        baseline: Math.round(ln.geom.yBase * 10) / 10,
        slope: Math.round(ln.geom.slope * 10000) / 10000,
        xHeight: ln.geom.xHeight,
        strokes: ln.strokeKeys.slice(),
        words: ln.words.map(w => ({
          id: w.id,
          box: boxOf(w.box),
          strokes: w.strokeKeys.slice(),
        })),
      };
    });

    // If the model returned extra lines or only plain text without line IDs, map cleanly.
    const rawPlain = String(recognized.text || '').trim();
    const mappedHasText = semLines.some(l => l.text);
    if (!mappedHasText && rawPlain && semLines.length) {
      const split = rawPlain.split(/\r?\n/).map(s => s.trim()).filter(Boolean);
      if (split.length === semLines.length) {
        for (let i = 0; i < semLines.length; i++) semLines[i].text = split[i];
      } else if (semLines.length === 1) {
        semLines[0].text = split.join(' ');
      } else {
        // Assign sequentially, putting any remainder on the last line.
        for (let i = 0; i < semLines.length; i++) {
          if (i < semLines.length - 1) semLines[i].text = split[i] || '';
          else semLines[i].text = split.slice(i).join(' ');
        }
      }
    }

    // Group lines back into blocks for clean paragraph text.
    const semBlocks = analysis.blocks.map(blk => {
      const blLines = semLines.filter(l => l.blockId === blk.id);
      const text = blLines.map(l => l.text).filter(Boolean).join('\n');
      return {
        id: blk.id,
        box: boxOf(blk.box),
        lineIds: blLines.map(l => l.id),
        text,
      };
    });

    const typedTexts = (analysis.typedBlocks || []).map(tb => String(tb.text || '').trim()).filter(Boolean);

    // Build clean Markdown text for <desc data-ink-text="1">.
    let plainText = '';
    if (rawPlain) {
      plainText = rawPlain;
    } else {
      const blockTexts = semBlocks.map(b => b.text).filter(Boolean);
      plainText = blockTexts.join('\n\n');
    }
    if (typedTexts.length) {
      // Include typed text that isn't already contained verbatim in the recognized output.
      const missingTyped = typedTexts.filter(t => !plainText.includes(t));
      if (missingTyped.length) {
        plainText = [plainText, ...missingTyped].filter(Boolean).join('\n\n');
      }
    }

    // Sentences: prefer model-extracted sentences, else split plainText cleanly.
    let sentences = Array.isArray(recognized.sentences)
      ? recognized.sentences.map(s => String(s || '').trim()).filter(Boolean)
      : [];
    if (!sentences.length && plainText) {
      sentences = plainText
        .split(/\n{2,}|(?<=[.!?])\s+/)
        .map(s => s.replace(/\s+/g, ' ').trim())
        .filter(Boolean);
    }

    const todos = Array.isArray(recognized.todos)
      ? recognized.todos.map(t => String(t || '').trim()).filter(Boolean)
      : semLines.filter(l => l.kind === 'todo' && l.text).map(l => l.text);

    const diagrams = analysis.drawings.map((d, idx) => {
      const recD = Array.isArray(recognized.diagrams) ? recognized.diagrams[idx] : null;
      return {
        id: d.id,
        box: boxOf(d.box),
        strokes: d.strokeKeys.slice(),
        description: String((recD && (typeof recD === 'string' ? recD : recD.description)) || '').trim(),
      };
    });

    const semantics = {
      v: SCHEMA_VERSION,
      updatedAt: meta.updatedAt || Date.now(),
      fingerprint: analysis.fingerprint,
      engine: String(meta.engine || 'unknown'),
      ...(meta.model ? { model: String(meta.model) } : {}),
      blocks: semBlocks,
      lines: semLines,
      sentences,
      ...(todos.length ? { todos } : {}),
      ...(diagrams.length ? { diagrams } : {}),
      ...(recognized.summary ? { summary: String(recognized.summary).trim() } : {}),
    };

    return { plainText, semantics };
  }

  // Extract all searchable plain text across every page of a parsed note
  // (recognized <desc data-ink-text="1"> + typed blocks without duplicating).
  function extractNoteText(note) {
    if (!note || !Array.isArray(note.pages)) return '';
    const out = [];
    for (const p of note.pages) {
      const parts = [];
      const desc = String((p && p.text) || '').trim();
      if (desc) parts.push(desc);
      for (const b of (p && p.texts) || []) {
        const t = String((b && b.text) || '').trim();
        if (t && !desc.includes(t)) parts.push(t);
      }
      if (parts.length) out.push(parts.join('\n\n'));
    }
    return out.join('\n\n---\n\n');
  }

  return {
    SCHEMA_VERSION,
    pageFingerprint,
    strokesFingerprint,
    isFresh,
    extractFeatures,
    classifyStrokes,
    fitLineGeometry,
    analyzeStrokes,
    analyzePage,
    buildSemantics,
    extractNoteText,
    boxOf,
  };
});
