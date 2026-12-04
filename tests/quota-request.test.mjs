// quota-request — the public, cross-platform half of the quota probe (sprint 261203-f-stats, spec
// §2.5, scope item S4): the one-token request, the header parsing, the loopback-only test seam, and
// the credential readers `/f-stats` and the private probe share.
//
// WHAT THIS FILE PINS (mechanics; the acceptance examples it serves are named per row):
//   • credential order per platform, through the injectable process runner, so the macOS branch is
//     reachable on any OS (E22, E24, F3): first the CLAUDE_CODE_OAUTH_TOKEN environment variable
//     when set and non-empty, and then no file and no Keychain is read (spec §12 amendment E); after
//     it the frozen §2.5 order: macOS default home → Keychain, then the file; macOS with
//     CLAUDE_CONFIG_DIR → the file only; Windows and Linux → the file only;
//   • the file reader's three no-credentials details, word for word the probe's (E27);
//   • the request is the probe's request byte for byte: method, path, the four headers, the body, and
//     nothing added (spec §2.5 "Never … add a header to the measured request");
//   • ResolveEndpoint's loopback-only rule still holds after the move;
//   • the three failure shapes the caller turns into F4–F6 (401, other status, no answer).
//
// NO ROW MAKES A REAL API REQUEST AND NO ROW READS A REAL LOGIN. Every request goes to a node:http
// server on 127.0.0.1 port 0; every credentials file is a fake under os.tmpdir(); the Keychain is a
// stub runner that records its arguments. The real `security` binary is never spawned here.
//
// The cross-check against home/quota-probe.mjs (QR4, QR12) runs in the private repo, where a missing
// probe fails; in the public kit, recognized by the exporter's absence, the probe does not ship and
// those rows skip.
//
// NAMES THIS FILE ASSUMES beyond the spec's own (spec §2.5 names every export used here):
//   • ReadCredentialsFile(home) returns `{ token }` on success — a bare token string is accepted too —
//     and `{ outcome: 'no-credentials', detail }` on failure.
//   • ReadAccessToken(home, { platform, env, run }) returns the same shape (sync or async).
//   • `run(file, args, options)` is execFileSync-like: it returns stdout, and throws on failure. The
//     stub below also carries `.stdout` / `.status` so a spawnSync-style runner reads it too.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs, { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { tmpdir, homedir } from 'node:os';

import {
  API_ENDPOINT, PROBE_BODY, PROBE_TIMEOUT_MS, ResolveEndpoint, FiveHourHeadersPresent, ReadingFromHeaders,
  QuotaWindowsFromReading, ReadCredentialsFile, ReadAccessToken, SendQuotaRequest,
} from '../home/quota-request.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO = resolve(HERE, '..');
const REQ_SRC_PATH = join(REPO, 'home', 'quota-request.mjs');
const PROBE_PATH = join(REPO, 'home', 'quota-probe.mjs');
// The probe is private: the public kit does not ship it. The kit is told apart from the private repo
// by the exporter's absence (the skip-guards D4 shape), never by the probe's own absence — in the
// private repo a deleted or moved probe must fail QR4 and QR12, not skip them.
const IN_PUBLIC_KIT = !existsSync(join(REPO, 'tools', 'export-public.mjs'));
const PROBE_KIT_SKIP = IN_PUBLIC_KIT ? 'public kit checkout: home/quota-probe.mjs is private and does not ship' : false;
const requireProbe = () => assert.ok(existsSync(PROBE_PATH),
  'home/quota-probe.mjs is missing — it is the private caller of quota-request.mjs; QR4 and QR12 prove the two share one implementation and send one request');

