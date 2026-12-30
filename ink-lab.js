'use strict';
// A scratch surface. Nothing here mutates the notebook, the undo stack or
// a favourite until the reader explicitly chooses one of those actions.
(function () {
  const F = window.InkFormat,
    M = window.InkMedia;
  if (!F || !M) return;
  const labels = {
    pressure: 'Sensitivity',
    flex: 'Width',
    depth: 'Darkness',
    opacity: 'Opacity',
    flow: 'Pigment',
    grain: 'Grain',
    smoothing: 'Stability',
    tilt: 'Tilt response',
    angle: 'Nib angle',
    taper: 'Taper',
    load: 'Brush load',
  };
  const degrees = (n) => `${Math.round(n)}°`;
  const pct = (n) => `${Math.round(100 * n)}%`;
  function copy(sl) {
    const brush = { ...sl.brush };
    delete brush.curve; // never copy a different device's calibration into a preset
    return { pen: sl.pen, size: sl.size, color: sl.color, brush };
  }
  function recipe(s) {
    const pen = F.penOf(s);
    return {
      pen: pen.id,
      size: pen.sizes.reduce((best, w, i) => (Math.abs(w - s.w) < Math.abs(pen.sizes[best] - s.w) ? i : best), 0),
      color: /^#[\da-f]{6}$/i.test(s.color) ? s.color : '',
      brush: { ...s.brush },
    };
  }
  function sample() {
    const s = { pen: 'graphite-hb', w: 7, color: '', pts: [], samples: [], t0: 1, dur: 1400 };
    for (let i = 0; i <= 160; i++) {
      const u = i / 160,
        x = 480 * u,
        y = -49 * Math.sin(3 * Math.PI * u),
        p = 0.06 + 0.64 * Math.sin(Math.PI * u) ** 2;
      s.pts.push(x, y, p);
      s.samples.push(
        Math.round(x * 10),
        Math.round(y * 10),
        Math.round(1000 * p),
        Math.round(s.dur * u),
        Math.round(57 * Math.sin(Math.PI * u)),
        70,
        -1
      );
    }
    return s;
  }
  function open({
    root,
    source,
    history,
    slot,
    paint,
    save,
    use,
    replace,
    close,
    nameOf,
    mono,
    forceEnabled = false,
    profile = null,
    calibrate,
  }) {
    const dialog = document.createElement('dialog');
    dialog.className = 'ink-lab';
    dialog.setAttribute('aria-labelledby', 'inkLabTitle');
    dialog.innerHTML = `<header><strong id="inkLabTitle">Pen lab</strong><span data-source></span><button type="button" data-close aria-label="Close pen lab">×</button></header>
      <div class="lab-body"><section class="lab-paper">
      <div class="lab-choices"><button type="button" data-back aria-label="Previous stroke">←</button><button type="button" data-next aria-label="Next stroke">→</button>
      <button type="button" data-example>Sample</button><button type="button" data-new>Draw a test</button></div>
      <figure><figcaption>Original <span data-original></span></figcaption><canvas data-before></canvas></figure>
      <figure><figcaption>Preview <span data-label></span></figcaption><canvas data-after aria-label="Draw a test stroke here"></canvas></figure>
      <div class="lab-transport"><button type="button" data-play>Replay</button><input type="range" min="0" max="1000" value="1000" data-time aria-label="Replay position"></div>
      <output data-sensors></output><small data-help>Draw in Preview to try another stroke. Tests stay off your note.</small>
      <section class="force-panel" hidden>
        <div class="force-title"><strong>Pressure response</strong><button type="button" data-calibrate>Calibrate</button></div>
        <div class="force-report"><svg viewBox="0 0 216 96" role="img" aria-label="Input pressure left to right, response bottom to top">
          <path class="force-grid" d="M8 6V88H208 M8 47H208 M108 6V88"/><path class="force-reference" d="M8 88L208 6"/>
          <path data-curve/><g data-anchors></g><circle data-dot r="4" cx="8" cy="88"/></svg>
          <div><strong data-force-label></strong><output data-force-live></output><small data-force-description></small></div>
        </div>
      </section>
      </section><section class="lab-tuning">
      <label>Instrument<select data-pen></select></label><div class="lab-size" role="group" aria-label="Size"></div>
      <label>Colour<span><input type="color" data-color aria-label="Custom colour"><button type="button" data-ink>Ink</button></span></label>
      <div data-sliders></div><small data-dynamic-hint>Width and darkness follow pressure separately. Set either to 0% to keep it steady.</small><div class="lab-choices"><button type="button" data-match>Match original</button><button type="button" data-reset>Reset</button></div>
      <div class="lab-save"><input type="text" data-name placeholder="Name this pen" maxlength="24" aria-label="Pen name"><button type="button" data-save>Save preset</button></div>
      </section></div>
      <section class="force-guide" hidden>
        <strong>Calibrate this device</strong>
        <p>Draw three separate lines with your stylus. Keep the same angle. Use a comfortable firm touch, never extra force.</p>
        <div class="force-steps"><span>1 · Light</span><span>2 · Normal</span><span>3 · Firm</span></div>
        <p data-prompt role="status"></p>
        <canvas data-pad aria-label="Pressure calibration pad"></canvas>
        <div data-result></div><div class="lab-choices"><button type="button" data-retry>Start over</button><button type="button" data-factory>Reset to default</button><button type="button" data-cancel>Cancel</button><button type="button" data-confirm disabled>Save calibration</button></div>
        <small>Applies to future pressure-sensitive strokes on this device. Existing drawings stay as they are.</small>
      </section>
      <footer><span role="status"></span><button type="button" data-replace>Apply to stroke</button><button type="button" data-use>Use this pen</button></footer>`;
    const el = (sel) => dialog.querySelector(sel),
      status = el('[role=status]');
    root.appendChild(dialog);
    const select = el('[data-pen]'),
      paper = el('[data-after]'),
      before = el('[data-before]'),
      time = el('[data-time]');
    for (const [family, ids] of Object.entries(F.FAMILIES)) {
      const group = document.createElement('optgroup');
      group.label = family;
      for (const id of ids) group.appendChild(new Option(F.PENS[id].label, id));
      select.appendChild(group);
    }
    let index = history.indexOf(source),
      original = source || sample(),
      draft = copy(slot),
      pointer = null;
    const panel = el('.force-panel'),
      guide = el('.force-guide'),
      pad = el('[data-pad]');
    const svgNS = 'http://www.w3.org/2000/svg';
    const kinds = ['lightest', 'normal', 'firm'];
    const noPressure = ['technical', 'highlighter'];
    let calibration = null,
      trial = null,
      padStroke = null,
      lastReading = 0,
      curveKey = '',
      lastPaint = -Infinity;
    function activeBrush() {
      const brush = { ...draft.brush };
      delete brush.curve;
      if (!forceEnabled) {
        delete brush.depth;
        return brush;
      }
      return F.forDevice(F.PENS[draft.pen], brush, profile);
    }
    function response(raw, live = false) {
      if (!forceEnabled) return;
      const sensitive = !noPressure.includes(draft.pen);
      const curve = calibration
        ? trial || profile || F.DEFAULT_FORCE
        : profile || (F.PENS[draft.pen].absolute ? F.DEFAULT_FORCE : null);
      panel.hidden = !sensitive && !calibration;
      if (panel.hidden) return;
      if (live && performance.now() - lastPaint < (mono ? 55 : 16)) return;
      lastPaint = performance.now();
      const sensitivity = calibration ? 1 : (draft.brush.pressure ?? 1);
      const key = JSON.stringify([curve, sensitivity, !!calibration, !!trial, draft.pen]);
      const evaluate = (x) => F.pressureAt(x, { curve, pressure: sensitivity });
      const y = (x) => 88 - 82 * evaluate(x);
      if (curveKey !== key) {
        curveKey = key;
        const path = Array.from(
          { length: 101 },
          (_, i) => `${i ? 'L' : 'M'}${8 + 2 * i} ${y(i / 100).toFixed(2)}`
        ).join('');
        el('[data-curve]').setAttribute('d', path);
        const anchors = el('[data-anchors]');
        anchors.replaceChildren();
        for (const x of curve || []) {
          const dot = document.createElementNS(svgNS, 'circle');
          dot.setAttribute('cx', 8 + 200 * x);
          dot.setAttribute('cy', y(x));
          dot.setAttribute('r', 2.5);
          anchors.appendChild(dot);
        }
        el('[data-force-label]').textContent = trial
          ? 'Preview calibration'
          : profile
            ? 'Personal curve'
            : curve
              ? 'Studio curve'
              : 'Writing response';
        el('[data-force-description]').textContent = curve ? 'Pen input → response' : 'Adjusted input → response';
      }
      lastReading = raw;
      const q = Math.max(0, Math.min(1, raw));
      const dot = el('[data-dot]');
      dot.setAttribute('cx', 8 + 200 * q);
      dot.setAttribute('cy', y(q));
      el('[data-force-live]').textContent = `${(q * 100).toFixed(1)}% → ${(evaluate(q) * 100).toFixed(1)}%`;
    }
    function calibrationStep(text = '') {
      const step = calibration.length;
      el('[data-confirm]').disabled = !trial;
      el('[data-prompt]').textContent =
        text || (trial ? 'Test the new curve below, then save or start over.' : `Draw your ${kinds[step]} line here.`);
      guide.querySelectorAll('.force-steps span').forEach((s, i) => {
        s.textContent = `${i + 1} · ${['Light', 'Normal', 'Firm'][i]}${i < step ? ' ' + (100 * calibration[i]).toFixed(1) + '%' : ''}`;
        s.setAttribute('aria-current', String(i === step));
      });
      response(lastReading);
    }
    function beginCalibration() {
      stop();
      waiting = false;
      calibration = [];
      trial = null;
      padStroke = null;
      guide.hidden = false;
      el('.lab-body').hidden = true;
      el('footer').hidden = true;
      el('[data-result]').appendChild(panel);
      el('[data-calibrate]').hidden = true;
      context(pad);
      calibrationStep();
      guide.scrollTop = 0;
    }
    function endCalibration(next, save) {
      if (save && !calibrate?.(next)) {
        calibrationStep('Could not save on this device. Your previous settings are unchanged.');
        return;
      }
      if (save) profile = next;
      calibration = null;
      trial = null;
      padStroke = null;
      guide.hidden = true;
      el('.lab-body').hidden = false;
      el('footer').hidden = false;
      el('.lab-paper').appendChild(panel);
      el('[data-calibrate]').hidden = false;
      changedSource(original, index);
      if (save) status.textContent = profile ? 'Calibration saved on this device.' : 'Default pressure restored.';
    }
    el('[data-calibrate]').onclick = el('[data-retry]').onclick = beginCalibration;
    el('[data-factory]').onclick = () => endCalibration(null, true);
    el('[data-confirm]').onclick = () => {
      if (trial) endCalibration(trial, true);
    };
    el('[data-cancel]').onclick = () => endCalibration(null, false);
    function samplePad(e) {
      const r = pad.getBoundingClientRect(),
        c = pad.getContext('2d'),
        rec = padStroke;
      const batch = e.getCoalescedEvents?.();
      for (const p of batch?.length ? batch : [e]) {
        if (!(p.pressure > 0 && p.pressure <= 1)) continue;
        const x = p.clientX - r.left,
          y = p.clientY - r.top;
        if (rec.x != null) {
          const step = Math.hypot(x - rec.x, y - rec.y);
          if (step < 0.35) continue;
          rec.length += step;
          const force = F.force(p.pressure, trial || profile || F.DEFAULT_FORCE);
          c.globalAlpha = 0.13 + 0.87 * force;
          c.lineWidth = 1 + 7 * force;
          c.lineCap = 'round';
          c.beginPath();
          c.moveTo(rec.x, rec.y);
          c.lineTo(x, y);
          c.stroke();
        }
        rec.values.push(p.pressure);
        rec.x = x;
        rec.y = y;
        response(p.pressure, true);
      }
    }
    pad.onpointerdown = (e) => {
      if (padStroke || !calibration) return;
      if (e.pointerType !== 'pen' || e.button !== 0) {
        calibrationStep('Use a pressure-sensitive stylus, not a finger or mouse.');
        return;
      }
      e.preventDefault();
      pad.setPointerCapture(e.pointerId);
      const c = context(pad);
      c.scale(pad.width / pad.clientWidth, pad.height / pad.clientHeight);
      c.strokeStyle = getComputedStyle(pad).color;
      padStroke = { id: e.pointerId, values: [], length: 0 };
      samplePad(e);
    };
    pad.onpointermove = (e) => {
      if (padStroke?.id === e.pointerId) samplePad(e);
    };
    pad.onlostpointercapture = pad.onpointercancel = (e) => {
      if (padStroke?.id === e.pointerId) padStroke = null;
    };
    pad.onpointerup = (e) => {
      if (padStroke?.id !== e.pointerId) return;
      const { values, length } = padStroke;
      padStroke = null;
      if (trial) {
        response(values.at(-1) ?? 0);
        return;
      }
      if (length < 36 || values.length < 10) {
        calibrationStep('Try a longer, slower line.');
        return;
      }
      const trim = Math.floor(values.length * 0.1),
        stable = values.slice(trim, values.length - trim).sort((a, b) => a - b);
      const median = Math.round(1000 * stable[stable.length >> 1]) / 1000;
      if (
        !median ||
        median > 0.995 - (2 - calibration.length) * 0.02 ||
        (calibration.length && median - calibration.at(-1) < 0.01999)
      ) {
        calibrationStep(
          `Measured ${(median * 100).toFixed(1)}%. Try again with distinct pressures, or restart lighter.`
        );
        return;
      }
      calibration.push(median);
      lastReading = median;
      if (calibration.length === 3) trial = calibration.slice();
      calibrationStep();
    };
    let frame = 0,
      animation = 0,
      closed = false,
      waiting = false;
    const finish = () => {
      if (closed) return;
      closed = true;
      cancelAnimationFrame(frame);
      cancelAnimationFrame(animation);
      observer.disconnect();
      dialog.remove();
      close();
    };
    function stop() {
      cancelAnimationFrame(animation);
      animation = 0;
      el('[data-play]').textContent = 'Replay';
    }
    function changedSource(next, idx = -1) {
      stop();
      time.value = 1000;
      original = next;
      index = idx;
      status.textContent = '';
      waiting = false;
      el('[data-help]').textContent = 'Draw in Preview to try another stroke. Tests stay off your note.';
      el('[data-new]').textContent = 'Draw a test';
      el('[data-play]').disabled = false;
      time.disabled = false;
      el('[data-source]').textContent =
        idx < 0 ? (next.t0 === 1 ? 'Sample' : 'Test stroke') : `Stroke ${idx + 1} of ${history.length}`;
      el('[data-back]').disabled = !history.length || idx === 0;
      el('[data-next]').disabled = idx < 0 || idx === history.length - 1;
      el('[data-replace]').disabled = idx < 0;
      el('[data-original]').textContent = F.penOf(next).label;
      controls();
    }
    function schedule() {
      if (!frame && !closed) frame = requestAnimationFrame(render);
    }
    function candidate() {
      const pen = F.PENS[draft.pen],
        raw = original.samples;
      let pts = original.pts;
      // Re-run the follower only if its control actually changed. Retain
      // the recorded coordinates and the original scale otherwise.
      if (raw && (draft.brush.smoothing ?? 0.5) !== (original.brush?.smoothing ?? 0.5)) {
        const data = [];
        for (let k = 0; k < raw.length; k += F.STRIDE)
          data.push(original.pts[0] + raw[k] / 10, original.pts[1] + raw[k + 1] / 10, raw[k + 2] / 1000);
        pts = F.settle(data, { follow: draft.brush.smoothing ?? 0.5 });
      }
      return {
        pts,
        pen: draft.pen,
        color: draft.color,
        w: pen.sizes[draft.size],
        brush: activeBrush(),
        samples: raw,
        t0: original.t0,
        dur: original.dur,
      };
    }
    function context(canvas) {
      const dpr = Math.min(2, window.devicePixelRatio || 1);
      const w = Math.max(1, Math.round(canvas.clientWidth * dpr)),
        h = Math.max(1, Math.round(canvas.clientHeight * dpr));
      if (canvas.width !== w) canvas.width = w;
      if (canvas.height !== h) canvas.height = h;
      const c = canvas.getContext('2d');
      c.resetTransform();
      c.clearRect(0, 0, w, h);
      return c;
    }
    function render() {
      frame = 0;
      if (closed || pointer || calibration) return;
      const next = candidate(),
        box = F.bounds(original),
        b = F.bounds(next);
      const pad = Math.max(6, F.strokePad(original), F.strokePad(next));
      const w = Math.max(box.x1, b.x1) - Math.min(box.x0, b.x0) + 2 * pad,
        h = Math.max(box.y1, b.y1) - Math.min(box.y0, b.y0) + 2 * pad;
      const x = (Math.max(box.x1, b.x1) + Math.min(box.x0, b.x0)) / 2,
        y = (Math.max(box.y1, b.y1) + Math.min(box.y0, b.y0)) / 2;
      const fraction = time.valueAsNumber / 1000,
        raw = original.samples;
      let k = 0;
      if (raw)
        while (k + F.STRIDE < raw.length && raw[k + F.STRIDE + 3] <= fraction * raw[raw.length - 4]) k += F.STRIDE;
      const readout = raw
        ? [
            `${raw[k + 3]} ms`,
            `${pct(raw[k + 2] / 1000)} pressure`,
            raw[k + 4] < 0 ? 'No tilt' : `${raw[k + 4]}° tilt`,
            raw[k + 5] < 0 ? '' : `${raw[k + 5]}° direction`,
          ]
        : ['No sensor samples · replay by point'];
      if (raw && k > 0) {
        const a = Math.max(0, k - 5 * F.STRIDE),
          ms = raw[k + 3] - raw[a + 3];
        if (ms > 0)
          readout.push(`${Math.round((100 * Math.hypot(raw[k] - raw[a], raw[k + 1] - raw[a + 1])) / ms)} units/s`);
      }
      const forceSample =
        raw && (profile || F.PENS[draft.pen].absolute)
          ? raw[k + 2] / 1000
          : original.pts[3 * Math.round(fraction * (original.pts.length / 3 - 1)) + 2];
      response(forceSample);
      el('[data-sensors]').textContent = readout.filter(Boolean).join('  ·  ');
      el('[data-label]').textContent = `${F.PENS[draft.pen].label} · ${nameOf(draft)}`;
      for (const [canvas, s] of [
        [before, original],
        [paper, next],
      ]) {
        const c = context(canvas),
          scale = Math.min(canvas.width / w, canvas.height / h, 8);
        if (waiting && canvas === paper) continue;
        c.setTransform(scale, 0, 0, scale, canvas.width / 2 - x * scale, canvas.height / 2 - y * scale);
        let visible = s;
        if (fraction < 1) {
          if (raw) {
            const coords = [];
            for (let j = 0; j <= k; j += F.STRIDE)
              coords.push(s.pts[0] + raw[j] / 10, s.pts[1] + raw[j + 1] / 10, raw[j + 2] / 1000);
            visible = {
              ...s,
              pts: F.settle(coords, { follow: s.brush?.smoothing ?? 0.5 }),
              samples: raw.slice(0, k + F.STRIDE),
            };
          } else visible = { ...s, pts: s.pts.slice(0, 3 * Math.max(1, Math.ceil((fraction * s.pts.length) / 3))) };
        }
        paint(c, visible);
      }
    }
    function controls() {
      select.value = draft.pen;
      const sizes = el('.lab-size');
      sizes.replaceChildren();
      F.PENS[draft.pen].sizes.forEach((w, i) => {
        const button = document.createElement('button');
        button.type = 'button';
        button.textContent = w;
        button.setAttribute('aria-pressed', String(i === draft.size));
        button.onclick = () => {
          draft.size = i;
          controls();
        };
        sizes.appendChild(button);
      });
      el('[data-color]').value = draft.color || '#000000';
      el('[data-ink]').textContent = draft.color ? 'Use ink' : 'Ink ✓';
      el('[data-dynamic-hint]').hidden = !forceEnabled || !M.controls(draft.pen).depth;
      const sliders = el('[data-sliders]');
      sliders.replaceChildren();
      for (const [key, defaultValue] of Object.entries(M.controls(draft.pen))) {
        if (key === 'smoothing' && !original.samples) continue;
        if (key === 'depth' && !forceEnabled) continue;
        const label = document.createElement('label'),
          input = document.createElement('input'),
          out = document.createElement('output');
        label.textContent = labels[key];
        if (key === 'depth' || key === 'flex') {
          input.setAttribute(
            'aria-label',
            key === 'depth' ? 'Pressure effect on darkness' : 'Pressure effect on width'
          );
        }
        if (key === 'flex' || key === 'depth')
          label.title = '0%: independent of pressure · 100%: natural response · 200%: strongest contrast';
        input.type = 'range';
        input.dataset.control = key;
        const [min, max] = F.BRUSH_RANGES[key];
        input.min = min;
        input.max = max;
        input.step = key === 'angle' ? 1 : 0.05;
        const value = draft.brush[key] ?? defaultValue;
        input.value = key === 'smoothing' ? 1.2 - value : value;
        const display = () => {
          out.value = key === 'angle' ? degrees(input.valueAsNumber) : pct(input.valueAsNumber);
        };
        input.oninput = () => {
          draft.brush[key] = key === 'smoothing' ? +(1.2 - input.valueAsNumber).toFixed(2) : input.valueAsNumber;
          display();
          schedule();
        };
        display();
        label.append(input, out);
        sliders.appendChild(label);
      }
      schedule();
    }
    function play() {
      if (animation) {
        stop();
        return;
      }
      if (time.valueAsNumber === 1000) time.value = 0;
      const ms = Math.max(600, Math.min(12000, original.dur || 1600));
      const start = performance.now() - (ms * time.valueAsNumber) / 1000;
      let last = 0;
      const tick = (now) => {
        if (closed) return;
        if (now - last >= (mono ? 80 : 30) || now >= start + ms) {
          last = now;
          time.value = Math.min(1000, (1000 * (now - start)) / ms);
          schedule();
        }
        if (now < start + ms) animation = requestAnimationFrame(tick);
        else stop();
      };
      el('[data-play]').textContent = 'Pause';
      animation = requestAnimationFrame(tick);
    }
    function collect(event) {
      const rec = pointer,
        bounds = paper.getBoundingClientRect(),
        c = paper.getContext('2d');
      const list = event.getCoalescedEvents?.();
      for (const e of list?.length ? list : [event]) {
        const x = e.clientX - bounds.left,
          y = e.clientY - bounds.top;
        if (rec.pts.length && Math.hypot(x - rec.x, y - rec.y) < 0.35) continue;
        const q = e.pointerType === 'pen' && e.pressure ? e.pressure : 0.5;
        const tx = Math.tan(((e.tiltX || 0) * Math.PI) / 180),
          ty = Math.tan(((e.tiltY || 0) * Math.PI) / 180);
        const tilt = tx || ty ? Math.round((Math.atan(Math.hypot(tx, ty)) * 180) / Math.PI) : -1;
        const dir = tilt < 0 ? -1 : (360 + Math.round((Math.atan2(ty, tx) * 180) / Math.PI)) % 360;
        const angle = Math.atan2(y - rec.y, x - rec.x) || 0;
        if (!rec.pts.length) {
          rec.x = x;
          rec.y = y;
        }
        rec.pts.push(x, y, q);
        rec.samples.push(
          Math.round((x - rec.pts[0]) * 10),
          Math.round((y - rec.pts[1]) * 10),
          Math.round(q * 1000),
          Math.max(0, Math.round(e.timeStamp - rec.start)),
          tilt,
          dir,
          e.twist || -1
        );
        const pen = F.PENS[draft.pen];
        const brush = activeBrush();
        response(q, true);
        c.globalAlpha = M.wet(pen, q, brush, tilt) * (brush.opacity ?? 1);
        c.lineWidth = Math.max(0.5, pen.sizes[draft.size] * F.nib(pen, q, angle, brush, tilt, dir));
        c.lineCap = 'round';
        c.strokeStyle = draft.color || getComputedStyle(paper).color;
        c.beginPath();
        c.moveTo(rec.x, rec.y);
        c.lineTo(x, y);
        c.stroke();
        rec.x = x;
        rec.y = y;
      }
    }
    paper.onpointerdown = (e) => {
      if (pointer || e.button !== 0 || (e.pointerType === 'touch' && e.width > 38)) return;
      e.preventDefault();
      stop();
      paper.setPointerCapture(e.pointerId);
      const c = context(paper);
      c.scale(paper.width / paper.clientWidth, paper.height / paper.clientHeight);
      pointer = { id: e.pointerId, start: e.timeStamp, pts: [], samples: [] };
      collect(e);
    };
    paper.onpointermove = (e) => {
      if (pointer?.id === e.pointerId) collect(e);
    };
    paper.onpointerup = (e) => {
      if (pointer?.id !== e.pointerId) return;
      const s = pointer;
      pointer = null;
      if (!F.validSamples(s.samples)) {
        schedule();
        return;
      }
      changedSource({
        pts: F.settle(s.pts, { follow: draft.brush.smoothing ?? 0.5 }),
        samples: s.samples,
        t0: Date.now(),
        dur: s.samples.at(-4),
        pen: draft.pen,
        w: F.PENS[draft.pen].sizes[draft.size],
        color: draft.color,
        brush: activeBrush(),
      });
    };
    paper.onlostpointercapture = paper.onpointercancel = (e) => {
      if (pointer?.id === e.pointerId) {
        pointer = null;
        schedule();
      }
    };
    select.onchange = () => {
      draft.pen = select.value;
      draft.brush = {};
      controls();
    };
    el('[data-back]').onclick = () => {
      const i = index < 0 ? history.length - 1 : index - 1;
      changedSource(history[i], i);
    };
    el('[data-next]').onclick = () => changedSource(history[index + 1], index + 1);
    el('[data-example]').onclick = () => changedSource(sample());
    el('[data-new]').onclick = () => {
      if (waiting) return changedSource(original, index);
      stop();
      waiting = true;
      context(paper);
      el('[data-new]').textContent = 'Cancel test';
      el('[data-replace]').disabled = true;
      el('[data-play]').disabled = true;
      time.disabled = true;
      el('[data-help]').textContent = 'Draw directly in the lower preview. This test will not change the note.';
    };
    el('[data-play]').onclick = play;
    time.oninput = () => {
      stop();
      schedule();
    };
    el('[data-color]').oninput = (e) => {
      draft.color = e.target.value;
      el('[data-ink]').textContent = 'Use ink';
      schedule();
    };
    el('[data-ink]').onclick = () => {
      draft.color = '';
      controls();
    };
    el('[data-match]').onclick = () => {
      draft = recipe(original);
      controls();
    };
    el('[data-reset]').onclick = () => {
      draft = copy(slot);
      controls();
    };
    el('[data-save]').onclick = () => {
      const field = el('[data-name]'),
        name = field.value.trim();
      if (!name) return field.focus();
      status.textContent = save(name, copy(draft))
        ? 'Saved on this device'
        : 'Could not save. Check the name and preset limit.';
    };
    el('[data-use]').onclick = () => {
      finish();
      use(copy(draft));
    };
    el('[data-replace]').onclick = () => {
      if (index < 0) return;
      if (!replace(original, candidate())) {
        status.textContent = 'That stroke changed. Reopen the lab.';
        return;
      }
      finish();
    };
    el('[data-close]').onclick = finish;
    dialog.oncancel = (e) => {
      if (calibration) {
        e.preventDefault();
        endCalibration(null, false);
      } else finish();
    };
    dialog.addEventListener('keydown', (e) => e.stopPropagation());
    const observer = new ResizeObserver(schedule);
    dialog.showModal();
    observer.observe(paper);
    changedSource(original, index);
    return finish;
  }
  window.InkLab = { open };
})();
