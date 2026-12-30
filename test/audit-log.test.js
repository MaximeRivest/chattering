'use strict';
// Unit tests for audit-log.js: 0600 file permissions, deep secret scrubbing,
// filtered querying, JSON & strict RFC-4180 CSV export (design/124).

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createAuditLog, scrubSecrets, formatCsv, CSV_COLUMNS } = require('../audit-log.js');

function makeTempDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'chattering-audit-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

// Strict RFC-4180 CSV parser to verify export output round-trips faithfully.
function parseCsv(text) {
  const rows = [];
  let row = [];
  let field = '';
  let inQuotes = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (inQuotes) {
      if (ch === '"') {
        if (text[i + 1] === '"') { field += '"'; i++; }
        else inQuotes = false;
      } else {
        field += ch;
      }
    } else if (ch === '"') {
      inQuotes = true;
    } else if (ch === ',') {
      row.push(field);
      field = '';
    } else if (ch === '\r' && text[i + 1] === '\n') {
      row.push(field);
      rows.push(row);
      row = [];
      field = '';
      i++;
    } else if (ch === '\n') {
      row.push(field);
      rows.push(row);
      row = [];
      field = '';
    } else {
      field += ch;
    }
  }
  if (field.length || row.length) {
    row.push(field);
    rows.push(row);
  }
  return rows;
}

test('audit-log enforces 0600 permissions and structured schema', t => {
  const dir = makeTempDir(t);
  const file = path.join(dir, 'audit-log.jsonl');
  const log = createAuditLog({ file });

  const rec = log.record({
    action: 'user.created',
    actorId: 'u_owner',
    actorName: 'Maxime',
    targetType: 'user',
    targetId: 'u_alice',
    ip: '10.0.0.5',
    ok: true,
    detail: { role: 'member', groups: ['eng'] },
  });

  assert.match(rec.id, /^aud_[a-f0-9]{16}$/);
  assert.ok(Date.parse(rec.ts) > 0);
  assert.equal(rec.action, 'user.created');
  assert.equal(rec.actorId, 'u_owner');
  assert.equal(rec.actorName, 'Maxime');
  assert.equal(rec.targetType, 'user');
  assert.equal(rec.targetId, 'u_alice');
  assert.equal(rec.ip, '10.0.0.5');
  assert.equal(rec.ok, true);
  assert.deepEqual(rec.detail, { role: 'member', groups: ['eng'] });

  if (process.platform !== 'win32') {
    const mode = fs.statSync(file).mode & 0o777;
    assert.equal(mode, 0o600, 'audit-log.jsonl must be strictly 0600');
  }
});

test('deep secret scrubbing redacts keys, bearer tokens, JWTs, API keys, and query secrets', t => {
  const dir = makeTempDir(t);
  const file = path.join(dir, 'audit-log.jsonl');
  const log = createAuditLog({ file });

  const fakeJwt = 'eyJhbGciOiJSUzI1NiJ9.eyJzdWIiOiJ1c2VyLTEifQ.c2lnbmF0dXJlMTIzNDU2Nzg5MA';
  const fakeNodeTok = 'chn_0123456789abcdef0123456789abcdef';
  const fakeOpenAi = 'sk-proj-abcDEF1234567890xyzABC';
  const fakeCustom = 'ultra-secret-custom-value-999';

  const rec = log.record({
    action: 'team.setup_wizard_saved',
    actorId: 'u_owner',
    actorName: 'Owner',
    targetType: 'team',
    targetId: 'setup',
    ip: '127.0.0.1',
    ok: true,
    extraSecrets: [fakeCustom],
    detail: {
      clientSecret: 'super-oidc-secret',
      apiKey: fakeOpenAi,
      nested: {
        authorization: 'Bearer my-secret-bearer-token-xyz',
        refreshToken: 'rt_1234567890',
        cookie: 'chattering_abcd1234=topsecret',
        errorText: `Failed calling https://idp.test/cb?code=authcode99&client_secret=leak123 with ${fakeJwt} and ${fakeNodeTok} and ${fakeCustom}`,
      },
      // Safe metadata fields must remain intact for operator clarity
      hasClientSecret: true,
      secretName: 'DATABASE_URL',
      credentialsRevoked: 4,
    },
  });

  const rawOnDisk = fs.readFileSync(file, 'utf8');
  for (const forbidden of [
    'super-oidc-secret',
    fakeOpenAi,
    'my-secret-bearer-token-xyz',
    'rt_1234567890',
    'chattering_abcd1234=topsecret',
    'authcode99',
    'leak123',
    fakeJwt,
    fakeNodeTok,
    fakeCustom,
  ]) {
    assert.equal(rawOnDisk.includes(forbidden), false, `audit log must NEVER contain secret: ${forbidden}`);
  }

  assert.equal(rec.detail.clientSecret, '[REDACTED]');
  assert.equal(rec.detail.apiKey, '[REDACTED]');
  assert.equal(rec.detail.nested.authorization, '[REDACTED]');
  assert.equal(rec.detail.hasClientSecret, true);
  assert.equal(rec.detail.secretName, 'DATABASE_URL');
  assert.equal(rec.detail.credentialsRevoked, 4);

  // Circular objects do not throw
  const circ = { name: 'loop', token: 'secret-val' };
  circ.self = circ;
  const scrubbed = scrubSecrets(circ);
  assert.equal(scrubbed.token, '[REDACTED]');
  assert.equal(scrubbed.self, '[CIRCULAR]');
});