// ── sandbox ──────────────────────────────────────────────────────────────────────────────────────
function mkHome() {
  const dir = mkdtempSync(join(tmpdir(), 'qreq-home-'));
  const abs = resolve(dir).toLowerCase();
  assert.ok(abs.startsWith(resolve(tmpdir()).toLowerCase()), 'sandbox under os.tmpdir()');
  assert.notEqual(abs, resolve(join(homedir(), '.claude')).toLowerCase(), 'sandbox is not the live config home');
  return dir;
}
let seq = 0;
const fakeToken = () => `fake-oauth-token-qreq-${++seq}-ZZQX9`;
const credBody = (token) => `${JSON.stringify({ claudeAiOauth: { accessToken: token, refreshToken: 'fake-refresh-never-used', expiresAt: 1999999999000 } }, null, 2)}\n`;
const sha = (p) => createHash('sha256').update(readFileSync(p)).digest('hex');

const tokenOf = (r) => (typeof r === 'string' ? r : (r && typeof r.token === 'string' ? r.token : null));

// The Keychain stand-in. Records every call; answers per `behavior`.
function stubRunner(behavior) {
  const calls = [];
  const run = (...args) => {
    calls.push(args);
    if (behavior.throws) throw Object.assign(new Error('security: SecKeychainSearchCopyNext: The specified item could not be found in the keychain.'), { status: 44, code: 44 });
    const out = behavior.stdout ?? '';
    const status = behavior.status ?? 0;
    // A String object: reads as the stdout string for an execFileSync-style caller, and carries the
    // spawnSync fields for a caller that inspects them.
    return Object.assign(new String(out), { stdout: out, stderr: status ? 'not found' : '', status });
  };
  return { run, calls };
}
const keychainJson = (token) => JSON.stringify({ claudeAiOauth: { accessToken: token, refreshToken: 'kc-refresh-never-used', expiresAt: 1999999999000 } });

// ── local server ─────────────────────────────────────────────────────────────────────────────────
async function startServer({ status = 200, headers = {}, body = '{"ok":true}', hang = false } = {}) {
  const requests = [];
  const server = createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      requests.push({ method: req.method, url: req.url, headers: { ...req.headers }, rawHeaders: [...req.rawHeaders], body: Buffer.concat(chunks).toString('utf8') });
      if (hang) return; // never answer
      res.writeHead(status, { 'content-type': 'application/json', ...headers });
      res.end(body);
    });
  });
  await new Promise((ok) => server.listen(0, '127.0.0.1', ok));
  const { port } = server.address();
  return {
    requests,
    origin: `http://127.0.0.1:${port}`,
    endpoint: `http://127.0.0.1:${port}/v1/messages`,
    close: () => new Promise((ok) => { server.closeAllConnections?.(); server.close(() => ok()); }),
  };
}
async function closedPortEndpoint() {
  const server = createServer(() => {});
  await new Promise((ok) => server.listen(0, '127.0.0.1', ok));
  const { port } = server.address();
  await new Promise((ok) => server.close(() => ok()));
  return `http://127.0.0.1:${port}/v1/messages`;
}

const H = (w, kind) => `anthropic-ratelimit-unified-${w}-${kind}`;
const nowSec = () => Math.floor(Date.now() / 1000);
const FULL = (t = nowSec()) => ({
  [H('5h', 'utilization')]: '0.72', [H('5h', 'reset')]: String(t + 7020),
  [H('7d', 'utilization')]: '0.34', [H('7d', 'reset')]: String(t + 241920),
});

// The four headers the measured request carries, and nothing else of our own.
const MEASURED_HEADERS = (token) => ({
  authorization: `Bearer ${token}`,
  'anthropic-beta': 'oauth-2025-04-20',
  'anthropic-version': '2023-06-01',
  'content-type': 'application/json',
});

// ─────────────────────────────────────────────────────────────────────────────────────────────────
// The moved constants and pure functions.
// ─────────────────────────────────────────────────────────────────────────────────────────────────

