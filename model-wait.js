'use strict';
// model-wait.js — each model call Pi makes, watched from the request to its
// first word, and asked again on request while no word has come.
//
// Why (2026-11-16): a provider can accept a request, then send nothing but
// keep-alive pings. Pi drops the pings, so the run shows no sign of life
// while it waits: one Anthropic call sent 16 pings over 8 minutes 20 seconds
// and never a word; the same question asked again answered in 8 seconds.
// Over the week before, 10,651 calls that did answer had their first word
// within 83 seconds (99% within 15 s).
//
// A call can be asked again only before its first word. Nothing has
// happened yet then: no thinking, no tool call. The cut call ends as a
// provider error whose text Pi classes as retryable ("timed out"), so Pi's
// own automatic retry asks again in the same run. The failed attempt stays
// in the session file and is left out of what the model reads (Pi's retry
// does that), so the question is not sent twice.
//
// The wrapper keeps Pi's stream contract: async iteration plus result(),
// each usable without the other.

const CONTENT_EVENTS = new Set(['text_start', 'text_delta', 'text_end', 'thinking_start', 'thinking_delta', 'thinking_end',
  'toolcall_start', 'toolcall_delta', 'toolcall_end']);

function waitLabel(ms) {
  const s = Math.max(0, Math.round(ms / 1000));
  return s < 60 ? s + ' s' : Math.floor(s / 60) + ' min' + (s % 60 ? ' ' + (s % 60) + ' s' : '');
}

// The error message Pi records for a call asked again. "timed out" is what
// makes Pi's retry classifier (pi-ai utils/retry.js) treat it as transient.
function askedAgainMessage(waitedMs) {
  return 'timed out: no word from the model ' + waitLabel(waitedMs) + ' after the request; asked again';
}

function emptyAssistant(model) {
  return { role: 'assistant', content: [], api: model?.api, provider: model?.provider, model: model?.id,
    usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
    stopReason: 'error', timestamp: Date.now() };
}

// What Pi reads: events in order (one reader), and result().
function outputStream() {
  const queue = [], readers = [];
  let ended = false, settle;
  const final = new Promise(resolve => { settle = resolve; });
  return {
    push(event) {
      const reader = readers.shift();
      if (reader) reader({ value: event, done: false }); else queue.push(event);
    },
    end() {
      ended = true;
      while (readers.length) readers.shift()({ value: undefined, done: true });
    },
    settle: message => settle(message),
    stream: {
      [Symbol.asyncIterator]() {
        return {
          next: () => queue.length ? Promise.resolve({ value: queue.shift(), done: false })
            : ended ? Promise.resolve({ value: undefined, done: true })
            : new Promise(resolve => readers.push(resolve)),
          return: () => Promise.resolve({ value: undefined, done: true }),
        };
      },
      result: () => final,
    },
  };
}

function createModelWait({ now = Date.now } = {}) {
  const waiting = new Set(); // calls sent, no word yet, not cut

  // The wrapper reads the provider's stream itself, whoever listens: Pi's
  // turns iterate the events, but compaction and summaries only await
  // result() (pi compaction.js completeSummarization), and must not hang.
  function watch(inner, call, model, cutInner) {
    const out = outputStream();
    let cut;
    const cutSignal = new Promise(resolve => { cut = resolve; });
    let partial = null;
    const failed = text => ({ ...(partial || emptyAssistant(model)), content: [], stopReason: 'error', errorMessage: text });
    call.cut = () => {
      if (call.started || call.cutAt) return false;
      call.cutAt = now();
      waiting.delete(call);
      cut();
      return true;
    };
    (async () => {
      const it = inner[Symbol.asyncIterator]();
      try {
        for (;;) {
          const step = call.started ? await it.next()
            : await Promise.race([it.next(), cutSignal.then(() => ({ cut: true }))]);
          if (step.cut) {
            // Close the provider's request; whatever it sends after is not read.
            try { cutInner(); } catch {}
            const message = failed(askedAgainMessage(call.cutAt - call.startedAt));
            out.settle(message);
            out.push({ type: 'error', reason: 'error', error: message });
            return;
          }
          if (step.done) {
            Promise.resolve(inner.result()).then(out.settle, () => {});
            return;
          }
          const event = step.value;
          if (event && event.partial) partial = event.partial;
          if (event && !call.started && CONTENT_EVENTS.has(event.type)) { call.started = true; waiting.delete(call); }
          if (event && event.type === 'done') out.settle(event.message);
          if (event && event.type === 'error') out.settle(event.error);
          out.push(event);
        }
      } catch (error) {
        const message = failed(String(error && error.message || error));
        out.settle(message);
        out.push({ type: 'error', reason: 'error', error: message });
      } finally {
        waiting.delete(call);
        out.end();
      }
    })();
    return out.stream;
  }

  // Wrap a Pi stream function (agent.streamFunction). Idempotent.
  function wrap(streamFn) {
    if (typeof streamFn !== 'function' || streamFn.chatteringModelWait) return streamFn;
    const wrapped = async (model, context, options) => {
      const own = new AbortController();
      const outer = options && options.signal;
      const signal = outer ? AbortSignal.any([outer, own.signal]) : own.signal;
      const call = { startedAt: now(), started: false, cutAt: 0, cut: null };
      const inner = await streamFn(model, context, { ...(options || {}), signal });
      if (outer && outer.aborted) return inner;
      const stream = watch(inner, call, model, () => own.abort(new Error('asked again')));
      waiting.add(call);
      return stream;
    };
    wrapped.chatteringModelWait = true;
    return wrapped;
  }

  // Ask again every call still waiting for its first word. Returns how many
  // were asked again and the longest wait, or null when none was waiting
  // (the answer may have started meanwhile).
  function askAgain() {
    let asked = 0, longest = 0;
    for (const call of [...waiting]) {
      const waited = now() - call.startedAt;
      if (call.cut()) { asked++; longest = Math.max(longest, waited); }
    }
    return asked ? { asked, waitedMs: longest } : null;
  }

  // The oldest call still waiting, or null.
  function oldest() {
    let first = null;
    for (const call of waiting) if (!first || call.startedAt < first.startedAt) first = call;
    return first ? { since: first.startedAt, waitedMs: now() - first.startedAt } : null;
  }

  return { wrap, askAgain, oldest };
}

module.exports = { createModelWait, askedAgainMessage, waitLabel, CONTENT_EVENTS };
