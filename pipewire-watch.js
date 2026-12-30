'use strict';
// pipewire-watch.js — PipeWire audio graph & Wayland window call detector
// (design/117). Built for DGX Spark (PipeWire + niri + Chromium) and Linux
// desktops (Hyprland / Sway / PipeWire).
//
// `parsePipeWireDump` and `classifyCallState` are pure and unit-tested without
// a live audio daemon.

const { execFile } = require('child_process');
const fs = require('fs');
const path = require('path');

const OWN_NODE_PREFIX = 'chattering-meeting-';

const BROWSER_RE = /\b(chromium|google[- ]?chrome|chrome|brave|firefox|librewolf|vivaldi|edge|zen|opera)\b/i;
const NATIVE_CALL_APP_RE = /\b(zoom|slack|discord|teams|ms-teams|tuple|webex|element|signal|telegram|skype|meet|jitsi|around|pop|messenger|whatsapp|caprine)\b/i;
const INTERNAL_FILTER_NODE_RE = /^(spark_input\.|effect_input\.|filter_chain\.)/i;

// Window patterns are split into two tiers:
//   - kind: 'call' — dedicated meeting / call windows (Meet, Zoom, Slack Huddle,
//     Messenger call popups, etc.) that imply an active call when browser mic opens.
//   - kind: 'chat' — dual-purpose text-chat + call apps (Messenger, WhatsApp,
//     Slack channels, Discord, Teams) that stay open all day for messaging.
//     These only pre-buffer in RAM until real remote call speech arrives on
//     system audio, so dictating a text reply never creates a bogus meeting.
const CALL_WINDOW_PATTERNS = [
  { app: 'Google Meet', kind: 'call', re: /\bgoogle\s+meet\b|\bmeet\s*[–—\-]\s*[a-z]{3}-[a-z]{4}-[a-z]{3}\b/i },
  { app: 'Zoom', kind: 'call', re: /\bzoom(\s+(workplace|meeting|web|call))?\b/i },
  { app: 'Slack Huddle', kind: 'call', re: /\bhuddle\b.*\bslack\b|\bslack\b.*\bhuddle\b|^huddle\s*[|–—\-]/i },
  { app: 'Messenger', kind: 'call', re: /\b(facebook|messenger)\s+(call|video\s+chat|audio\s+call)\b|\b(video|audio)\s+call\b.*\b(messenger|facebook)\b|\bmessenger\b.*\bcall\b|\bcall\b.*\bmessenger\b/i },
  { app: 'FaceTime', kind: 'call', re: /\bfacetime\b/i },
  { app: 'Tuple', kind: 'call', re: /\btuple\b/i },
  { app: 'Gather', kind: 'call', re: /\bgather\b.*\b(town|office|room)\b/i },
  { app: 'Whereby', kind: 'call', re: /\bwhereby\b/i },
  { app: 'Jitsi', kind: 'call', re: /\bjitsi\s+meet\b/i },
  { app: 'Cal.com', kind: 'call', re: /\bcal\.com\b.*\bvideo\b/i },
  { app: 'Messenger', kind: 'chat', re: /\bmessenger\b/i },
  { app: 'WhatsApp', kind: 'chat', re: /\bwhatsapp\b/i },
  { app: 'Slack', kind: 'chat', re: /\bslack\s*[|–—\-]/i },
  { app: 'Microsoft Teams', kind: 'chat', re: /\bmicrosoft\s+teams\b|\bteams\s*[|–—\-]/i },
  { app: 'Discord', kind: 'chat', re: /\bdiscord\b/i },
];

const CHATTERING_WIN_RE = /\bchattering\b/i;

function runCmd(file, args, timeout = 3000, env) {
  return new Promise((resolve, reject) => {
    const opts = { timeout, maxBuffer: 16 * 1024 * 1024, encoding: 'utf8' };
    if (env) opts.env = env;
    execFile(file, args, opts, (err, stdout) => {
      if (err) return reject(err);
      resolve(stdout);
    });
  });
}