test('QR1 — the measured request\'s constants moved unchanged: endpoint, body, 20-second bound', () => {
  assert.equal(API_ENDPOINT, 'https://api.anthropic.com/v1/messages');
  assert.deepEqual(PROBE_BODY, {
    model: 'claude-haiku-4-5',
    max_tokens: 1,
    system: 'say ok',
    thinking: { type: 'disabled' },
    messages: [{ role: 'user', content: 'x' }],
  });
  // Key order is part of the bytes the body serializes to.
  assert.equal(JSON.stringify(PROBE_BODY),
    '{"model":"claude-haiku-4-5","max_tokens":1,"system":"say ok","thinking":{"type":"disabled"},"messages":[{"role":"user","content":"x"}]}');
  assert.equal(PROBE_TIMEOUT_MS, 20000);
});

test('QR2 — ResolveEndpoint still honors only a loopback origin with an explicit port and no credentials', () => {
  assert.equal(ResolveEndpoint('http://127.0.0.1:4567'), 'http://127.0.0.1:4567/v1/messages');
  assert.equal(ResolveEndpoint('http://localhost:4567'), 'http://localhost:4567/v1/messages');
  assert.equal(ResolveEndpoint('http://127.0.0.1:4567/some/path'), 'http://127.0.0.1:4567/v1/messages', 'only the origin is taken');
  for (const bad of [
    undefined, null, '', 'not a url', 'https://127.0.0.1:4567', 'http://127.0.0.1', 'http://example.com:4567',
    'http://127.0.0.1.evil.example:4567', 'http://user:pass@127.0.0.1:4567', 'http://[::1]:4567', 'ftp://127.0.0.1:21',
  ]) {
    assert.equal(ResolveEndpoint(bad), API_ENDPOINT, `${JSON.stringify(bad)} must fall back to the real endpoint`);
  }
});

test('QR3 — header parsing moved unchanged: fraction → percent, 5-hour evidence, windows through the ladder', () => {
  const t = nowSec();
  const r = ReadingFromHeaders(FULL(t));
  assert.deepEqual(r, {
    fiveHour: { used_percentage: 72, resets_at: t + 7020 },
    sevenDay: { used_percentage: 34, resets_at: t + 241920 },
  });
  assert.equal(FiveHourHeadersPresent(FULL(t)), true);
  assert.equal(FiveHourHeadersPresent({ [H('7d', 'utilization')]: '0.34', [H('7d', 'reset')]: String(t + 9) }), false);
  const w = QuotaWindowsFromReading(r, t);
  assert.equal(w.fiveHour.usedPercentage, 72);
  assert.equal(w.fiveHour.reportedAt, t, 'one clock reading, used as the observation moment');
  assert.equal(w.fiveHour.gauge, '72%▆▅61%', 'the gauge core the ladder draws for 72% consumed, 61% elapsed');
});

test('QR4 — the private probe re-exports the SAME functions, not copies (one implementation)', { skip: PROBE_KIT_SKIP }, async () => {
  requireProbe();
  const probe = await import('../home/quota-probe.mjs');
  for (const name of ['ResolveEndpoint', 'FiveHourHeadersPresent', 'ReadingFromHeaders', 'QuotaWindowsFromReading']) {
    assert.equal(probe[name], (await import('../home/quota-request.mjs'))[name], `${name} must be the shared function`);
  }
  assert.equal(probe.API_ENDPOINT, API_ENDPOINT);
  assert.equal(probe.PROBE_BODY, PROBE_BODY, 'the same body object');
  assert.equal(probe.PROBE_TIMEOUT_MS, PROBE_TIMEOUT_MS);
});

// ─────────────────────────────────────────────────────────────────────────────────────────────────
// Credentials.
// ─────────────────────────────────────────────────────────────────────────────────────────────────

