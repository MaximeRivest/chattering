'use strict';
// Brain -> Hands IPC Client.
//
// Keeps the Brain process completely decoupled from direct filesystem / CLI
// execution. Spawns `v2/hands/worker.js` as a dedicated child process and
// routes RPC calls and live run events cleanly over Node IPC.

const path = require('node:path');
const { fork } = require('node:child_process');

const WORKER_PATH = path.join(__dirname, '..', 'hands', 'worker.js');

class HandsClient {
  constructor({ env = process.env, workerPath = WORKER_PATH } = {}) {
    this.env = env;
    this.workerPath = workerPath;
    this.child = null;
    this.nextId = 1;
    this.pending = new Map();       // reqId -> { resolve, reject, timer }
    this.runListeners = new Map();  // runId -> { onEvent, onDone, onError }
    this.readyPromise = null;
    this.closing = false;
  }

  start() {
    if (this.readyPromise) return this.readyPromise;
    this.closing = false;
    this.readyPromise = new Promise((resolve, reject) => {
      const child = fork(this.workerPath, [], {
        env: { ...this.env },
        stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
      });
      this.child = child;
      let ready = false;
      let stderr = '';

      child.stderr.on('data', d => { stderr = (stderr + d.toString('utf8')).slice(-4000); });

      const onMsg = msg => {
        if (!msg || typeof msg !== 'object') return;
        if (msg.type === 'ready' && !ready) {
          ready = true;
          resolve({ pid: msg.pid });
          return;
        }
        if (msg.type === 'run_event') {
          const l = this.runListeners.get(msg.runId);
          if (l && l.onEvent) l.onEvent(msg.event);
          return;
        }
        if (msg.type === 'run_done') {
          const l = this.runListeners.get(msg.runId);
          this.runListeners.delete(msg.runId);
          if (l && l.onDone) l.onDone(msg.outcome);
          return;
        }
        if (msg.type === 'run_error') {
          const l = this.runListeners.get(msg.runId);
          this.runListeners.delete(msg.runId);
          const err = Object.assign(new Error((msg.error && msg.error.message) || 'Run failed'), {
            code: msg.error && msg.error.code,
            status: (msg.error && msg.error.status) || 500,
          });
          if (l && l.onError) l.onError(err);
          return;
        }
        if (msg.id != null) {
          const p = this.pending.get(msg.id);
          if (!p) return;
          this.pending.delete(msg.id);
          clearTimeout(p.timer);
          if (msg.ok) p.resolve(msg.result);
          else {
            const err = Object.assign(new Error((msg.error && msg.error.message) || 'Hands operation failed'), {
              code: msg.error && msg.error.code,
              status: (msg.error && msg.error.status) || 500,
            });
            p.reject(err);
          }
        }
      };

      child.on('message', onMsg);
      child.on('exit', code => {
        const why = new Error(`Hands worker exited (code ${code})${stderr ? ': ' + stderr.trim().split('\n').pop() : ''}`);
        this.child = null;
        this.readyPromise = null;
        if (!ready) reject(why);
        for (const p of this.pending.values()) {
          clearTimeout(p.timer);
          p.reject(why);
        }
        this.pending.clear();
        for (const [runId, l] of this.runListeners) {
          this.runListeners.delete(runId);
          if (l && l.onError) l.onError(why);
        }
      });
    });
    return this.readyPromise;
  }

  async call(op, args = [], timeoutMs = 45000) {
    if (this.closing) throw new Error('Hands client is closing.');
    await this.start();
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`Hands op "${op}" timed out after ${timeoutMs}ms`));
      }, timeoutMs);
      this.pending.set(id, { resolve, reject, timer });
      try {
        this.child.send({ id, op, args });
      } catch (e) {
        clearTimeout(timer);
        this.pending.delete(id);
        reject(e);
      }
    });
  }

  async startRun(spec, handlers) {
    this.runListeners.set(spec.runId, handlers);
    try {
      return await this.call('runStart', [spec], 20000);
    } catch (e) {
      this.runListeners.delete(spec.runId);
      throw e;
    }
  }

  abortRun(runId) {
    return this.call('runAbort', [runId], 10000).catch(() => ({ ok: false }));
  }

  respondApproval(runId, nativeRequestId, choiceId, extra = {}) {
    return this.call('runRespondApproval', [runId, nativeRequestId, choiceId, extra], 10000);
  }

  steerRun(runId, promptText, images = []) {
    return this.call('runSteer', [runId, promptText, images], 12000).catch(() => ({ ok: false }));
  }

  close() {
    this.closing = true;
    if (this.child) {
      try { this.child.send({ type: 'shutdown' }); } catch {}
      const c = this.child;
      setTimeout(() => { try { c.kill('SIGTERM'); } catch {} }, 400).unref();
      this.child = null;
      this.readyPromise = null;
    }
  }
}

module.exports = { HandsClient };