test('filtered query, JSON export, and RFC-4180 CSV export work accurately', t => {
  const dir = makeTempDir(t);
  const file = path.join(dir, 'audit-log.jsonl');
  let clock = Date.parse('2026-12-30T10:00:00.000Z');
  const log = createAuditLog({ file, now: () => clock });

  log.record({ action: 'sso.signin', actorId: 'u_alice', actorName: 'Alice, "A"', targetType: 'user', targetId: 'u_alice', ip: '10.0.0.1', ok: true, detail: { note: 'line1\nline2' } });
  clock += 60_000;
  log.record({ action: 'sso.signin_failed', actorId: 'u_bob', actorName: 'Bob', targetType: 'sso', targetId: 'bob@evil.test', ip: '10.0.0.2', ok: false, detail: { reason: 'domain denied' } });
  clock += 60_000;
  log.record({ action: 'user.offboarded', actorId: 'u_owner', actorName: 'Owner', targetType: 'user', targetId: 'u_alice', ip: '10.0.0.3', ok: true, detail: { credentials: 2 } });

  // Append one malformed line directly to verify resilient parsing
  fs.appendFileSync(file, '{corrupt json line\n');

  const all = log.query({});
  assert.equal(all.total, 3);
  assert.equal(all.entries[0].action, 'user.offboarded', 'default order is newest-first');

  const ssoOnly = log.query({ actionPrefix: 'sso.' });
  assert.equal(ssoOnly.total, 2);

  const failedOnly = log.query({ ok: false });
  assert.equal(failedOnly.total, 1);
  assert.equal(failedOnly.entries[0].actorId, 'u_bob');

  const windowed = log.query({ since: '2026-12-30T10:00:30.000Z', until: '2026-12-30T10:01:30.000Z' });
  assert.equal(windowed.total, 1);
  assert.equal(windowed.entries[0].action, 'sso.signin_failed');

  const searched = log.query({ q: 'evil.test' });
  assert.equal(searched.total, 1);

  const paged = log.query({ limit: 2, offset: 1 });
  assert.equal(paged.entries.length, 2);
  assert.equal(paged.hasMore, false);

  // JSON export
  const jsonExport = JSON.parse(log.exportJson({ actorId: 'u_owner' }));
  assert.equal(jsonExport.count, 1);
  assert.equal(jsonExport.entries[0].action, 'user.offboarded');

  // Strict RFC-4180 CSV export (CRLF endings, quoted commas/quotes/newlines)
  const csv = log.exportCsv({ order: 'asc' });
  assert.ok(csv.includes('\r\n'), 'RFC-4180 uses CRLF line endings');
  const rows = parseCsv(csv);
  assert.deepEqual(rows[0], CSV_COLUMNS);
  assert.equal(rows.length, 4); // header + 3 records
  assert.equal(rows[1][2], 'sso.signin');
  assert.equal(rows[1][4], 'Alice, "A"', 'quotes and commas round-trip cleanly');
  assert.deepEqual(JSON.parse(rows[1][9]), { note: 'line1\nline2' });
  assert.equal(rows[2][8], 'false');
  assert.equal(rows[3][2], 'user.offboarded');

  // Direct formatCsv test with literal newline in cell
  const rawCsv = formatCsv([{ id: 'aud_1', ts: 't', action: 'a', actorId: '', actorName: 'X\nY', targetType: '', targetId: '', ip: '', ok: true, detail: {} }]);
  const rawRows = parseCsv(rawCsv);
  assert.equal(rawRows[1][4], 'X\nY');
});