test('QR5 — ReadCredentialsFile: the token, or no-credentials with the probe\'s three details word for word', async () => {
  const home = mkHome();
  try {
    const credPath = join(home, '.credentials.json');
    let r = await ReadCredentialsFile(home);
    assert.equal(tokenOf(r), null);
    assert.equal(r.outcome, 'no-credentials');
    assert.equal(r.detail, '.credentials.json not found');
    assert.ok(!existsSync(credPath), 'reading must never create the file');

    writeFileSync(credPath, '{ this is not json', 'utf8');
    r = await ReadCredentialsFile(home);
    assert.equal(tokenOf(r), null);
    assert.equal(r.outcome, 'no-credentials');
    assert.equal(r.detail, '.credentials.json unparseable');

    writeFileSync(credPath, JSON.stringify({ claudeAiOauth: { refreshToken: 'x' } }), 'utf8');
    r = await ReadCredentialsFile(home);
    assert.equal(r.outcome, 'no-credentials');
    assert.equal(r.detail, '.credentials.json carries no access token');

    writeFileSync(credPath, JSON.stringify({ claudeAiOauth: { accessToken: '' } }), 'utf8');
    r = await ReadCredentialsFile(home);
    assert.equal(r.detail, '.credentials.json carries no access token', 'an empty token is no token');

    const tok = fakeToken();
    writeFileSync(credPath, credBody(tok), 'utf8');
    const before = sha(credPath);
    r = await ReadCredentialsFile(home);
    assert.equal(tokenOf(r), tok);
    assert.equal(sha(credPath), before, 'the file is byte-identical after the read');
  } finally { rmSync(home, { recursive: true, force: true }); }
});

for (const platform of ['win32', 'linux']) {
  test(`QR6 — ${platform}: the file only; the Keychain runner is never called`, async () => {
    const home = mkHome();
    try {
      const tok = fakeToken();
      writeFileSync(join(home, '.credentials.json'), credBody(tok), 'utf8');
      for (const env of [{}, { CLAUDE_CONFIG_DIR: home }]) {
        const kc = stubRunner({ stdout: keychainJson('kc-token-must-not-be-used') });
        const r = await ReadAccessToken(home, { platform, env, run: kc.run });
        assert.equal(tokenOf(r), tok, `${platform} reads the file`);
        assert.equal(kc.calls.length, 0, `${platform} never runs a process for credentials`);
      }
      rmSync(join(home, '.credentials.json'));
      const kc = stubRunner({ stdout: keychainJson('kc-token-must-not-be-used') });
      const r = await ReadAccessToken(home, { platform, env: {}, run: kc.run });
      assert.equal(tokenOf(r), null, 'no file → no token, even with a Keychain that would answer');
      assert.equal(r.outcome, 'no-credentials');
      assert.equal(kc.calls.length, 0);
    } finally { rmSync(home, { recursive: true, force: true }); }
  });
}

test('QR7 — macOS, default home (E22, §2.5): the Keychain first, even when a file is present', async () => {
  const home = mkHome();
  try {
    const fileTok = fakeToken();
    writeFileSync(join(home, '.credentials.json'), credBody(fileTok), 'utf8');
    const kcTok = fakeToken();
    const kc = stubRunner({ stdout: keychainJson(kcTok) + '\n' });
    const r = await ReadAccessToken(home, { platform: 'darwin', env: {}, run: kc.run });
    assert.equal(tokenOf(r), kcTok, 'the Keychain login wins over the file (frozen §2.5 order, kept by §12 E)');
    assert.equal(kc.calls.length, 1, 'exactly one Keychain read');
  } finally { rmSync(home, { recursive: true, force: true }); }
});

test('QR8 — macOS, default home, Keychain only (E22): no file, the Keychain answers → the token; the call carries no token and only reads', async () => {
  const home = mkHome();
  try {
    const kcTok = fakeToken();
    const kc = stubRunner({ stdout: keychainJson(kcTok) + '\n' });
    const r = await ReadAccessToken(home, { platform: 'darwin', env: {}, run: kc.run });
    assert.equal(tokenOf(r), kcTok);
    assert.ok(!existsSync(join(home, '.credentials.json')), 'the file is never created');
    assert.equal(kc.calls.length, 1, 'exactly one Keychain read');
    const flat = JSON.stringify(kc.calls[0]);
    for (const part of ['security', 'find-generic-password', '-s', 'Claude Code-credentials', '-w']) {
      assert.ok(flat.includes(part), `the Keychain command carries ${part}: ${flat}`);
    }
    assert.ok(!flat.includes(kcTok), 'no token on the command line');
    assert.ok(!/add-generic-password|delete-generic-password/.test(flat), 'the Keychain is only ever read');
  } finally { rmSync(home, { recursive: true, force: true }); }
});