function discoverNiriSocket(env = process.env) {
  if (env.NIRI_SOCKET) return env.NIRI_SOCKET;
  const rt = env.XDG_RUNTIME_DIR || (typeof process.getuid === 'function' ? `/run/user/${process.getuid()}` : '');
  if (!rt) return null;
  try {
    const entries = fs.readdirSync(rt).filter(n => /^niri\..*\.sock$/.test(n));
    if (!entries.length) return null;
    entries.sort((a, b) => {
      try { return fs.statSync(path.join(rt, b)).mtimeMs - fs.statSync(path.join(rt, a)).mtimeMs; }
      catch { return 0; }
    });
    return path.join(rt, entries[0]);
  } catch { return null; }
}

/**
 * Parse the JSON array emitted by `pw-dump` into default audio devices,
 * active input/output streams, and linked targets.
 */
function parsePipeWireDump(objs) {
  const list = Array.isArray(objs) ? objs : [];
  const sinks = new Map();     // id -> node
  const sources = new Map();   // id -> node
  const inputs = [];           // Stream/Input/Audio
  const outputs = [];          // Stream/Output/Audio
  const links = [];            // { outNode, inNode }
  let defaultSinkName = null;
  let defaultSourceName = null;
  let configuredSinkName = null;
  let configuredSourceName = null;

  for (const o of list) {
    if (!o || typeof o !== 'object') continue;
    const type = String(o.type || '');
    const props = (o.info && o.info.props) || o.props || {};

    if (type === 'PipeWire:Interface:Metadata' && props['metadata.name'] === 'default') {
      for (const m of (Array.isArray(o.metadata) ? o.metadata : [])) {
        if (!m || !m.value) continue;
        const name = typeof m.value === 'object' ? m.value.name : null;
        if (!name) continue;
        if (m.key === 'default.audio.sink') defaultSinkName = name;
        else if (m.key === 'default.audio.source') defaultSourceName = name;
        else if (m.key === 'default.configured.audio.sink') configuredSinkName = name;
        else if (m.key === 'default.configured.audio.source') configuredSourceName = name;
      }
      continue;
    }

    if (type === 'PipeWire:Interface:Link' && o.info) {
      links.push({
        outNode: o.info['output-node-id'],
        inNode: o.info['input-node-id'],
        state: o.info.state,
      });
      continue;
    }

    if (type !== 'PipeWire:Interface:Node') continue;
    const mc = String(props['media.class'] || '');
    const state = String((o.info && o.info.state) || '');
    const node = {
      id: o.id,
      serial: props['object.serial'] || o.id,
      mediaClass: mc,
      state,
      name: String(props['node.name'] || ''),
      desc: String(props['node.description'] || props['node.nick'] || props['node.name'] || ''),
      app: String(props['application.name'] || ''),
      binary: String(props['application.process.binary'] || ''),
      pid: Number(props['application.process.id']) || null,
      mediaName: String(props['media.name'] || ''),
      captureSink: props['stream.capture.sink'] === true || props['stream.capture.sink'] === 'true',
    };

    if (mc === 'Audio/Sink') sinks.set(o.id, node);
    else if (mc === 'Audio/Source') sources.set(o.id, node);
    else if (mc === 'Stream/Input/Audio') inputs.push(node);
    else if (mc === 'Stream/Output/Audio') outputs.push(node);
  }

  // Attach linked source/sink IDs onto streams so we follow the exact device Chromium uses
  for (const inp of inputs) {
    const lk = links.find(l => l.inNode === inp.id && sources.has(l.outNode));
    if (lk) inp.targetSource = sources.get(lk.outNode).name;
  }
  for (const out of outputs) {
    const lk = links.find(l => l.outNode === out.id && sinks.has(l.inNode));
    if (lk) out.targetSink = sinks.get(lk.inNode).name;
  }

  const sinkArr = [...sinks.values()];
  const sourceArr = [...sources.values()];
  const pickByName = (arr, ...names) => {
    for (const n of names) {
      if (!n) continue;
      const hit = arr.find(x => x.name === n);
      if (hit) return hit;
    }
    return arr.find(x => x.state === 'running') || arr[0] || null;
  };

  return {
    sinks: sinkArr,
    sources: sourceArr,
    defaultSink: pickByName(sinkArr, defaultSinkName, configuredSinkName),
    defaultSource: pickByName(sourceArr, defaultSourceName, configuredSourceName),
    inputs,
    outputs,
  };
}

