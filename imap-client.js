'use strict';
// imap-client.js — minimal, zero-dependency RFC 3501 IMAP4rev1 + MIME parser over node:tls.
//
// Designed for Chattering's per-person Email Signal connector (design/118).
// Works with Gmail (App Password or XOAUTH2), Google Workspace, Fastmail,
// iCloud, Outlook/Office365 IMAP, Proton Mail Bridge, and Dovecot.
//
// Pure read-only email fetching: never deletes, moves, or alters \Seen flags
// (uses BODY.PEEK[] so unread state in the user's mail client stays untouched!).

const tls = require('node:tls');
const net = require('node:net');
const { stripHtmlToText } = require('./signals.js');

const DEFAULT_TIMEOUT_MS = 25000;
const MAX_LINE_BYTES = 8 * 1024 * 1024;

function quoteImap(str) {
  return '"' + String(str || '').replace(/\\/g, '\\\\').replace(/"/g, '\\"') + '"';
}

function buildXoauth2Token(user, accessToken) {
  return Buffer.from(`user=${user}\x01auth=Bearer ${accessToken}\x01\x01`, 'utf8').toString('base64');
}

// Decode RFC 2047 encoded-words (=?UTF-8?B?...?= and =?UTF-8?Q?...?=)
function decodeRfc2047(input) {
  const s = String(input || '');
  return s
    .replace(/\?=\s+=\?/g, '?==?')
    .replace(/=\?([^?]+)\?([bqBQ])\?([^?]*)\?=/g, (_, charset, enc, text) => {
      try {
        let buf;
        if (enc.toUpperCase() === 'B') {
          buf = Buffer.from(text, 'base64');
        } else {
          const bytes = [];
          for (let i = 0; i < text.length; i++) {
            const ch = text[i];
            if (ch === '_') { bytes.push(0x20); }
            else if (ch === '=' && /^[0-9a-fA-F]{2}$/.test(text.slice(i + 1, i + 3))) {
              bytes.push(parseInt(text.slice(i + 1, i + 3), 16));
              i += 2;
            } else {
              bytes.push(text.charCodeAt(i) & 0xff);
            }
          }
          buf = Buffer.from(bytes);
        }
        return decodeBufferCharset(buf, charset);
      } catch {
        return text;
      }
    });
}

function decodeBufferCharset(buf, charset = 'utf-8') {
  const cs = String(charset || 'utf-8').trim().toLowerCase();
  if (cs === 'utf-8' || cs === 'utf8' || cs === 'us-ascii' || cs === 'ascii') {
    return buf.toString('utf8');
  }
  if (cs === 'iso-8859-1' || cs === 'latin1' || cs === 'latin-1' || cs === 'windows-1252') {
    return buf.toString('latin1');
  }
  try {
    return new TextDecoder(cs, { fatal: false }).decode(buf);
  } catch {
    return buf.toString('utf8');
  }
}

function decodeQuotedPrintable(text, charset = 'utf-8') {
  const unfolded = String(text || '').replace(/=\r?\n/g, '');
  const bytes = [];
  for (let i = 0; i < unfolded.length; i++) {
    if (unfolded[i] === '=' && /^[0-9a-fA-F]{2}$/.test(unfolded.slice(i + 1, i + 3))) {
      bytes.push(parseInt(unfolded.slice(i + 1, i + 3), 16));
      i += 2;
    } else {
      bytes.push(unfolded.charCodeAt(i) & 0xff);
    }
  }
  return decodeBufferCharset(Buffer.from(bytes), charset);
}

function parseHeaders(rawHeaders) {
  const lines = String(rawHeaders || '').replace(/\r\n/g, '\n').split('\n');
  const unfolded = [];
  for (const line of lines) {
    if (/^[ \t]/.test(line) && unfolded.length) {
      unfolded[unfolded.length - 1] += ' ' + line.trim();
    } else if (line.trim()) {
      unfolded.push(line);
    }
  }
  const map = {};
  for (const line of unfolded) {
    const idx = line.indexOf(':');
    if (idx <= 0) continue;
    const key = line.slice(0, idx).trim().toLowerCase();
    const val = decodeRfc2047(line.slice(idx + 1).trim());
    if (map[key]) map[key] += ', ' + val;
    else map[key] = val;
  }
  return map;
}

function parseContentType(headerVal) {
  const raw = String(headerVal || 'text/plain; charset=utf-8');
  const parts = raw.split(';').map(s => s.trim());
  const mime = (parts[0] || 'text/plain').toLowerCase();
  const params = {};
  for (const p of parts.slice(1)) {
    const eq = p.indexOf('=');
    if (eq <= 0) continue;
    const k = p.slice(0, eq).trim().toLowerCase();
    let v = p.slice(eq + 1).trim();
    if (v.startsWith('"') && v.endsWith('"')) v = v.slice(1, -1);
    params[k] = v;
  }
  return { mime, params };
}

function decodeMimeBody(rawBody, headers) {
  const enc = String(headers['content-transfer-encoding'] || '7bit').trim().toLowerCase();
  const ct = parseContentType(headers['content-type']);
  const charset = ct.params.charset || 'utf-8';
  if (enc === 'base64') {
    const clean = String(rawBody || '').replace(/\s+/g, '');
    return decodeBufferCharset(Buffer.from(clean, 'base64'), charset);
  }
  if (enc === 'quoted-printable') {
    return decodeQuotedPrintable(rawBody, charset);
  }
  return decodeBufferCharset(Buffer.from(String(rawBody || ''), 'latin1'), charset);
}

function splitHeaderAndBody(raw) {
  const text = String(raw || '');
  const idxCrlf = text.indexOf('\r\n\r\n');
  const idxLf = text.indexOf('\n\n');
  if (idxCrlf >= 0 && (idxLf < 0 || idxCrlf < idxLf)) {
    return { rawHeaders: text.slice(0, idxCrlf), rawBody: text.slice(idxCrlf + 4) };
  }
  if (idxLf >= 0) {
    return { rawHeaders: text.slice(0, idxLf), rawBody: text.slice(idxLf + 2) };
  }
  return { rawHeaders: text, rawBody: '' };
}

function parseMimeEntity(raw, depth = 0) {
  const { rawHeaders, rawBody } = splitHeaderAndBody(raw);
  const headers = parseHeaders(rawHeaders);
  const ct = parseContentType(headers['content-type']);
  const disp = String(headers['content-disposition'] || '').toLowerCase();

  if (ct.mime.startsWith('multipart/') && ct.params.boundary && depth < 6) {
    const delim = '--' + ct.params.boundary;
    const segments = rawBody.split(delim);
    let plain = '';
    let html = '';
    const attachments = [];
    for (let i = 1; i < segments.length; i++) {
      let seg = segments[i];
      if (seg.startsWith('--')) break;
      seg = seg.replace(/^\r?\n/, '').replace(/\r?\n$/, '');
      const child = parseMimeEntity(seg, depth + 1);
      if (child.plain && !plain) plain = child.plain;
      if (child.html && !html) html = child.html;
      if (child.attachments.length) attachments.push(...child.attachments);
    }
    return { headers, plain, html, attachments };
  }

  const filename = ct.params.name || (/filename\*?=(?:"([^"]+)"|([^;\s]+))/i.exec(headers['content-disposition'] || '') || []).slice(1).find(Boolean) || '';
  if (disp.startsWith('attachment') || (filename && !ct.mime.startsWith('text/'))) {
    return {
      headers,
      plain: '',
      html: '',
      attachments: [{ name: decodeRfc2047(filename || 'attachment'), mime: ct.mime, size: rawBody.length }],
    };
  }

  if (ct.mime === 'text/plain' || !ct.mime) {
    return { headers, plain: decodeMimeBody(rawBody, headers), html: '', attachments: [] };
  }
  if (ct.mime === 'text/html') {
    return { headers, plain: '', html: decodeMimeBody(rawBody, headers), attachments: [] };
  }
  return { headers, plain: '', html: '', attachments: [] };
}

function parseAddress(raw) {
  const s = decodeRfc2047(String(raw || '').trim());
  const m = /^(.*?)\s*<([^>]+)>$/.exec(s);
  if (m) {
    const name = m[1].replace(/^"|"$/g, '').trim();
    const email = m[2].trim().toLowerCase();
    return { name: name || email, email };
  }
  const email = s.replace(/^<|>$/g, '').trim().toLowerCase();
  return { name: s || email, email };
}

function parseRfc822(rawMessage) {
  const parsed = parseMimeEntity(rawMessage);
  const h = parsed.headers || {};
  const from = parseAddress(h.from || '');
  const subject = h.subject || '(no subject)';
  const messageId = (h['message-id'] || '').trim();
  const refs = String(h.references || '').match(/<[^>]+>/g) || [];
  const inReplyTo = (h['in-reply-to'] || '').trim();
  const normalizedSubject = subject.replace(/^(re|fwd|fw)\s*:\s*/gi, '').trim().toLowerCase();
  const threadId = refs[0] || inReplyTo || messageId || ('subj:' + normalizedSubject.slice(0, 80));
  const text = (parsed.plain && parsed.plain.trim())
    ? parsed.plain.trim()
    : (parsed.html ? stripHtmlToText(parsed.html) : '');
  return {
    headers: h,
    from,
    to: h.to || '',
    cc: h.cc || '',
    subject,
    date: h.date || '',
    messageId,
    threadId,
    text,
    attachments: parsed.attachments || [],
  };
}

// Low-level IMAP session framing supporting RFC 3501 literal blocks `{N}\r\n<N bytes>`.
class ImapClient {
  constructor({ host, port = 993, tls: useTls = true, rejectUnauthorized = true, timeoutMs = DEFAULT_TIMEOUT_MS } = {}) {
    this.host = host;
    this.port = Number(port) || (useTls ? 993 : 143);
    this.useTls = useTls !== false;
    this.rejectUnauthorized = rejectUnauthorized !== false;
    this.timeoutMs = Number(timeoutMs) || DEFAULT_TIMEOUT_MS;
    this.socket = null;
    this.buf = Buffer.alloc(0);
    this.tagNum = 0;
    this.pending = null;
    this.greetingResolve = null;
    this.greetingReject = null;
    this.closed = false;
  }

  connect() {
    return new Promise((resolve, reject) => {
      if (!this.host) return reject(new Error('IMAP host is required'));
      this.greetingResolve = resolve;
      this.greetingReject = reject;
      const timer = setTimeout(() => {
        this.destroy();
        reject(new Error(`IMAP connect timed out (${this.host}:${this.port})`));
      }, this.timeoutMs);

      const finish = (err, val) => {
        clearTimeout(timer);
        const r = this.greetingResolve;
        const j = this.greetingReject;
        this.greetingResolve = null;
        this.greetingReject = null;
        if (err) { if (j) j(err); } else { if (r) r(val); }
      };
      this._finishGreeting = finish;

      const sock = this.useTls
        ? tls.connect({ host: this.host, port: this.port, servername: this.host, rejectUnauthorized: this.rejectUnauthorized })
        : net.connect({ host: this.host, port: this.port });
      this.socket = sock;
      sock.on('data', chunk => this._onData(chunk));
      sock.on('error', err => {
        this._failAll(err);
      });
      sock.on('close', () => {
        this.closed = true;
        this._failAll(new Error('IMAP connection closed unexpectedly'));
      });
    });
  }

  _failAll(err) {
    if (this._finishGreeting) {
      const fn = this._finishGreeting;
      this._finishGreeting = null;
      fn(err);
    }
    if (this.pending) {
      const p = this.pending;
      this.pending = null;
      clearTimeout(p.timer);
      p.reject(err);
    }
  }

  _onData(chunk) {
    this.buf = Buffer.concat([this.buf, chunk]);
    if (this.buf.length > MAX_LINE_BYTES) {
      this.destroy();
      this._failAll(new Error('IMAP response exceeded buffer limit'));
      return;
    }
    this._drain();
  }

  _drain() {
    while (this.buf.length > 0) {
      // If we are currently accumulating an IMAP literal payload (`{N}\r\n`)
      if (this._literalNeed > 0) {
        if (this.buf.length < this._literalNeed) return;
        const data = this.buf.subarray(0, this._literalNeed);
        this.buf = this.buf.subarray(this._literalNeed);
        this._literalNeed = 0;
        if (this.pending) {
          this.pending.current.literals.push(data);
        }
        continue;
      }

      const nl = this.buf.indexOf('\r\n');
      if (nl < 0) return;
      const line = this.buf.subarray(0, nl).toString('utf8');
      this.buf = this.buf.subarray(nl + 2);

      // Server greeting before any tagged command
      if (this._finishGreeting) {
        const fn = this._finishGreeting;
        this._finishGreeting = null;
        if (/^\*\s+(OK|PREAUTH)/i.test(line)) fn(null, line);
        else fn(new Error('IMAP server rejected connection: ' + line));
        continue;
      }

      if (!this.pending) continue;

      // Check for trailing literal size `{N}`
      const litMatch = /\{(\d+)\}$/.exec(line);
      if (litMatch) {
        const need = Number(litMatch[1]);
        if (!this.pending.current) {
          this.pending.current = { line, literals: [], tail: [] };
        } else {
          this.pending.current.tail.push(line);
        }
        this._literalNeed = need;
        continue;
      }

      if (this.pending.current) {
        this.pending.current.tail.push(line);
        if (line.trim() === ')' || line.endsWith(')')) {
          this.pending.records.push(this.pending.current);
          this.pending.current = null;
        }
        continue;
      }

      // Tagged completion line
      if (line.startsWith(this.pending.tag + ' ')) {
        const p = this.pending;
        this.pending = null;
        clearTimeout(p.timer);
        const rest = line.slice(p.tag.length + 1);
        if (/^OK\b/i.test(rest)) {
          p.resolve({ status: 'OK', text: rest, lines: p.lines, records: p.records });
        } else {
          p.reject(new Error(`IMAP command failed: ${rest}`));
        }
        continue;
      }

      // Continuation request `+ `
      if (line.startsWith('+')) {
        if (this.pending.onContinuation) {
          this.pending.onContinuation(line);
          continue;
        }
      }

      this.pending.lines.push(line);
    }
  }

  command(cmd, { onContinuation = null } = {}) {
    if (!this.socket || this.closed) return Promise.reject(new Error('IMAP not connected'));
    const tag = 'C' + (++this.tagNum);
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        if (this.pending && this.pending.tag === tag) {
          this.pending = null;
          this.destroy();
          reject(new Error(`IMAP command timed out (${cmd.split(' ')[0]})`));
        }
      }, this.timeoutMs);
      this.pending = { tag, resolve, reject, timer, lines: [], records: [], current: null, onContinuation };
      this.socket.write(`${tag} ${cmd}\r\n`);
    });
  }

  async login(user, password) {
    return this.command(`LOGIN ${quoteImap(user)} ${quoteImap(password)}`);
  }

  async authenticateXoauth2(user, accessToken) {
    const token = buildXoauth2Token(user, accessToken);
    return this.command(`AUTHENTICATE XOAUTH2 ${token}`, {
      onContinuation: () => {
        // Send blank line on error challenge so server returns tagged NO cleanly
        if (this.socket && !this.closed) this.socket.write('\r\n');
      },
    });
  }

  async selectReadOnly(mailbox = 'INBOX') {
    const res = await this.command(`EXAMINE ${quoteImap(mailbox)}`);
    let uidValidity = null;
    let uidNext = null;
    let exists = 0;
    for (const line of res.lines) {
      const uv = /UIDVALIDITY\s+(\d+)/i.exec(line);
      if (uv) uidValidity = Number(uv[1]);
      const un = /UIDNEXT\s+(\d+)/i.exec(line);
      if (un) uidNext = Number(un[1]);
      const ex = /^\*\s+(\d+)\s+EXISTS\b/i.exec(line);
      if (ex) exists = Number(ex[1]);
    }
    return { mailbox, uidValidity, uidNext, exists };
  }

  async uidSearchSince(minUid) {
    const criteria = minUid > 0 ? `UID ${minUid}:*` : 'ALL';
    const res = await this.command(`UID SEARCH ${criteria}`);
    const uids = [];
    for (const line of res.lines) {
      const m = /^\*\s+SEARCH\s*(.*)$/i.exec(line);
      if (!m || !m[1]) continue;
      for (const tok of m[1].trim().split(/\s+/)) {
        const n = Number(tok);
        if (Number.isInteger(n) && n >= minUid) uids.push(n);
      }
    }
    return uids.sort((a, b) => a - b);
  }

  async fetchMessagesByUid(uids, { maxBodyBytes = 131072 } = {}) {
    if (!Array.isArray(uids) || !uids.length) return [];
    const set = uids.join(',');
    const res = await this.command(`UID FETCH ${set} (UID INTERNALDATE BODY.PEEK[]<0.${maxBodyBytes}>)`);
    const out = [];
    for (const rec of res.records) {
      const header = rec.line + ' ' + rec.tail.join(' ');
      const uidM = /UID\s+(\d+)/i.exec(header);
      const dateM = /INTERNALDATE\s+"([^"]+)"/i.exec(header);
      const rawBuf = rec.literals[0] || Buffer.alloc(0);
      const uid = uidM ? Number(uidM[1]) : null;
      if (!uid) continue;
      const parsed = parseRfc822(rawBuf.toString('latin1'));
      out.push({
        uid,
        internalDate: dateM ? dateM[1] : parsed.date,
        ...parsed,
      });
    }
    return out;
  }

  async logout() {
    if (this.socket && !this.closed) {
      try { await this.command('LOGOUT'); } catch {}
    }
    this.destroy();
  }

  destroy() {
    this.closed = true;
    if (this.socket) {
      try { this.socket.destroy(); } catch {}
      this.socket = null;
    }
  }
}

module.exports = {
  ImapClient,
  parseRfc822,
  parseHeaders,
  decodeRfc2047,
  decodeQuotedPrintable,
  buildXoauth2Token,
};