test('QR9 — macOS, default home: a Keychain that refuses, answers nothing usable, or throws falls back to the file; both missing → no-credentials', async () => {
  const home = mkHome();
  try {
    const credPath = join(home, '.credentials.json');
    const fileTok = fakeToken();
    writeFileSync(credPath, credBody(fileTok), 'utf8');
    const cases = [
      ['throws', { throws: true }],
      ['non-zero exit, empty stdout', { status: 44, stdout: '' }],
      ['not JSON', { stdout: 'garbage' }],
      ['JSON without a token', { stdout: JSON.stringify({ claudeAiOauth: {} }) }],
    ];
    for (const [name, behavior] of cases) {
      const kc = stubRunner(behavior);
      const r = await ReadAccessToken(home, { platform: 'darwin', env: {}, run: kc.run });
      assert.equal(tokenOf(r), fileTok, `${name}: falls back to the file`);
      assert.equal(kc.calls.length, 1, `${name}: the Keychain was tried first`);
    }
    rmSync(credPath);
    for (const [name, behavior] of cases) {
      const kc = stubRunner(behavior);
      const r = await ReadAccessToken(home, { platform: 'darwin', env: {}, run: kc.run });
      assert.equal(tokenOf(r), null, `${name}: no usable Keychain entry and no file → no token`);
      assert.equal(r.outcome, 'no-credentials', name);
      assert.equal(r.keychainTried, true, `${name}: the result says the Keychain was asked (the F3 line names it)`);
    }
  } finally { rmSync(home, { recursive: true, force: true }); }
});

test('QR10 — macOS with CLAUDE_CONFIG_DIR set (E24): the file only, the Keychain is never asked', async () => {
  const home = mkHome();
  try {
    const fileTok = fakeToken();
    writeFileSync(join(home, '.credentials.json'), credBody(fileTok), 'utf8');
    const kc = stubRunner({ stdout: keychainJson('kc-token-must-not-be-used') });
    let r = await ReadAccessToken(home, { platform: 'darwin', env: { CLAUDE_CONFIG_DIR: home }, run: kc.run });
    assert.equal(tokenOf(r), fileTok);
    rmSync(join(home, '.credentials.json'));
    r = await ReadAccessToken(home, { platform: 'darwin', env: { CLAUDE_CONFIG_DIR: home }, run: kc.run });
    assert.equal(tokenOf(r), null, 'no file → no token; the Keychain entry for a custom home is not guessed');
    assert.equal(kc.calls.length, 0);
  } finally { rmSync(home, { recursive: true, force: true }); }
});

// ── spec §12 amendment E: CLAUDE_CODE_OAUTH_TOKEN first ──────────────────────────────────────────
// The desktop app may hand Claude Code its login in this variable rather than a file (gate H2). The
// variable is always a fake here, passed through the `env` option, never read from this process.

// Every touch of a `.credentials.json` path through node:fs while `fn` runs. The spy replaces the
// fs functions and re-syncs the ESM named exports, so a module that did `import { readFileSync }
// from 'node:fs'` is seen too (node:module syncBuiltinESMExports).
const FS_SPIED = ['readFileSync', 'openSync', 'existsSync', 'statSync', 'lstatSync', 'accessSync', 'readFile'];
async function credentialFileTouches(fn) {
  const saved = {};
  const touched = [];
  for (const n of FS_SPIED) {
    saved[n] = fs[n];
    fs[n] = function spied(p, ...rest) {
      if (String(p).includes('.credentials.json')) touched.push(`${n} ${p}`);
      return saved[n].call(this, p, ...rest);
    };
  }
  syncBuiltinESMExports();
  try { return { result: await fn(), touched }; } finally {
    for (const n of FS_SPIED) fs[n] = saved[n];
    syncBuiltinESMExports();
  }
}
const PLATFORM_CASES = [
  ['win32', {}], ['linux', {}], ['darwin (default home)', {}], ['darwin (CLAUDE_CONFIG_DIR set)', { custom: true }],
];
const platformOf = (label) => label.split(' ')[0];