function isOwnNode(node) {
  if (!node) return false;
  if (String(node.name || '').startsWith(OWN_NODE_PREFIX) || /chattering meeting/i.test(String(node.mediaName || ''))) {
    return true;
  }
  // PipeWire filter-chain plumbing (e.g. spark_input.kraken_voice) has no client
  // app/binary and mirrors whatever real app opened the virtual mic source.
  if (!node.app && !node.binary && INTERNAL_FILTER_NODE_RE.test(String(node.name || ''))) {
    return true;
  }
  return false;
}

function matchCallWindow(windows) {
  let best = null;
  for (const w of (Array.isArray(windows) ? windows : [])) {
    const title = String((w && w.title) || '').trim();
    const appId = String((w && (w.app_id || w.class)) || '').trim();
    if (!title && !appId) continue;
    // Skip Chattering's own window even if a conversation title mentions "Zoom" or "Google Meet"!
    if (CHATTERING_WIN_RE.test(title) && !/\b(meet\.google\.com|zoom\.us)\b/i.test(title)) continue;
    const focused = !!(w && (w.is_focused === true || w.focused === true));
    for (const pat of CALL_WINDOW_PATTERNS) {
      if (pat.re.test(title) || pat.re.test(appId)) {
        const cand = { app: pat.app, kind: pat.kind || 'call', title, appId, focused };
        if (!best) {
          best = cand;
        } else {
          const candRank = (cand.kind === 'call' ? 2 : 0) + (cand.focused ? 1 : 0);
          const bestRank = (best.kind === 'call' ? 2 : 0) + (best.focused ? 1 : 0);
          if (candRank > bestRank) best = cand;
        }
        break;
      }
    }
  }
  return best;
}

function isChatteringFocused(windows) {
  const list = Array.isArray(windows) ? windows : [];
  const focused = list.find(w => w && (w.is_focused === true || w.focused === true));
  if (!focused) return false;
  const title = String(focused.title || '').trim();
  const appId = String(focused.app_id || focused.class || '').trim();
  return CHATTERING_WIN_RE.test(title) || /chattering/i.test(appId);
}

/**
 * Decide whether the person is currently in a call / meeting.
 *
 * Returns:
 *   {
 *     state: 'in-call' | 'prebuffer' | 'idle',
 *     reason: string,
 *     sourceApp: string | null,
 *     windowTitle: string | null,
 *     micTarget: string | null,     // PipeWire source name to capture
 *     sinkTarget: string | null,    // PipeWire sink name to monitor
 *     activeInputs: [...],
 *     activeOutputs: [...],
 *   }
 */
