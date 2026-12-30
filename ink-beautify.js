'use strict';
// ink-beautify.js — Step 3a: recognition-independent, style-preserving,
// reversible handwriting beautification for .ink.svg notes.
//
// Operates strictly on handwriting strokes (diagrams, drawings, and highlights
// are skipped unless explicitly lasso-selected). Combines:
//   1. Smooth baseline straightening + local un-tilt (+ optional ruling snap)
//   2. Personal-median slant regularization (keeps the writer's natural lean)
//   3. Gentle isotropic x-height & multi-line spacing consistency
//   4. Corner-preserving zero-phase micro-tremor fairing
//   5. Personal Zitnick Token Means (2013) self-similarity averaging
//
// Shared UMD module (browser + Node); zero DOM or filesystem dependencies.
(function (root, make) {
  if (typeof module === 'object' && module.exports) {
    module.exports = make(require('./ink-format.js'), require('./ink-semantics.js'));
  } else {
    root.InkBeautify = make(root.InkFormat, root.InkSemantics);
  }
})(typeof self !== 'undefined' ? self : this, function (F, S) {
  const PRESETS = {
    subtle: 0.4,
    balanced: 0.65,
    crisp: 0.9,
  };
  const TOKEN_N = 20;

  function clamp(v, lo, hi) { return v < lo ? lo : v > hi ? hi : v; }
  function median(arr) {
    if (!arr.length) return 0;
    const s = arr.slice().sort((a, b) => a - b);
    const m = s.length >> 1;
    return s.length & 1 ? s[m] : 0.5 * (s[m - 1] + s[m]);
  }

  // ---- Zero-phase corner-preserving micro-tremor fairing ----
  function fairPolyline(pts, strength) {
    const n = (pts.length / 3) | 0;
    if (n < 5 || strength <= 0) return pts.slice();

    // Detect sharp corners (> ~65 deg turn) so peaks/cusps are never rounded.
    const pinned = new Uint8Array(n);
    pinned[0] = 1;
    pinned[n - 1] = 1;
    const span = 2.5;
    for (let i = 1; i < n - 1; i++) {
      const cx = pts[i * 3], cy = pts[i * 3 + 1];
      let a = i - 1;
      while (a > 0 && Math.hypot(cx - pts[a * 3], cy - pts[a * 3 + 1]) < span) a--;
      let b = i + 1;
      while (b < n - 1 && Math.hypot(pts[b * 3] - cx, pts[b * 3 + 1] - cy) < span) b++;
      const ax = cx - pts[a * 3], ay = cy - pts[a * 3 + 1], al = Math.hypot(ax, ay);
      const bx = pts[b * 3] - cx, by = pts[b * 3 + 1] - cy, bl = Math.hypot(bx, by);
      if (al > 1e-4 && bl > 1e-4) {
        const dot = (ax * bx + ay * by) / (al * bl);
        if (dot < 0.42) pinned[i] = 1;
      }
    }

    const passes = strength >= 0.6 ? 2 : 1;
    const blend = clamp(strength * 0.42, 0.05, 0.45);
    let cur = pts.slice();
    for (let pass = 0; pass < passes; pass++) {
      const next = cur.slice();
      for (let i = 1; i < n - 1; i++) {
        if (pinned[i]) continue;
        // Arc-length weighted symmetric neighbors (handles uneven spacing cleanly).
        const dPrev = Math.hypot(cur[i * 3] - cur[(i - 1) * 3], cur[i * 3 + 1] - cur[(i - 1) * 3 + 1]);
        const dNext = Math.hypot(cur[(i + 1) * 3] - cur[i * 3], cur[(i + 1) * 3 + 1] - cur[i * 3 + 1]);
        if (dPrev < 1e-4 || dNext < 1e-4) continue;
        const wPrev = dNext / (dPrev + dNext);
        const wNext = dPrev / (dPrev + dNext);
        const avgX = cur[(i - 1) * 3] * wPrev + cur[(i + 1) * 3] * wNext;
        const avgY = cur[(i - 1) * 3 + 1] * wPrev + cur[(i + 1) * 3 + 1] * wNext;
        next[i * 3] = cur[i * 3] + (avgX - cur[i * 3]) * blend;
        next[i * 3 + 1] = cur[i * 3 + 1] + (avgY - cur[i * 3 + 1]) * blend;
      }
      cur = next;
    }
    return cur;
  }

  // ---- Personal Zitnick Token Means (2013) ----
  // Resample a polyline slice [i0..i1] into TOKEN_N uniform arc-length points,
  // normalized by centroid and RMS radius (preserving orientation & aspect ratio).
  function resampleSlice(pts, i0, i1, count = TOKEN_N) {
    const m = i1 - i0 + 1;
    if (m < 2) return null;
    const cum = new Float64Array(m);
    for (let k = 1; k < m; k++) {
      const a = (i0 + k - 1) * 3, b = (i0 + k) * 3;
      cum[k] = cum[k - 1] + Math.hypot(pts[b] - pts[a], pts[b + 1] - pts[a + 1]);
    }
    const total = cum[m - 1];
    if (total < 4) return null;

    const xy = new Float64Array(count * 2);
    let seg = 0;
    for (let j = 0; j < count; j++) {
      const goal = (total * j) / (count - 1);
      while (seg < m - 2 && cum[seg + 1] < goal) seg++;
      const span = cum[seg + 1] - cum[seg];
      const t = span > 1e-6 ? clamp((goal - cum[seg]) / span, 0, 1) : 0;
      const a = (i0 + seg) * 3, b = (i0 + seg + 1) * 3;
      xy[j * 2] = pts[a] + (pts[b] - pts[a]) * t;
      xy[j * 2 + 1] = pts[a + 1] + (pts[b + 1] - pts[a + 1]) * t;
    }

    let mx = 0, my = 0;
    for (let j = 0; j < count; j++) { mx += xy[j * 2]; my += xy[j * 2 + 1]; }
    mx /= count; my /= count;
    let r2 = 0;
    for (let j = 0; j < count; j++) {
      const dx = xy[j * 2] - mx, dy = xy[j * 2 + 1] - my;
      r2 += dx * dx + dy * dy;
    }
    const r = Math.sqrt(r2 / count);
    if (r < 1.5) return null;

    const norm = new Float64Array(count * 2);
    for (let j = 0; j < count; j++) {
      norm[j * 2] = (xy[j * 2] - mx) / r;
      norm[j * 2 + 1] = (xy[j * 2 + 1] - my) / r;
    }

    // Start and end unit tangents guard against averaging topologically different shapes.
    const t0x = norm[2] - norm[0], t0y = norm[3] - norm[1], l0 = Math.hypot(t0x, t0y) || 1;
    const t1x = norm[(count - 1) * 2] - norm[(count - 2) * 2];
    const t1y = norm[(count - 1) * 2 + 1] - norm[(count - 2) * 2 + 1];
    const l1 = Math.hypot(t1x, t1y) || 1;

    return {
      i0, i1, cum, total, mx, my, r, norm,
      t0: [t0x / l0, t0y / l0],
      t1: [t1x / l1, t1y / l1],
    };
  }

  // Split a stroke into natural glyph/sub-stroke tokens at sharp cusps/valleys
  // so long cursive words yield reusable letter-scale tokens.
  function tokenizeStroke(pts, xHeight) {
    const n = (pts.length / 3) | 0;
    if (n < 4) return [];
    const cum = new Float64Array(n);
    for (let i = 1; i < n; i++) {
      cum[i] = cum[i - 1] + Math.hypot(pts[i * 3] - pts[(i - 1) * 3], pts[i * 3 + 1] - pts[(i - 1) * 3 + 1]);
    }
    const total = cum[n - 1];
    const minLen = Math.max(10, xHeight * 0.75);
    const maxLen = Math.max(48, xHeight * 3.6);
    if (total < minLen) return [];
    if (total <= maxLen) {
      const tok = resampleSlice(pts, 0, n - 1);
      return tok ? [tok] : [];
    }

    // Find split indices near sharp bends or bottom cursive ligature valleys.
    const cuts = [0];
    let lastCutDist = 0;
    for (let i = 2; i < n - 2; i++) {
      const dist = cum[i] - lastCutDist;
      if (dist < minLen) continue;
      const ax = pts[i * 3] - pts[(i - 2) * 3], ay = pts[i * 3 + 1] - pts[(i - 2) * 3 + 1];
      const bx = pts[(i + 2) * 3] - pts[i * 3], by = pts[(i + 2) * 3 + 1] - pts[i * 3 + 1];
      const al = Math.hypot(ax, ay), bl = Math.hypot(bx, by);
      const sharp = al > 1e-4 && bl > 1e-4 && ((ax * bx + ay * by) / (al * bl)) < 0.25;
      const valley = pts[i * 3 + 1] >= pts[(i - 1) * 3 + 1] && pts[i * 3 + 1] > pts[(i + 1) * 3 + 1] && (pts[(i + 1) * 3] - pts[(i - 1) * 3]) > 0;
      if ((sharp || valley) || dist >= maxLen) {
        if (total - cum[i] >= minLen * 0.75) {
          cuts.push(i);
          lastCutDist = cum[i];
        }
      }
    }
    cuts.push(n - 1);

    const out = [];
    for (let c = 0; c < cuts.length - 1; c++) {
      const tok = resampleSlice(pts, cuts[c], cuts[c + 1]);
      if (tok) out.push(tok);
    }
    return out;
  }

  function tokenDistance(a, b) {
    // Reject mismatched start/end stroke directions immediately (fast & prevents mixing letters).
    if (a.t0[0] * b.t0[0] + a.t0[1] * b.t0[1] < 0.65) return Infinity;
    if (a.t1[0] * b.t1[0] + a.t1[1] * b.t1[1] < 0.65) return Infinity;
    let sum = 0;
    const na = a.norm, nb = b.norm;
    for (let i = 0; i < na.length; i += 2) {
      const dx = na[i] - nb[i], dy = na[i + 1] - nb[i + 1];
      sum += dx * dx + dy * dy;
    }
    return Math.sqrt(sum / (na.length / 2));
  }

  // Extract compact reusable personal tokens from a note's pages (can be cached
  // across notes so short 1-word notes still benefit from the user's own style).
  function extractTokenBank(pages, maxTokens = 400) {
    const bank = [];
    for (const p of pages || []) {
      const analysis = S.analyzePage(p);
      for (const ln of analysis.lines) {
        for (const f of ln.feats) {
          const toks = tokenizeStroke(f.stroke.pts, ln.geom.xHeight);
          for (const t of toks) {
            bank.push({ norm: t.norm, t0: t.t0, t1: t.t1 });
            if (bank.length >= maxTokens) return bank;
          }
        }
      }
    }
    return bank;
  }

  function applyTokenMeans(entries, externalBank, strength) {
    // entries: [{ pts, xHeight }] — mutated in place on entries[k].pts
    const allTokens = [];
    for (let ei = 0; ei < entries.length; ei++) {
      const toks = tokenizeStroke(entries[ei].pts, entries[ei].xHeight);
      for (const tok of toks) {
        tok.entryIdx = ei;
        allTokens.push(tok);
      }
    }
    const pool = allTokens.concat(Array.isArray(externalBank) ? externalBank : []);
    if (pool.length < 2) return 0;

    let matchesFound = 0;
    const alpha = clamp(strength * 0.30, 0.05, 0.32);
    const maxDist = 0.25;
    const sigma = 0.16;

    // Group tokens per entry so each stroke's pts gets cleanly blended.
    const byEntry = new Map();
    for (const tok of allTokens) {
      if (!byEntry.has(tok.entryIdx)) byEntry.set(tok.entryIdx, []);
      byEntry.get(tok.entryIdx).push(tok);
    }

    for (const [ei, toks] of byEntry) {
      const pts = entries[ei].pts;
      const next = pts.slice();
      for (const tok of toks) {
        const neighbors = [];
        for (let j = 0; j < pool.length; j++) {
          const cand = pool[j];
          if (cand === tok) continue;
          const d = tokenDistance(tok, cand);
          if (d < maxDist) neighbors.push({ cand, d });
        }
        if (!neighbors.length) continue;
        neighbors.sort((a, b) => a.d - b.d);
        const top = neighbors.slice(0, 5);
        matchesFound++;

        // Weighted average normalized shape (including self with weight 1.0).
        const meanNorm = new Float64Array(TOKEN_N * 2);
        let sw = 1.0;
        for (let k = 0; k < meanNorm.length; k++) meanNorm[k] = tok.norm[k];
        for (const { cand, d } of top) {
          const w = Math.exp(-Math.pow(d / sigma, 2));
          sw += w;
          for (let k = 0; k < meanNorm.length; k++) meanNorm[k] += w * cand.norm[k];
        }
        for (let k = 0; k < meanNorm.length; k++) meanNorm[k] /= sw;

        // Map meanNorm displacement back onto the original points of this slice,
        // with smooth sin^2 feathering at slice ends to guarantee C1 joins.
        const m = tok.i1 - tok.i0 + 1;
        const maxShift = tok.r * 0.18;
        for (let k = 1; k < m - 1; k++) {
          const frac = tok.total > 1e-6 ? tok.cum[k] / tok.total : 0;
          const u = frac * (TOKEN_N - 1);
          const lo = Math.floor(u), hi = Math.min(TOKEN_N - 1, lo + 1), t = u - lo;
          const ox = tok.norm[lo * 2] + (tok.norm[hi * 2] - tok.norm[lo * 2]) * t;
          const oy = tok.norm[lo * 2 + 1] + (tok.norm[hi * 2 + 1] - tok.norm[lo * 2 + 1]) * t;
          const tx = meanNorm[lo * 2] + (meanNorm[hi * 2] - meanNorm[lo * 2]) * t;
          const ty = meanNorm[lo * 2 + 1] + (meanNorm[hi * 2 + 1] - meanNorm[lo * 2 + 1]) * t;
          let dx = (tx - ox) * tok.r * alpha;
          let dy = (ty - oy) * tok.r * alpha;
          const mag = Math.hypot(dx, dy);
          if (mag > maxShift) { dx *= maxShift / mag; dy *= maxShift / mag; }
          // Feather ends smoothly over first/last 15% of slice length.
          const edge = Math.min(frac, 1 - frac);
          const env = edge < 0.15 ? Math.pow(Math.sin((edge / 0.15) * Math.PI * 0.5), 2) : 1;
          const idx = (tok.i0 + k) * 3;
          next[idx] = pts[idx] + dx * env;
          next[idx + 1] = pts[idx + 1] + dy * env;
        }
      }
      entries[ei].pts = next;
    }
    return matchesFound;
  }

  // ---- Main beautification pipeline ----
  function beautifyStrokes(strokes, opts = {}) {
    const presetVal = typeof opts.preset === 'string' && Object.hasOwn(PRESETS, opts.preset) ? PRESETS[opts.preset] : PRESETS.balanced;
    const strength = clamp(Number.isFinite(Number(opts.strength)) ? Number(opts.strength) : presetVal, 0, 1);
    const doStraighten = opts.straighten !== false;
    const doSlant = opts.slant !== false;
    const doScale = opts.scale !== false;
    const doFair = opts.fair !== false;
    const doTokenMeans = opts.tokenMeans !== false;
    const paper = opts.paper || 'blank';
    const layout = opts.layout || 'canvas';
    const pageIndex = opts.pageIndex || 0;
    const snapRuling = opts.snapRuling !== false && (paper === 'lines' || paper === 'grid' || paper === 'dots');

    const analysis = S.analyzeStrokes(strokes, {
      pageIndex,
      texts: opts.texts || [],
      treatAllAsWriting: !!opts.treatAllAsWriting,
    });

    const stats = {
      touched: 0,
      lines: analysis.lines.length,
      words: analysis.lines.reduce((n, l) => n + l.words.length, 0),
      drawingsSkipped: analysis.drawingCount + analysis.highlightCount,
      baselineRmsBefore: 0,
      baselineRmsAfter: 0,
      slantStdBefore: 0,
      slantStdAfter: 0,
      tokenMatches: 0,
    };

    if (!analysis.lines.length || strength <= 0) {
      return { changed: [], strokes: strokes.slice(), analysis, stats };
    }

    // Measure baseline & slant scatter BEFORE and AFTER on the exact same body-valley
    // set (excluding descenders relative to the fitted sloped baseline, not clipped
    // against a flat horizontal yRef which would hide sloped line ends before tidy!).
    const bodyValleyFilter = (ln, feat) => feat.valleys.filter(v => Math.abs(v.y - ln.geom.baselineAt(v.x)) < ln.geom.xHeight * 0.85);
    const measureScatter = (lineList, getPts) => {
      const baseRes = [];
      const slants = [];
      for (const ln of lineList) {
        const yRef = ln.geom.yBase;
        for (const f of ln.feats) {
          const origValleys = bodyValleyFilter(ln, f);
          const pts = getPts(f);
          const feat = S.extractFeatures({ ...f.stroke, pts }, f.index, pageIndex);
          const curValleys = pts === f.stroke.pts ? origValleys : feat.valleys.filter(v => {
            const dSlope = Math.abs(v.y - (yRef + (1 - strength) * (ln.geom.baselineAt(v.x) - yRef)));
            return dSlope < ln.geom.xHeight * 0.95;
          });
          for (const v of curValleys) baseRes.push(v.y - yRef);
          if (feat.downSlants.length >= 2) {
            const meanSl = feat.downSlants.reduce((s, x) => s + x.v * x.w, 0) / feat.downSlants.reduce((s, x) => s + x.w, 0);
            slants.push(meanSl);
          }
        }
      }
      const bRms = baseRes.length ? Math.sqrt(baseRes.reduce((s, d) => s + d * d, 0) / baseRes.length) : 0;
      let sStd = 0;
      if (slants.length >= 2) {
        const m = slants.reduce((s, v) => s + v, 0) / slants.length;
        sStd = Math.sqrt(slants.reduce((s, v) => s + (v - m) * (v - m), 0) / slants.length);
      }
      return { bRms, sStd };
    };

    const beforeMetrics = measureScatter(analysis.lines, f => f.stroke.pts);
    stats.baselineRmsBefore = Math.round(beforeMetrics.bRms * 100) / 100;
    stats.slantStdBefore = Math.round(beforeMetrics.sStd * 1800 / Math.PI) / 10;

    // 1. Compute target baseline yTarget for each line (with optional ruling snap
    //    and multi-line block spacing regularization).
    const rule = F.ruleOf(paper);
    const lineTargets = new Map();
    for (const blk of analysis.blocks) {
      const ys = blk.lines.map(ln => ln.geom.yBase);
      const targets = ys.slice();

      if (doStraighten && snapRuling && rule && rule.step > 0) {
        const usedRows = new Set();
        for (let i = 0; i < blk.lines.length; i++) {
          const row = Math.round((ys[i] - rule.first) / rule.step);
          const yRule = rule.first + row * rule.step;
          if (Math.abs(yRule - ys[i]) <= rule.step * 0.42 && !usedRows.has(row)) {
            usedRows.add(row);
            targets[i] = ys[i] + strength * 0.72 * (yRule - ys[i]);
          }
        }
      } else if (doScale && blk.lines.length >= 3) {
        // Gently even out irregular inter-line vertical gaps within a paragraph block.
        const gaps = [];
        for (let i = 1; i < ys.length; i++) gaps.push(ys[i] - ys[i - 1]);
        const medGap = median(gaps);
        if (medGap > 14) {
          const anchor0 = ys[0];
          for (let i = 1; i < ys.length; i++) {
            const ideal = anchor0 + i * medGap;
            const shift = clamp(ideal - ys[i], -medGap * 0.28, medGap * 0.28);
            targets[i] = ys[i] + strength * 0.35 * shift;
          }
        }
      }

      for (let i = 0; i < blk.lines.length; i++) {
        lineTargets.set(blk.lines[i].id, targets[i]);
      }
    }

    // 2. Build a continuous per-stroke coordinate warp W(x, y) -> [x', y']
    //    for every handwriting stroke in every word/line.
    const warpEntries = []; // { index, stroke, line, word, warp, pts, xHeight }
    for (const blk of analysis.blocks) {
      const targetSlant = clamp(blk.slantRad || 0, -0.45, 0.45);
      const blockWordHeights = [];
      for (const ln of blk.lines) {
        for (const w of ln.words) if (w.coreHeight >= 8) blockWordHeights.push(w.coreHeight);
      }
      const blockMedCoreH = blockWordHeights.length ? median(blockWordHeights) : 0;

      for (const ln of blk.lines) {
        const g = ln.geom;
        const yTarget = lineTargets.get(ln.id) ?? g.yBase;
        const lineWordHeights = ln.words.map(w => w.coreHeight).filter(h => h >= 8);
        const targetCoreH = lineWordHeights.length >= 2
          ? median(lineWordHeights)
          : (blockMedCoreH > 0 ? blockMedCoreH : g.xHeight);

        for (const word of ln.words) {
          const wCx = word.box.cx;
          // Word slant shear delta: only when word has reliable downstroke slant.
          const downCount = word.feats.reduce((c, f) => c + f.downSlants.length, 0);
          let shearDelta = 0;
          if (doSlant && downCount >= 2) {
            const rawShear = Math.tan(targetSlant) - Math.tan(word.slantRad);
            shearDelta = clamp(rawShear * strength * 0.75, -0.34, 0.34);
          }

          // Word isotropic x-height scale around (wCx, yTarget).
          let scaleFactor = 1;
          if (doScale && targetCoreH >= 8 && word.coreHeight >= 8 && (ln.words.length >= 2 || blk.lines.length >= 2)) {
            const ratio = clamp(targetCoreH / word.coreHeight, 0.80, 1.24);
            scaleFactor = 1 + (ratio - 1) * strength * 0.42;
          }

          const warpPoint = (x, y) => {
            let nx = x, ny = y;
            if (doStraighten) {
              const b = g.baselineAt(x);
              const locSlope = clamp(g.slopeAt(x), -0.36, 0.36);
              const h = b - y; // positive upward
              const alpha = strength * Math.atan(locSlope);
              nx = x - h * Math.sin(alpha);
              ny = y + strength * (yTarget - b);
            }
            if (shearDelta !== 0) {
              nx = nx + (yTarget - ny) * shearDelta;
            }
            if (scaleFactor !== 1) {
              nx = wCx + (nx - wCx) * scaleFactor;
              ny = yTarget + (ny - yTarget) * scaleFactor;
            }
            if (layout !== 'canvas') {
              nx = clamp(nx, 6, F.PAGE_W - 6);
              ny = clamp(ny, 6, F.PAGE_H - 6);
            }
            return [nx, ny];
          };

          for (const f of word.feats) {
            const p = f.stroke.pts;
            const warped = new Array(p.length);
            for (let i = 0; i < p.length; i += 3) {
              const [wx, wy] = warpPoint(p[i], p[i + 1]);
              warped[i] = wx;
              warped[i + 1] = wy;
              warped[i + 2] = p[i + 2];
            }
            warpEntries.push({
              index: f.index,
              stroke: f.stroke,
              line: ln,
              word,
              warpPoint,
              pts: warped,
              xHeight: g.xHeight,
            });
          }
        }
      }
    }

    // 3. Apply personal Token Means (Zitnick 2013) across the warped strokes.
    if (doTokenMeans && warpEntries.length >= 1) {
      stats.tokenMatches = applyTokenMeans(warpEntries, opts.tokenBank, strength);
    }

    // 4. Apply gentle corner-preserving micro-tremor fairing.
    if (doFair) {
      for (const e of warpEntries) {
        e.pts = fairPolyline(e.pts, strength);
      }
    }

    // 5. Build immutable output strokes, warping data-samples consistently so
    //    Fineliner/Fountain/Graphite stay at full sensor resolution.
    const nextStrokes = strokes.slice();
    const changed = [];
    const byIndex = new Map();
    const existingKeys = new Set(strokes.map(s => F.strokeKey(s, pageIndex)));

    for (const e of warpEntries) {
      const s = e.stroke;
      const pts = e.pts;

      // Measure max displacement; skip no-op strokes.
      let maxDelta = 0;
      for (let i = 0; i < pts.length; i += 3) {
        const d = Math.hypot(pts[i] - s.pts[i], pts[i + 1] - s.pts[i + 1]);
        if (d > maxDelta) maxDelta = d;
      }
      if (maxDelta < 0.08) continue;

      const out = {
        pts,
        w: s.w,
        t0: s.t0 || 0,
        dur: s.dur || 0,
        color: s.color || '',
        ...(s.pen ? { pen: s.pen } : {}),
        ...(s.brush ? { brush: { ...s.brush } } : {}),
      };

      // Consistently warp raw sensor samples (keeping pressure, ms, tilt, az, twist).
      if (s.samples && s.samples.length >= F.STRIDE) {
        const raw = s.samples;
        const ox0 = s.pts[0], oy0 = s.pts[1];
        const nx0 = pts[0], ny0 = pts[1];
        const nextSamples = raw.slice();
        const tiltDegDelta = doStraighten ? -Math.round(strength * Math.atan(e.line.geom.slope) * 180 / Math.PI) : 0;
        for (let j = 0; j < nextSamples.length; j += F.STRIDE) {
          const sx = ox0 + raw[j] / 10;
          const sy = oy0 + raw[j + 1] / 10;
          const [wx, wy] = e.warpPoint(sx, sy);
          nextSamples[j] = Math.round((wx - nx0) * 10);
          nextSamples[j + 1] = Math.round((wy - ny0) * 10);
          if (tiltDegDelta && nextSamples[j + 5] >= 0) {
            nextSamples[j + 5] = (nextSamples[j + 5] + tiltDegDelta + 360) % 360;
          }
        }
        if (F.validSamples(nextSamples)) out.samples = nextSamples;
      }

      // Guarantee unique strokeKey vs the replaced stroke (preserves set-sync invariant).
      let key = F.strokeKey(out, pageIndex);
      if (existingKeys.has(key)) {
        out.t0 = (out.t0 || Date.now()) + 1;
        while (existingKeys.has(F.strokeKey(out, pageIndex))) out.t0++;
        key = F.strokeKey(out, pageIndex);
      }
      existingKeys.add(key);

      nextStrokes[e.index] = out;
      changed.push({ index: e.index, from: s, to: out });
      byIndex.set(e.index, out);
    }

    stats.touched = changed.length;
    const afterMetrics = measureScatter(analysis.lines, f => (byIndex.get(f.index) || f.stroke).pts);
    stats.baselineRmsAfter = Math.round(afterMetrics.bRms * 100) / 100;
    stats.slantStdAfter = Math.round(afterMetrics.sStd * 1800 / Math.PI) / 10;

    return { changed, strokes: nextStrokes, analysis, stats };
  }

  function beautifyPage(page, opts = {}) {
    return beautifyStrokes((page && page.strokes) || [], { ...opts, texts: (page && page.texts) || [] });
  }

  return {
    PRESETS,
    beautifyStrokes,
    beautifyPage,
    extractTokenBank,
    fairPolyline,
  };
});