test('QR17 — E: CLAUDE_CODE_OAUTH_TOKEN set → that token, first, on every platform; no credentials file and no Keychain is read', async () => {
  const home = mkHome();
  try {
    writeFileSync(join(home, '.credentials.json'), credBody(fakeToken()), 'utf8');
    // Vacuity: the spy does see the reader touch the file when the variable is absent.
    const control = await credentialFileTouches(() => ReadAccessToken(home, { platform: 'win32', env: {}, run: stubRunner({}).run }));
    assert.ok(control.touched.length > 0, 'vacuity: with no variable the file is read, and the spy sees it');
    for (const [label, opt] of PLATFORM_CASES) {
      const envTok = fakeToken();
      const env = { CLAUDE_CODE_OAUTH_TOKEN: envTok, ...(opt.custom ? { CLAUDE_CONFIG_DIR: home } : {}) };
      const kc = stubRunner({ stdout: keychainJson('kc-token-must-not-be-used') });
      const { result, touched } = await credentialFileTouches(() => ReadAccessToken(home, { platform: platformOf(label), env, run: kc.run }));
      assert.equal(tokenOf(result), envTok, `${label}: the variable's token is used`);
      assert.deepEqual(touched, [], `${label}: the credentials file is not read when the variable is set`);
      assert.equal(kc.calls.length, 0, `${label}: the Keychain is not asked when the variable is set`);
    }
  } finally { rmSync(home, { recursive: true, force: true }); }
});

test('QR18 — E: CLAUDE_CODE_OAUTH_TOKEN empty → ignored; the frozen §2.5 order follows, as if unset (macOS default home: Keychain, then file)', async () => {
  const home = mkHome();
  try {
    const fileTok = fakeToken();
    writeFileSync(join(home, '.credentials.json'), credBody(fileTok), 'utf8');
    for (const [label, opt] of PLATFORM_CASES) {
      const env = { CLAUDE_CODE_OAUTH_TOKEN: '', ...(opt.custom ? { CLAUDE_CONFIG_DIR: home } : {}) };
      const kcTok = fakeToken();
      const kc = stubRunner({ stdout: keychainJson(kcTok) });
      const r = await ReadAccessToken(home, { platform: platformOf(label), env, run: kc.run });
      if (label === 'darwin (default home)') {
        assert.equal(tokenOf(r), kcTok, `${label}: an empty variable falls through to the Keychain, before the file`);
        assert.equal(kc.calls.length, 1);
      } else {
        assert.equal(tokenOf(r), fileTok, `${label}: an empty variable falls through to the file`);
        assert.equal(kc.calls.length, 0, `${label}: no Keychain here`);
      }
      assert.notEqual(tokenOf(r), '', `${label}: an empty string is never a token`);
    }
    // macOS default home, empty variable, a Keychain that gives nothing → the file.
    const r = await ReadAccessToken(home, { platform: 'darwin', env: { CLAUDE_CODE_OAUTH_TOKEN: '' }, run: stubRunner({ throws: true }).run });
    assert.equal(tokenOf(r), fileTok, 'macOS default home, empty variable, Keychain refuses → the file');
    rmSync(join(home, '.credentials.json'));
    const none = await ReadAccessToken(home, { platform: 'linux', env: { CLAUDE_CODE_OAUTH_TOKEN: '' }, run: stubRunner({}).run });
    assert.equal(tokenOf(none), null);
    assert.equal(none.outcome, 'no-credentials', 'empty variable and no file → no-credentials');
  } finally { rmSync(home, { recursive: true, force: true }); }
});