function classifyCallState(graph, { windows = [], systemSpeechActive = false, chatteringVoiceActive = false } = {}) {
  const g = graph || { inputs: [], outputs: [], defaultSink: null, defaultSource: null };
  const activeInputs = (g.inputs || []).filter(n => !isOwnNode(n) && !n.captureSink && n.state === 'running');
  const activeOutputs = (g.outputs || []).filter(n => !isOwnNode(n) && n.state === 'running');

  const callWin = matchCallWindow(windows);
  const chatteringFocused = isChatteringFocused(windows);
  const micTarget = (activeInputs[0] && activeInputs[0].targetSource) || (g.defaultSource && g.defaultSource.name) || null;
  const sinkTarget = (activeOutputs[0] && activeOutputs[0].targetSink) || (g.defaultSink && g.defaultSink.name) || null;

  if (!activeInputs.length) {
    return {
      state: 'idle',
      reason: 'no active microphone capture stream',
      sourceApp: null,
      windowTitle: callWin ? callWin.title : null,
      micTarget,
      sinkTarget,
      activeInputs,
      activeOutputs,
    };
  }

  // Case 1: Native conferencing app (Zoom desktop, Slack desktop, Discord, Teams, Tuple…)
  const nativeIn = activeInputs.find(n => NATIVE_CALL_APP_RE.test(n.app) || NATIVE_CALL_APP_RE.test(n.binary) || NATIVE_CALL_APP_RE.test(n.name));
  if (nativeIn) {
    const app = callWin ? callWin.app : (nativeIn.app || nativeIn.binary || 'Call');
    return {
      state: 'in-call',
      reason: `native call app recording mic (${app})`,
      sourceApp: app,
      windowTitle: callWin ? callWin.title : app,
      micTarget: nativeIn.targetSource || micTarget,
      sinkTarget: (activeOutputs.find(o => o.pid === nativeIn.pid)?.targetSink) || sinkTarget,
      activeInputs,
      activeOutputs,
    };
  }

  // Case 2: Browser mic open (Chromium / Chrome / Firefox — Zoom Web, Google Meet, Slack Huddle, Messenger!)
  const browserIn = activeInputs.find(n => BROWSER_RE.test(n.app) || BROWSER_RE.test(n.binary) || BROWSER_RE.test(n.name));
  if (browserIn) {
    const browserOut = activeOutputs.find(n => BROWSER_RE.test(n.app) || BROWSER_RE.test(n.binary) || BROWSER_RE.test(n.name));
    const chosenMic = browserIn.targetSource || micTarget;
    const chosenSink = (browserOut && browserOut.targetSink) || sinkTarget;

    // 2a: Chattering's own Frog voice / dictation / TTS runs inside the same
    //     Chromium process as web apps. Check this FIRST so an open Messenger/Slack
    //     or idle Meet tab never hijacks Chattering dictation as a meeting!
    //     Only an explicit call window with active remote speech overrides this.
    if (chatteringVoiceActive) {
      if (callWin && callWin.kind === 'call' && browserOut && systemSpeechActive) {
        return {
          state: 'in-call',
          reason: `active ${callWin.app} call with remote speech`,
          sourceApp: callWin.app,
          windowTitle: callWin.title,
          micTarget: chosenMic,
          sinkTarget: chosenSink,
          isBrowser: true,
          activeInputs,
          activeOutputs,
        };
      }
      return {
        state: 'idle',
        reason: 'Chattering voice/dictation active in browser (not a meeting)',
        sourceApp: null,
        windowTitle: null,
        micTarget: chosenMic,
        sinkTarget: chosenSink,
        isBrowser: true,
        activeInputs,
        activeOutputs,
      };
    }

    // 2b: Dedicated call window (Google Meet, Zoom, Slack Huddle, Messenger Call popup)
    if (callWin && callWin.kind === 'call') {
      // If Chattering is focused and there is zero browser playback at all,
      // the call tab is likely an old lobby/ended tab while dictating in Chattering.
      if (chatteringFocused && !browserOut) {
        return {
          state: 'idle',
          reason: 'Chattering focused with no call playback (idle call tab)',
          sourceApp: null,
          windowTitle: null,
          micTarget: chosenMic,
          sinkTarget: chosenSink,
          isBrowser: true,
          activeInputs,
          activeOutputs,
        };
      }
      return {
        state: 'in-call',
        reason: `browser mic active with ${callWin.app} window`,
        sourceApp: callWin.app,
        windowTitle: callWin.title,
        micTarget: chosenMic,
        sinkTarget: chosenSink,
        isBrowser: true,
        activeInputs,
        activeOutputs,
      };
    }

    // 2c: Chattering focused with no dedicated call window (e.g. Messenger text-chat
    //     tab open in another window while dictating in Chattering) -> stay idle!
    if (chatteringFocused) {
      return {
        state: 'idle',
        reason: 'Chattering window focused with no dedicated call window (likely dictation/Frog)',
        sourceApp: null,
        windowTitle: null,
        micTarget: chosenMic,
        sinkTarget: chosenSink,
        isBrowser: true,
        activeInputs,
        activeOutputs,
      };
    }

    // 2d: Browser mic + browser playback + real remote speech on system output
    //     Covers BOTH dual-purpose chat apps (Messenger, WhatsApp, Slack, Discord)
    //     when an actual call starts inside the chat tab AND backgrounded Meet/Zoom tabs!
    if (browserOut && systemSpeechActive) {
      return {
        state: 'in-call',
        reason: callWin
          ? `browser mic + remote call speech detected in ${callWin.app}`
          : 'browser mic + remote call speech detected on system output',
        sourceApp: callWin ? callWin.app : 'Browser call',
        windowTitle: callWin ? callWin.title : 'Browser call',
        micTarget: chosenMic,
        sinkTarget: chosenSink,
        isBrowser: true,
        activeInputs,
        activeOutputs,
      };
    }

    // 2e: Browser mic + browser output running (chat tab like Messenger/Slack or
    //     backgrounded call waiting for remote speech). Keep 60s RAM pre-buffer ONLY;
    //     never creates a meeting unless remote speech confirms a real call!
    if (browserOut) {
      return {
        state: 'prebuffer',
        reason: callWin
          ? `${callWin.app} chat tab open with mic + playback (pre-buffering in RAM until remote speech)`
          : 'browser mic + playback active (pre-buffering while waiting for call confirmation)',
        sourceApp: callWin ? callWin.app : 'Browser',
        windowTitle: callWin ? callWin.title : null,
        micTarget: chosenMic,
        sinkTarget: chosenSink,
        isBrowser: true,
        activeInputs,
        activeOutputs,
      };
    }

    // 2f: Browser mic open with NO playback (e.g. dictation or voice note in Messenger) -> idle!
    return {
      state: 'idle',
      reason: 'browser mic only with no call window or remote playback (likely dictation)',
      sourceApp: null,
      windowTitle: null,
      micTarget: chosenMic,
      sinkTarget: chosenSink,
      isBrowser: true,
      activeInputs,
      activeOutputs,
    };
  }

  return {
    state: 'idle',
    reason: 'non-call application using microphone',
    sourceApp: null,
    windowTitle: null,
    micTarget,
    sinkTarget,
    activeInputs,
    activeOutputs,
  };
}