// ─────────────────────────────────────────────────────────────────────────────────────────────────
// The request.
// ─────────────────────────────────────────────────────────────────────────────────────────────────

test('QR11 — the request is the measured request byte for byte: POST /v1/messages, four headers, the body, nothing added', async () => {
  const srv = await startServer({ headers: FULL() });
  try {
    const tok = fakeToken();
    // The reference: the measured request reconstructed from the spec, sent by fetch from this
    // process — so fetch's own defaults are identical on both sides and any difference is ours.
    await fetch(srv.endpoint, { method: 'POST', headers: MEASURED_HEADERS(tok), body: JSON.stringify(PROBE_BODY) }).then((r) => r.arrayBuffer());
    const t0 = nowSec();
    const res = await SendQuotaRequest(tok, { endpoint: srv.endpoint });
    const t1 = nowSec();
    assert.equal(srv.requests.length, 2, 'exactly one request from SendQuotaRequest');
    const [ref, got] = srv.requests;
    assert.equal(got.method, 'POST');
    assert.equal(got.url, '/v1/messages');
    assert.equal(got.body, JSON.stringify(PROBE_BODY), 'the body bytes');
    assert.deepEqual(got.headers, ref.headers, 'the same header set and values as the measured request — nothing added');
    assert.equal(got.headers.authorization, `Bearer ${tok}`);

    assert.equal(res.status, 200);
    assert.ok(!res.unreachable, 'an answered request is not unreachable');
    assert.deepEqual(ReadingFromHeaders(res.headers).fiveHour?.used_percentage, 72, 'the headers come back readable');
    assert.equal(typeof res.tObs, 'number');
    assert.ok(res.tObs >= t0 - 1 && res.tObs <= t1 + 1, `tObs is the moment the headers arrived (epoch seconds): ${res.tObs}`);
    assert.equal(typeof res.elapsedSec, 'number');
    assert.ok(res.elapsedSec >= 0);
    assert.ok(!('body' in res), 'the body is read and discarded, never returned');
  } finally { await srv.close(); }
});

test('QR12 — the request equals the private probe\'s own request on the wire', { skip: PROBE_KIT_SKIP }, async () => {
  requireProbe();
  const srv = await startServer({ headers: FULL() });
  const home = mkHome();
  try {
    const tok = fakeToken();
    writeFileSync(join(home, '.credentials.json'), credBody(tok), 'utf8');
    const env = { ...process.env, CC_QUOTA_PROBE_BASE_URL: srv.origin };
    delete env.CLAUDE_CONFIG_DIR;
    delete env.CLAUDE_CODE_OAUTH_TOKEN; // never hand a real login to a child, even one that ignores it
    for (const k of ['NODE_TEST_CONTEXT', 'NODE_TEST_WORKER_ID', 'NODE_OPTIONS']) delete env[k];
    await new Promise((ok, fail) => {
      const child = spawn(process.execPath, [PROBE_PATH, home], { env, stdio: 'ignore' });
      child.on('error', fail);
      child.on('close', ok);
    });
    await SendQuotaRequest(tok, { endpoint: srv.endpoint });
    assert.equal(srv.requests.length, 2, 'one request from the probe, one from SendQuotaRequest');
    const [probeReq, ours] = srv.requests;
    assert.equal(ours.method, probeReq.method);
    assert.equal(ours.url, probeReq.url);
    assert.equal(ours.body, probeReq.body);
    assert.deepEqual(ours.headers, probeReq.headers);
  } finally { await srv.close(); rmSync(home, { recursive: true, force: true }); }
});

test('QR13 — a 401, a 500 and a 429 come back as answered requests with their status (the caller decides F4/F6/reading)', async () => {
  for (const [status, headers] of [[401, {}], [500, {}], [429, FULL()], [200, {}]]) {
    const srv = await startServer({ status, headers, body: '{"error":"synthetic"}' });
    try {
      const res = await SendQuotaRequest(fakeToken(), { endpoint: srv.endpoint });
      assert.equal(res.status, status);
      assert.ok(!res.unreachable);
      const reading = ReadingFromHeaders(res.headers);
      if (status === 429) assert.ok(reading.fiveHour && reading.sevenDay, 'a 429 at the cap carries the figures');
      else assert.deepEqual(reading, {}, `${status} without rate-limit headers carries no reading`);
    } finally { await srv.close(); }
  }
});

test('QR14 — nobody listening → unreachable with a detail that names the failure and never the token', async () => {
  const endpoint = await closedPortEndpoint();
  const tok = fakeToken();
  const res = await SendQuotaRequest(tok, { endpoint });
  assert.ok(res.unreachable, `unreachable: ${JSON.stringify(res)}`);
  assert.equal(typeof res.detail, 'string');
  assert.ok(res.detail.length > 0);
  assert.ok(!res.detail.includes(tok));
  assert.ok(!('status' in res) || res.status == null, 'no status without an answer');
});

test('QR15 — a server that never answers is abandoned at the 20-second bound, unreachable', { timeout: 60000 }, async () => {
  const srv = await startServer({ hang: true });
  try {
    const t0 = Date.now();
    const res = await SendQuotaRequest(fakeToken(), { endpoint: srv.endpoint });
    const took = Date.now() - t0;
    assert.ok(res.unreachable, `unreachable: ${JSON.stringify(res)}`);
    assert.equal(typeof res.detail, 'string');
    assert.ok(took >= PROBE_TIMEOUT_MS - 1000, `waited for the bound (${took} ms)`);
    assert.ok(took < PROBE_TIMEOUT_MS + 10000, `and not much longer (${took} ms)`);
  } finally { await srv.close(); }
});

// ─────────────────────────────────────────────────────────────────────────────────────────────────
// Source invariants (spec §2.5 "Never, in either caller", §10 invariants).
// ─────────────────────────────────────────────────────────────────────────────────────────────────

test('QR16 — quota-request.mjs writes nothing, writes no Keychain entry, imports only Node built-ins and public modules', () => {
  const src = readFileSync(REQ_SRC_PATH, 'utf8');
  const code = src.split('\n').filter((l) => !/^\s*\/\//.test(l)).join('\n');
  for (const re of [/\bwriteFileSync\b/, /\bappendFileSync\b/, /\bwriteFile\b/, /\bappendFile\b/, /\brenameSync\b/, /\bunlinkSync\b/, /add-generic-password/, /delete-generic-password/, /console\.(log|error|warn)\(/]) {
    assert.ok(!re.test(code), `quota-request.mjs must not use ${re}`);
  }
  const specs = [...code.matchAll(/\bfrom\s+['"]([^'"]+)['"]|\bimport\(\s*['"]([^'"]+)['"]\s*\)/g)].map((m) => m[1] ?? m[2]);
  assert.ok(specs.length > 0, 'vacuity guard: the module imports something');
  for (const s of specs) {
    if (s.startsWith('node:')) continue;
    assert.ok(s.startsWith('./'), `only Node built-ins and sibling modules: ${s}`);
    assert.notEqual(s, './quota-probe.mjs', 'the public module must not import the private probe');
    assert.ok(existsSync(join(REPO, 'home', s.slice(2))), `imported sibling exists: ${s}`);
  }
  // The manifest ships in both checkouts (the exporter copies it into the kit), so this runs in both.
  const manifestPath = join(REPO, 'manifest.public.json');
  assert.ok(existsSync(manifestPath), 'manifest.public.json is missing — it is the list of what the public kit ships, and the installer reads it in both checkouts');
  const shipped = new Set(JSON.parse(readFileSync(manifestPath, 'utf8')).files.map((f) => f.source));
  for (const s of specs.filter((x) => x.startsWith('./'))) {
    assert.ok(shipped.has(`home/${s.slice(2)}`), `quota-request.mjs imports ${s}, which the public kit does not ship`);
  }
  assert.ok(shipped.has('home/quota-request.mjs'), 'the kit ships quota-request.mjs');
});