/**
 * Parse `pw-dump` output robustly. When the PipeWire graph changes mid-dump,
 * `pw-dump` can occasionally flush a second top-level JSON array right after
 * the first (causing `JSON.parse` to throw "Unexpected non-whitespace character
 * after JSON"). Extract and merge all top-level JSON arrays cleanly.
 */
function parseJsonDump(raw) {
  const s = String(raw || '').trim();
  if (!s) return [];
  try {
    const parsed = JSON.parse(s);
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    const merged = [];
    let i = 0;
    while (i < s.length) {
      const start = s.indexOf('[', i);
      if (start < 0) break;
      let depth = 0;
      let inStr = false;
      let esc = false;
      let end = -1;
      for (let j = start; j < s.length; j++) {
        const ch = s[j];
        if (inStr) {
          if (esc) esc = false;
          else if (ch === '\\') esc = true;
          else if (ch === '"') inStr = false;
        } else {
          if (ch === '"') inStr = true;
          else if (ch === '[') depth++;
          else if (ch === ']') {
            depth--;
            if (depth === 0) { end = j; break; }
          }
        }
      }
      if (end < 0) break;
      try {
        const arr = JSON.parse(s.slice(start, end + 1));
        if (Array.isArray(arr)) merged.push(...arr);
      } catch {}
      i = end + 1;
    }
    return merged;
  }
}

async function queryPipeWireGraph() {
  const raw = await runCmd('pw-dump', ['--no-colors'], 3500);
  return parsePipeWireDump(parseJsonDump(raw));
}

async function queryWindows(env = process.env) {
  // niri (DGX Spark): auto-discover $XDG_RUNTIME_DIR/niri.*.sock when running under systemd user unit
  const niriSock = discoverNiriSocket(env);
  if (niriSock || String(env.XDG_CURRENT_DESKTOP || '').toLowerCase().includes('niri')) {
    try {
      const niriEnv = niriSock && !env.NIRI_SOCKET ? { ...env, NIRI_SOCKET: niriSock } : env;
      const raw = await runCmd('niri', ['msg', '-j', 'windows'], 2000, niriEnv);
      const list = JSON.parse(raw);
      return Array.isArray(list) ? list : [];
    } catch {}
  }
  // Hyprland (lambda / XPSwhite)
  if (env.HYPRLAND_INSTANCE_SIGNATURE) {
    try {
      const raw = await runCmd('hyprctl', ['clients', '-j'], 2000);
      const list = JSON.parse(raw);
      return Array.isArray(list) ? list : [];
    } catch {}
  }
  return [];
}

async function hasPipeWire() {
  try {
    await runCmd('pw-cat', ['--version'], 2000);
    await runCmd('pw-dump', ['--version'], 2000);
    return true;
  } catch {
    return false;
  }
}

module.exports = {
  OWN_NODE_PREFIX,
  parseJsonDump,
  parsePipeWireDump,
  classifyCallState,
  matchCallWindow,
  queryPipeWireGraph,
  queryWindows,
  hasPipeWire,
};
