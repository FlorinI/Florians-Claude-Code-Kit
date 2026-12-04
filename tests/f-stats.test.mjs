// f-stats — `/f-stats`: the session's status-line figures as a markdown table, rebuilt from the
// transcript, with one quota request (sprint 261203-f-stats, spec §2.1–§2.4, §4, S2; acceptance
// examples E1, E10, E11, E13–E24, E26).
//
// THREE KINDS OF ROW.
//   • The payload builder (spec §2.2) is driven directly: every field, from synthetic transcripts.
//   • The script's wiring is driven end to end with a STUB status line: home/*.mjs is copied into the
//     sandbox and statusline.mjs replaced by a stub that prints the arguments and the payload it was
//     handed, so the rows see exactly what /f-stats sends to the renderer.
//   • Every failure state F1–F8 and the happy path run the REAL script and the REAL renderer against
//     a sandbox config home and a node:http server on 127.0.0.1, reached through the loopback-only
//     CC_QUOTA_PROBE_BASE_URL seam.
//
// NO ROW MAKES A REAL API REQUEST OR READS A REAL LOGIN. CC_QUOTA_PROBE_BASE_URL always points at a
// loopback server or a closed loopback port; CLAUDE_CONFIG_DIR, USERPROFILE and HOME always point
// into a sandbox under os.tmpdir(); the session's own CLAUDE_CODE_SESSION_ID / CLAUDE_PROJECT_DIR
// and any CLAUDE_CODE_OAUTH_TOKEN are scrubbed (a row that tests the variable sets a fake one). The
// one row that runs the real script with CLAUDE_CONFIG_DIR unset (the macOS wording) skips on a real
// Mac, where it would ask the real Keychain.
//
// THE COMMAND FILE (S1, spec §12 rulings F and H1) is pinned here too, because it ships with the
// script: its default home works when substituted into the quoted command in a POSIX shell, and its
// `allowed-tools` line pre-approves f-stats.mjs and nothing wider.
//
// NAMES THIS FILE ASSUMES from home/f-stats.mjs (the spec leaves them open; these are the build's):
//   buildPayload({ sessionId, transcriptPath, fallbackCwd, settingsModel, rateLimits }),
//   displayNameFromId(id), contextWindowSize(ctxTokens, settingsModel).
// The messages are asserted as the spec words them (§4), not through the build's formatters.

import { test, before } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  copyFileSync, existsSync, mkdirSync, readFileSync, readdirSync, realpathSync, statSync, symlinkSync, writeFileSync,
} from 'node:fs';
import { basename, delimiter, dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { buildPayload, displayNameFromId, contextWindowSize } from '../home/f-stats.mjs';
import {
  SID, NOW, PLAIN_LEG, mkSandbox, writeSession, mainTranscriptLines, fullSessionSpec, syntheticPlaceholder,
  fakeToken, credentialsBody,
} from './fixtures/f-stats/session-builder.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO = resolve(HERE, '..');
const HOME_SRC = join(REPO, 'home');
const FSTATS = join(HOME_SRC, 'f-stats.mjs');
const SL = join(HOME_SRC, 'statusline.mjs');

const F1 = '/f-stats could not identify this session: CLAUDE_CODE_SESSION_ID is not set. Claude Code sets it in the shells it starts for its tools, so run /f-stats inside a Claude Code session.';
const F4 = 'Quota left out: the saved Claude Code login was refused as expired (HTTP 401). Run /f-stats again after your next message; Claude Code renews the login as it works.';
const PROBE_BODY_JSON = '{"model":"claude-haiku-4-5","max_tokens":1,"system":"say ok","thinking":{"type":"disabled"},"messages":[{"role":"user","content":"x"}]}';
const ORANGE = '\u{1F7E0}';
const QUOTA_LABELS = ['5-hour quota', '5-hour runway', '7-day quota', '7-day runway'];

const reEsc = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
// `<home>/projects` and `<home>/.credentials.json`: the home as the OS prints it, then either separator.
const underHome = (home, rest) => `${reEsc(home)}[\\\\/]${reEsc(rest)}`;

// ── the quota server ─────────────────────────────────────────────────────────────────────────────
const H = (w, kind) => `anthropic-ratelimit-unified-${w}-${kind}`;
// Resets are computed from the FROZEN clock the script and the renderer both run on.
const HEADERS = {
  FULL: { [H('5h', 'utilization')]: '0.72', [H('5h', 'reset')]: String(NOW + 7020), [H('7d', 'utilization')]: '0.34', [H('7d', 'reset')]: String(NOW + 241920) },
  SEVEN_ONLY: { [H('7d', 'utilization')]: '0.34', [H('7d', 'reset')]: String(NOW + 241920) },
  AT_CAP: { [H('5h', 'utilization')]: '1.0', [H('5h', 'reset')]: String(NOW + 720), [H('7d', 'utilization')]: '0.61', [H('7d', 'reset')]: String(NOW + 241920) },
};
async function startServer({ status = 200, headers = {}, body = '{"ok":true}', hang = false } = {}) {
  const requests = [];
  const server = createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      requests.push({ method: req.method, url: req.url, headers: { ...req.headers }, body: Buffer.concat(chunks).toString('utf8') });
      if (hang) return;
      res.writeHead(status, { 'content-type': 'application/json', ...headers });
      res.end(body);
    });
  });
  await new Promise((ok) => server.listen(0, '127.0.0.1', ok));
  const { port } = server.address();
  return {
    requests, url: `http://127.0.0.1:${port}`,
    close: () => new Promise((ok) => { server.closeAllConnections?.(); server.close(() => ok()); }),
  };
}
let DEAD_URL; // a loopback port nobody listens on: the default for every row, so nothing can reach the real API
before(async () => {
  const s = createServer(() => {});
  await new Promise((ok) => s.listen(0, '127.0.0.1', ok));
  DEAD_URL = `http://127.0.0.1:${s.address().port}`;
  await new Promise((ok) => s.close(() => ok()));
});

// ── running the script ───────────────────────────────────────────────────────────────────────────
const SCRUB = ['CLAUDE_CONFIG_DIR', 'CLAUDE_CODE_SESSION_ID', 'CLAUDE_PROJECT_DIR', 'CC_QUOTA_PROBE_BASE_URL', 'CLAUDE_CODE_OAUTH_TOKEN',
  'CLAUDE_CODE_AUTO_COMPACT_WINDOW', 'DISABLE_COMPACT', 'DISABLE_AUTO_COMPACT', 'CLAUDE_STATUSLINE_DEBUG',
  'CLAUDE_SL_TRANSCRIPT_MAXBYTES', 'CLAUDE_AUTOCOMPACT_PCT_OVERRIDE', 'NODE_TEST_CONTEXT', 'NODE_TEST_WORKER_ID', 'NODE_OPTIONS'];
function envFor(sb, { sid = SID, baseUrl, configDir = sb.home, extra = {} } = {}) {
  const env = { ...process.env, USERPROFILE: sb.profile, HOME: sb.profile, TZ: 'UTC', CLAUDE_SL_NOW_EPOCH: String(NOW), CLAUDE_SL_DIALOGUE_PROBE: 'off' };
  for (const k of SCRUB) delete env[k];
  if (configDir !== null) env.CLAUDE_CONFIG_DIR = configDir;
  if (sid !== null) env.CLAUDE_CODE_SESSION_ID = sid;
  env.CC_QUOTA_PROBE_BASE_URL = baseUrl ?? DEAD_URL;
  return Object.assign(env, extra);
}
// Spawned and awaited, never spawnSync: the quota server lives in this process's event loop.
function runFStats(sb, { script = FSTATS, nodeArgs = [], cwd = sb.elsewhere, ...envOpts } = {}) {
  return new Promise((ok, fail) => {
    const child = spawn(process.execPath, [...nodeArgs, script], { env: envFor(sb, envOpts), cwd, stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '', stderr = '';
    child.stdout.setEncoding('utf8'); child.stderr.setEncoding('utf8');
    child.stdout.on('data', (d) => { stdout += d; });
    child.stderr.on('data', (d) => { stderr += d; });
    child.on('error', fail);
    child.on('close', (status) => ok({ status, stdout, stderr }));
  });
}

// ── reading the output ───────────────────────────────────────────────────────────────────────────
function cells(line) {
  return line.slice(1, -1).split(/(?<!\\)\|/).map((c) => c.trim().replace(/\\\|/g, '|'));
}
// The table, then — when there is one — one blank line and the quota line. Nothing else.
function splitOutput(stdout) {
  const lines = stdout.replace(/\r\n/g, '\n').split('\n');
  while (lines.length && lines[lines.length - 1] === '') lines.pop();
  let quotaLine = null;
  let tableLines = lines;
  if (lines.length && lines[lines.length - 1].startsWith('Quota left out:')) {
    quotaLine = lines[lines.length - 1];
    assert.equal(lines[lines.length - 2], '', `one blank line between the table and the quota line:\n${stdout}`);
    tableLines = lines.slice(0, -2);
  }
  for (const l of tableLines) assert.ok(l.startsWith('|') && l.endsWith('|'), `only table lines before the quota line, got ${JSON.stringify(l)}\n${stdout}`);
  assert.equal(tableLines[0], '| Item | Value |', 'the table starts with its header');
  const rows = tableLines.slice(2).map((l) => { const c = cells(l); return { label: c[0], value: c[1] }; });
  return { quotaLine, rows, labels: rows.map((r) => r.label), get: (label) => rows.find((r) => r.label === label)?.value };
}

// ── sandbox helpers ──────────────────────────────────────────────────────────────────────────────
function walkFiles(root) {
  const out = [];
  const walk = (d) => { for (const e of readdirSync(d, { withFileTypes: true })) { const p = join(d, e.name); if (e.isDirectory()) walk(p); else out.push(p); } };
  walk(root);
  return out;
}
function snapshotTree(root) {
  const out = {};
  for (const p of walkFiles(root)) {
    const st = statSync(p);
    out[relative(root, p).replace(/\\/g, '/')] = { size: st.size, mtimeMs: st.mtimeMs, sha: createHash('sha256').update(readFileSync(p)).digest('hex') };
  }
  return out;
}
function withCredentials(home, label) {
  const token = fakeToken(label);
  mkdirSync(home, { recursive: true });
  writeFileSync(join(home, '.credentials.json'), credentialsBody(token), 'utf8');
  return token;
}
// E23: the token appears nowhere — not in the reply, not in stderr, not in any file but the one it
// was read from.
function assertTokenNowhere(token, res, root) {
  assert.ok(!res.stdout.includes(token), 'the token is not in stdout');
  assert.ok(!res.stderr.includes(token), 'the token is not in stderr');
  for (const f of walkFiles(root)) {
    if (basename(f) === '.credentials.json') continue;
    assert.ok(!readFileSync(f, 'latin1').includes(token), `the token is not in ${f}`);
  }
}
// F3 after spec §12 amendment E (E16's sentence is superseded): the line names every place the login
// was looked for, IN SEARCH ORDER — the CLAUDE_CODE_OAUTH_TOKEN variable, then (macOS, default home
// only) the Keychain, then `<home>/.credentials.json`. §12 gives no new sentence, so these rows pin
// the facts the line must carry and their order, not its words.
function assertF3(line, home, { keychain = false, unusable = false } = {}) {
  assert.equal(typeof line, 'string', 'an F3 line under the table');
  assert.ok(line.startsWith('Quota left out: ') && line.endsWith('.'), `one "Quota left out" sentence: ${line}`);
  const atVar = line.indexOf('CLAUDE_CODE_OAUTH_TOKEN');
  assert.ok(atVar >= 0, `F3 names the environment variable it looked at: ${line}`);
  const fileMatch = new RegExp(underHome(home, '.credentials.json')).exec(line);
  assert.ok(fileMatch, `F3 names the credentials file: ${line}`);
  assert.ok(atVar < fileMatch.index, `F3 names the variable before the file (search order): ${line}`);
  if (keychain) {
    const atKc = line.indexOf('macOS Keychain');
    assert.ok(atKc >= 0, `macOS, default home: F3 names the Keychain: ${line}`);
    assert.ok(atVar < atKc && atKc < fileMatch.index, `search order: the variable, the Keychain, then the file: ${line}`);
  } else assert.ok(!/Keychain/.test(line), `no Keychain is named where none was asked: ${line}`);
  if (unusable) assert.match(line, /holds no usable access token/, `a file without a usable token says so: ${line}`);
  else assert.match(line, /^Quota left out: no Claude Code login found\b/, line);
}
const sameSession = (sb) => writeSession(sb.home, fullSessionSpec({ cwd: sb.proj, agents: 2 }));
// `cwd: null` / `version: null` → no transcript line carries that key.
const smallSession = (sb, { legs, model, cwd = sb.proj, version = '2.1.209', home = sb.home } = {}) => writeSession(home, {
  lines: mainTranscriptLines({
    legs: legs ?? [{ ...PLAIN_LEG }, { ...PLAIN_LEG }, { ...PLAIN_LEG }],
    model,
    cwdFor: () => (cwd === null ? undefined : cwd),
    versionFor: () => (version === null ? undefined : version),
  }),
});

// A copy of home/*.mjs with the status line replaced by a stub that reports what it was handed.
const STUB = `import { readFileSync } from 'node:fs';
const input = readFileSync(0, 'utf8');
process.stdout.write('STUB-ARGV ' + JSON.stringify(process.argv.slice(2)) + '\\n');
process.stdout.write('STUB-PAYLOAD ' + JSON.stringify(JSON.parse(input)) + '\\n');
`;
function stubKit(sb) {
  const kit = join(sb.root, 'kit');
  mkdirSync(kit);
  for (const f of readdirSync(HOME_SRC)) if (f.endsWith('.mjs')) copyFileSync(join(HOME_SRC, f), join(kit, f));
  writeFileSync(join(kit, 'statusline.mjs'), STUB, 'utf8');
  return join(kit, 'f-stats.mjs');
}
const stubbed = (stdout) => ({
  argv: JSON.parse(/^STUB-ARGV (.*)$/m.exec(stdout)?.[1] ?? 'null'),
  payload: JSON.parse(/^STUB-PAYLOAD (.*)$/m.exec(stdout)?.[1] ?? 'null'),
});
// Symlink-insensitive: a child's process.cwd() is the real path (macOS: /private/var/... for a
// sandbox made under /var/...), so both sides go through realpath when they exist.
const realOrResolved = (p) => { try { return realpathSync.native(p); } catch { return resolve(p); } };
const samePath = (a, b) => (process.platform === 'win32'
  ? realOrResolved(a).toLowerCase() === realOrResolved(b).toLowerCase()
  : realOrResolved(a) === realOrResolved(b));

// ─────────────────────────────────────────────────────────────────────────────────────────────────
// The payload (spec §2.2), from the builder directly.
// ─────────────────────────────────────────────────────────────────────────────────────────────────

test('PB1 — every §2.2 field from a transcript: newest real leg, last cwd/version, last title, nothing invented', () => {
  const sb = mkSandbox();
  try {
    const oldCwd = join(sb.root, 'old-cwd');
    const lines = mainTranscriptLines({
      legs: [
        { model: 'claude-sonnet-5-5', ...PLAIN_LEG },
        { ...PLAIN_LEG },
        { inT: 5, cw: 1200, cr: 140000, out: 2000 },
      ],
      cwdFor: (i) => (i === 0 ? oldCwd : i === 1 ? sb.proj : undefined),
      versionFor: (i) => (i === 0 ? '2.1.100' : i === 1 ? '2.1.209' : undefined),
      titles: ['First synthetic title', 'Second synthetic title'],
      tail: [syntheticPlaceholder()],
    });
    const tp = writeSession(sb.home, { lines });
    const p = buildPayload({ sessionId: SID, transcriptPath: tp, fallbackCwd: sb.elsewhere, settingsModel: null, rateLimits: null });
    assert.equal(p.session_id, SID);
    assert.equal(p.transcript_path, tp);
    assert.equal(p.cwd, sb.proj, 'the cwd of the last line that carries one');
    assert.equal(p.workspace?.current_dir, sb.proj);
    assert.equal(p.version, '2.1.209', 'the version of the last line that carries one');
    assert.equal(p.model?.id, 'claude-opus-4-8', 'the newest real leg — the <synthetic> placeholder after it is not a leg');
    assert.equal(p.model?.display_name, 'Opus 4.8');
    assert.equal(p.context_window?.total_input_tokens, 141205, 'input + cache write + cache read of the newest leg');
    assert.equal(p.context_window?.context_window_size ?? null, null, 'below 200k with no [1m] setting: unknown');
    assert.equal(p.context_window?.used_percentage ?? null, null, 'no percentage without a window');
    assert.equal(p.cost?.total_cost_usd, undefined, 'no cost: table mode prices the session');
    assert.equal(p.effort, undefined, 'effort is not in the transcript');
    assert.equal(p.thinking, undefined);
    assert.equal(p.output_style, undefined);
    assert.ok(!('fast_mode' in p), 'not a fast leg → not sent');
    assert.equal(p.session_name, 'Second synthetic title', 'the last custom title');
    assert.ok(!('rate_limits' in p), 'no reading → no rate_limits key');
  } finally { sb.cleanup(); }
});

test('PB2 — no line carries a cwd or a version: the script\'s working directory, and no version', () => {
  const sb = mkSandbox();
  try {
    const tp = smallSession(sb, { cwd: null, version: null });
    const p = buildPayload({ sessionId: SID, transcriptPath: tp, fallbackCwd: sb.elsewhere });
    assert.equal(p.cwd, sb.elsewhere);
    assert.equal(p.workspace?.current_dir, sb.elsewhere);
    assert.ok(!('version' in p) || p.version == null, 'no version → the Model row leaves it out');
    assert.ok(!('session_name' in p) || p.session_name == null, 'no title → no session_name');
  } finally { sb.cleanup(); }
});

test('PB3 — the display name from the id: drop `claude-`, drop a trailing date, family capitalized, version dotted; other shapes as is', () => {
  const rows = [
    ['claude-opus-4-8', 'Opus 4.8'],
    ['claude-opus-4-8-20260115', 'Opus 4.8'],
    ['claude-sonnet-5-5', 'Sonnet 5.5'],
    ['claude-haiku-4-5-20251001', 'Haiku 4.5'],
    ['claude-fable-5-2', 'Fable 5.2'],
    ['claude-opus-5', 'Opus 5'],
    ['some-other-model', 'some-other-model'],
    ['gpt-zz-1', 'gpt-zz-1'],
  ];
  for (const [id, name] of rows) assert.equal(displayNameFromId(id), name, id);
  // And through the builder, for one dated id.
  const sb = mkSandbox();
  try {
    const tp = smallSession(sb, { model: 'claude-haiku-4-5-20251001' });
    const p = buildPayload({ sessionId: SID, transcriptPath: tp, fallbackCwd: sb.elsewhere });
    assert.deepEqual(p.model, { id: 'claude-haiku-4-5-20251001', display_name: 'Haiku 4.5' });
  } finally { sb.cleanup(); }
});

test('PB4 — the window rule (§2.4): above 200,000 → 1M; a [1m] settings model → 1M; otherwise unknown, never 200k', () => {
  assert.equal(contextWindowSize(200001, null), 1000000);
  assert.equal(contextWindowSize(200000, null), null, 'exactly 200,000 fits a 200k window: not proof');
  assert.equal(contextWindowSize(140605, 'opus[1m]'), 1000000);
  assert.equal(contextWindowSize(140605, 'claude-sonnet-5-5[1m]'), 1000000);
  assert.equal(contextWindowSize(140605, 'opus'), null);
  assert.equal(contextWindowSize(140605, null), null);
  const sb = mkSandbox();
  try {
    const big = smallSession(sb, { legs: [{ ...PLAIN_LEG }, { cr: 200001, out: 10 }] });
    let p = buildPayload({ sessionId: SID, transcriptPath: big, fallbackCwd: sb.elsewhere });
    assert.equal(p.context_window.context_window_size, 1000000);
    assert.ok(Math.abs(p.context_window.used_percentage - 20.0001) < 1e-9, `used % = tokens ÷ window × 100: ${p.context_window.used_percentage}`);
    const small = smallSession(sb, { legs: [{ cr: 200000, out: 10 }] });
    p = buildPayload({ sessionId: SID, transcriptPath: small, fallbackCwd: sb.elsewhere, settingsModel: 'opus' });
    assert.equal(p.context_window.context_window_size ?? null, null);
    p = buildPayload({ sessionId: SID, transcriptPath: small, fallbackCwd: sb.elsewhere, settingsModel: 'opus[1m]' });
    assert.equal(p.context_window.context_window_size, 1000000);
    assert.equal(p.context_window.used_percentage, 20);
  } finally { sb.cleanup(); }
});

test('PB5 — fast mode: only the NEWEST leg\'s speed counts', () => {
  const sb = mkSandbox();
  try {
    let tp = smallSession(sb, { legs: [{ ...PLAIN_LEG }, { ...PLAIN_LEG, speed: 'fast' }] });
    assert.equal(buildPayload({ sessionId: SID, transcriptPath: tp, fallbackCwd: sb.elsewhere }).fast_mode, true);
    tp = smallSession(sb, { legs: [{ ...PLAIN_LEG, speed: 'fast' }, { ...PLAIN_LEG, speed: 'standard' }] });
    assert.ok(!('fast_mode' in buildPayload({ sessionId: SID, transcriptPath: tp, fallbackCwd: sb.elsewhere })), 'an older fast leg sends nothing');
  } finally { sb.cleanup(); }
});

test('PB6 — a transcript with no leg yet: no model, no context; a reading still enters as rate_limits', () => {
  const sb = mkSandbox();
  try {
    const tp = writeSession(sb.home, { lines: [{ type: 'user', cwd: sb.proj, version: '2.1.209', timestamp: '2026-11-30T11:00:00.000Z', message: { role: 'user', content: 'hello' } }] });
    const rl = { five_hour: { used_percentage: 72, resets_at: NOW + 7020 } };
    const p = buildPayload({ sessionId: SID, transcriptPath: tp, fallbackCwd: sb.elsewhere, rateLimits: rl });
    assert.equal(p.model?.id, undefined);
    assert.equal(p.context_window?.total_input_tokens, undefined);
    assert.deepEqual(p.rate_limits, rl);
  } finally { sb.cleanup(); }
});

// ─────────────────────────────────────────────────────────────────────────────────────────────────
// The wiring, through a stub status line.
// ─────────────────────────────────────────────────────────────────────────────────────────────────

test('SW1 — the script hands `statusline.mjs --table` (beside it) the rebuilt payload with the quota reading; no token on any command line', async () => {
  const sb = mkSandbox();
  const srv = await startServer({ headers: HEADERS.FULL });
  try {
    const token = withCredentials(sb.home, 'sw1');
    writeFileSync(join(sb.home, 'settings.json'), JSON.stringify({ model: 'opus[1m]' }), 'utf8');
    const tp = smallSession(sb, { cwd: null });
    const script = stubKit(sb);
    const res = await runFStats(sb, { script, baseUrl: srv.url });
    assert.equal(res.status, 0, res.stderr);
    const { argv, payload } = stubbed(res.stdout);
    assert.deepEqual(argv, ['--table'], 'the status line runs in table mode, with nothing else on its command line');
    assert.equal(payload.session_id, SID);
    assert.ok(samePath(payload.transcript_path, tp), 'the transcript found under the config home');
    assert.ok(samePath(payload.cwd, sb.elsewhere), 'no cwd in the transcript → the script\'s working directory');
    assert.equal(payload.context_window.context_window_size, 1000000, 'the [1m] model in the config home\'s settings.json');
    assert.deepEqual(payload.rate_limits, {
      five_hour: { used_percentage: 72, resets_at: NOW + 7020 },
      seven_day: { used_percentage: 34, resets_at: NOW + 241920 },
    });
    assert.ok(!JSON.stringify(payload).includes(token), 'the token is not in the payload');
    assert.equal(srv.requests.length, 1, 'exactly one quota request');
    assert.equal(srv.requests[0].headers.authorization, `Bearer ${token}`, 'the login of this config home');
    assert.equal(srv.requests[0].body, PROBE_BODY_JSON, 'the probe\'s one-token request');
    assertTokenNowhere(token, res, sb.root);
  } finally { await srv.close(); sb.cleanup(); }
});

test('SW2 — a reply with only 7-day headers: the payload carries seven_day only, the quota file no 5-hour window', async () => {
  const sb = mkSandbox();
  const srv = await startServer({ headers: HEADERS.SEVEN_ONLY });
  try {
    withCredentials(sb.home, 'sw2');
    smallSession(sb);
    const res = await runFStats(sb, { script: stubKit(sb), baseUrl: srv.url });
    assert.equal(res.status, 0, res.stderr);
    const { payload } = stubbed(res.stdout);
    assert.deepEqual(Object.keys(payload.rate_limits), ['seven_day']);
    const q = JSON.parse(readFileSync(join(sb.home, 'statusline-quota.json'), 'utf8'));
    assert.equal(q.sevenDay.usedPercentage, 34);
    assert.ok(!q.fiveHour, 'no 5-hour window stored');
  } finally { await srv.close(); sb.cleanup(); }
});

// A config home reached through a link (a dotfiles symlink, a Windows junction; on macOS the temp
// folder itself sits behind /var → /private/var): the script must still know it was run, and answer.
test('SW3 — run through a linked folder, the script still answers (here: the F1 sentence), never a silent empty exit', async () => {
  const sb = mkSandbox();
  try {
    const kit = dirname(stubKit(sb));
    const link = join(sb.root, 'kit-link');
    symlinkSync(kit, link, 'junction');
    const res = await runFStats(sb, { script: join(link, 'f-stats.mjs'), sid: null });
    assert.equal(res.status, 0, res.stderr);
    assert.equal(res.stdout.replace(/\r\n/g, '\n'), F1 + '\n', 'the F1 sentence, exactly as through the real path');
  } finally { sb.cleanup(); }
});

// ─────────────────────────────────────────────────────────────────────────────────────────────────
// End to end: the real script and the real renderer.
// ─────────────────────────────────────────────────────────────────────────────────────────────────

test('FS1 — E1: the happy path — one table, every row, no quota line; only the quota file is written; the token nowhere', async () => {
  const sb = mkSandbox();
  const srv = await startServer({ headers: HEADERS.FULL });
  try {
    const token = withCredentials(sb.home, 'fs1');
    writeFileSync(join(sb.home, 'settings.json'), JSON.stringify({ model: 'opus[1m]' }), 'utf8');
    sameSession(sb);
    const before = snapshotTree(sb.root);
    const res = await runFStats(sb, { baseUrl: srv.url });
    assert.equal(res.status, 0, res.stderr);
    assert.ok(!/\x1b/.test(res.stdout), 'no escape characters');
    const out = splitOutput(res.stdout);
    assert.equal(out.quotaLine, null, 'a reading → no "Quota left out" line');
    assert.deepEqual(out.labels, [
      'Verdict', 'Model', 'Cost', 'Context', 'Leg trend', '5-hour quota', '5-hour runway', '7-day quota', '7-day runway',
      'Sub-agents', 'Repo', 'Big leg 10', 'Status line build',
    ]);
    assert.equal(out.get('Model'), 'Opus 4.8 · Claude Code 2.1.209');
    assert.equal(out.get('Cost'), '$2.82 total · last leg $0.12 · next leg $0.10 · median of last 8 legs $0.10', 'list-priced (§2.3)');
    assert.equal(out.get('Context'), '100.0k of 1.00M tokens · auto-compact in 867.0k');
    assert.ok(out.get('5-hour quota').startsWith(ORANGE + ' `→72%▆▅61%←` time elapsed'), `E3 through the script: ${out.get('5-hour quota')}`);
    assert.equal(out.get('7-day quota'), '`→34%▃▅60%←` time elapsed');
    assert.equal(srv.requests.length, 1);
    // Writes: the quota file and nothing else.
    const after = snapshotTree(sb.root);
    const changed = Object.keys({ ...before, ...after }).filter((k) => JSON.stringify(before[k]) !== JSON.stringify(after[k]));
    assert.deepEqual(changed, ['profile/.claude/statusline-quota.json'], 'only the quota file appears');
    const q = JSON.parse(readFileSync(join(sb.home, 'statusline-quota.json'), 'utf8'));
    assert.equal(q.schema, 2);
    assert.equal(q.fiveHour.usedPercentage, 72);
    assert.equal(q.sevenDay.usedPercentage, 34);
    assertTokenNowhere(token, res, sb.root);
  } finally { await srv.close(); sb.cleanup(); }
});

test('FS2 — E14 / F1: no session id → the F1 sentence, no table, no request', async () => {
  const sb = mkSandbox();
  const srv = await startServer({ headers: HEADERS.FULL });
  try {
    withCredentials(sb.home, 'fs2');
    sameSession(sb);
    const res = await runFStats(sb, { sid: null, baseUrl: srv.url });
    assert.equal(res.status, 0, res.stderr);
    assert.equal(res.stdout.trim(), F1);
    assert.equal(srv.requests.length, 0, 'nothing is sent');
    assert.ok(!existsSync(join(sb.home, 'statusline-quota.json')));
  } finally { await srv.close(); sb.cleanup(); }
});

test('FS3 — E15 / F2: no transcript for the id → the F2 sentence naming the id\'s first 8 characters and the home, no table, no request', async () => {
  const sb = mkSandbox();
  const srv = await startServer({ headers: HEADERS.FULL });
  try {
    withCredentials(sb.home, 'fs3');
    const sid = '1a2b3c4d-0000-4000-8000-000000000000';
    // No projects folder at all, then a projects folder holding only another session.
    for (const setup of [() => {}, () => sameSession(sb)]) {
      setup();
      const res = await runFStats(sb, { sid, baseUrl: srv.url });
      assert.equal(res.status, 0, res.stderr);
      assert.match(res.stdout.trim(), new RegExp(`^/f-stats found no transcript for session 1a2b3c4d under ${underHome(sb.home, 'projects')}\\.$`));
      assert.ok(!res.stdout.includes('|'), 'no table');
    }
    assert.equal(srv.requests.length, 0);
  } finally { await srv.close(); sb.cleanup(); }
});

test('FS4 — E16 / F3 (as amended by §12 E): no variable, no credentials → the table without quota rows, then a no-login line naming the variable and the file; nothing sent', async () => {
  const sb = mkSandbox();
  const srv = await startServer({ headers: HEADERS.FULL });
  try {
    smallSession(sb);
    for (const extra of [{}, { CLAUDE_CODE_OAUTH_TOKEN: '' }]) {
      const res = await runFStats(sb, { baseUrl: srv.url, extra });
      assert.equal(res.status, 0, res.stderr);
      const out = splitOutput(res.stdout);
      for (const l of QUOTA_LABELS) assert.equal(out.get(l), undefined, `no ${l} row`);
      assertF3(out.quotaLine, sb.home);
    }
    assert.equal(srv.requests.length, 0);
    assert.ok(!existsSync(join(sb.home, '.credentials.json')), 'the credentials file is never created');
  } finally { await srv.close(); sb.cleanup(); }
});

test('FS5 — F3: a credentials file with no usable token → "holds no usable access token", naming the variable too', async () => {
  const sb = mkSandbox();
  try {
    smallSession(sb);
    for (const body of ['{ not json', JSON.stringify({ claudeAiOauth: { refreshToken: 'x' } })]) {
      writeFileSync(join(sb.home, '.credentials.json'), body, 'utf8');
      const before = readFileSync(join(sb.home, '.credentials.json'), 'utf8');
      const res = await runFStats(sb);
      assert.equal(res.status, 0, res.stderr);
      assertF3(splitOutput(res.stdout).quotaLine, sb.home, { unusable: true });
      assert.equal(readFileSync(join(sb.home, '.credentials.json'), 'utf8'), before, 'the file is never rewritten');
    }
  } finally { sb.cleanup(); }
});

test('FS6 — F3 on macOS with the default home: the line names the variable, the file and the Keychain', {
  skip: process.platform === 'darwin' && 'on a real Mac this row would ask the real Keychain',
}, async () => {
  const sb = mkSandbox();
  const srv = await startServer({ headers: HEADERS.FULL });
  try {
    smallSession(sb);
    // The script believes it runs on macOS; the Keychain command does not exist here, so the read
    // falls through to the (absent) file.
    const preload = join(sb.root, 'as-darwin.mjs');
    writeFileSync(preload, "Object.defineProperty(process, 'platform', { value: 'darwin' });\n", 'utf8');
    const res = await runFStats(sb, { configDir: null, baseUrl: srv.url, nodeArgs: ['--import', pathToFileURL(preload).href] });
    assert.equal(res.status, 0, res.stderr);
    assertF3(splitOutput(res.stdout).quotaLine, sb.home, { keychain: true });
    assert.equal(srv.requests.length, 0);
  } finally { await srv.close(); sb.cleanup(); }
});

test('FS7 — E17 / F4: 401 without quota headers → the table, then the expired-login line', async () => {
  const sb = mkSandbox();
  const srv = await startServer({ status: 401, body: '{"error":"synthetic"}' });
  try {
    const token = withCredentials(sb.home, 'fs7');
    smallSession(sb);
    const res = await runFStats(sb, { baseUrl: srv.url });
    assert.equal(res.status, 0, res.stderr);
    const out = splitOutput(res.stdout);
    for (const l of QUOTA_LABELS) assert.equal(out.get(l), undefined);
    assert.equal(out.quotaLine, F4);
    assert.ok(!existsSync(join(sb.home, 'statusline-quota.json')), 'no reading, no write');
    assertTokenNowhere(token, res, sb.root);
  } finally { await srv.close(); sb.cleanup(); }
});

test('FS8 — E19 / F6: 500 (and a 200) without quota headers → "answered with HTTP <status> and no quota figures"', async () => {
  for (const status of [500, 200]) {
    const sb = mkSandbox();
    const srv = await startServer({ status, body: '{"error":"synthetic"}' });
    try {
      const token = withCredentials(sb.home, `fs8-${status}`);
      smallSession(sb);
      const res = await runFStats(sb, { baseUrl: srv.url });
      assert.equal(res.status, 0, res.stderr);
      const out = splitOutput(res.stdout);
      for (const l of QUOTA_LABELS) assert.equal(out.get(l), undefined);
      assert.equal(out.quotaLine, `Quota left out: the quota request was answered with HTTP ${status} and no quota figures.`);
      assertTokenNowhere(token, res, sb.root);
    } finally { await srv.close(); sb.cleanup(); }
  }
});

test('FS9 — a 429 that carries the quota headers is a reading: the quota rows print, at the cap', async () => {
  const sb = mkSandbox();
  const srv = await startServer({ status: 429, headers: HEADERS.AT_CAP, body: '{"error":"synthetic"}' });
  try {
    withCredentials(sb.home, 'fs9');
    smallSession(sb);
    const res = await runFStats(sb, { baseUrl: srv.url });
    assert.equal(res.status, 0, res.stderr);
    const out = splitOutput(res.stdout);
    assert.equal(out.quotaLine, null);
    assert.ok(out.get('5-hour quota').startsWith(ORANGE + ' ') && out.get('5-hour quota').endsWith('cap reached'), out.get('5-hour quota'));
    assert.match(out.get('5-hour runway'), /^on credits, or blocked til reset · resets \S+$/, 'E8 through the script');
  } finally { await srv.close(); sb.cleanup(); }
});

test('FS10 — E18 / F5 (gate H3): nobody listening → "got no answer (request failed: …)" naming the underlying error code', async () => {
  const sb = mkSandbox();
  try {
    const token = withCredentials(sb.home, 'fs10');
    smallSession(sb);
    const res = await runFStats(sb); // DEAD_URL
    assert.equal(res.status, 0, res.stderr);
    const out = splitOutput(res.stdout);
    for (const l of QUOTA_LABELS) assert.equal(out.get(l), undefined);
    assert.match(out.quotaLine, /^Quota left out: the quota request got no answer \(request failed: .+\)\.$/);
    // Node's fetch always says `fetch failed`; the cause (here a refused loopback port) is the part a
    // reader can act on.
    assert.match(out.quotaLine, /ECONNREFUSED/, `H3: the reason names the network error, not only "fetch failed": ${out.quotaLine}`);
    assertTokenNowhere(token, res, sb.root);
  } finally { sb.cleanup(); }
});

test('FS10b — §12 E: CLAUDE_CODE_OAUTH_TOKEN set → its token is sent, first, ahead of the file; empty → the file; the token appears nowhere', async () => {
  const sb = mkSandbox();
  const srv = await startServer({ headers: HEADERS.FULL });
  try {
    smallSession(sb);
    // 1. The variable alone, no credentials file: the desktop app's case (gate H2).
    const envTok = fakeToken('env-only');
    let res = await runFStats(sb, { baseUrl: srv.url, extra: { CLAUDE_CODE_OAUTH_TOKEN: envTok } });
    assert.equal(res.status, 0, res.stderr);
    let out = splitOutput(res.stdout);
    assert.equal(out.quotaLine, null, 'a reading → no "Quota left out" line');
    assert.ok(out.get('5-hour quota'), 'the quota rows print');
    assert.equal(srv.requests.length, 1);
    assert.equal(srv.requests[0].headers.authorization, `Bearer ${envTok}`, 'the variable\'s token is the one sent');
    assert.ok(!existsSync(join(sb.home, '.credentials.json')), 'the credentials file is never created');
    assertTokenNowhere(envTok, res, sb.root);

    // 2. The variable and a file with another token: the variable wins.
    const fileTok = withCredentials(sb.home, 'file-beside-env');
    const envTok2 = fakeToken('env-first');
    res = await runFStats(sb, { baseUrl: srv.url, extra: { CLAUDE_CODE_OAUTH_TOKEN: envTok2 } });
    assert.equal(res.status, 0, res.stderr);
    assert.equal(srv.requests.length, 2);
    assert.equal(srv.requests[1].headers.authorization, `Bearer ${envTok2}`, 'the variable comes before the file');
    assertTokenNowhere(envTok2, res, sb.root);
    assertTokenNowhere(fileTok, res, sb.root);

    // 3. An empty variable is not a login: the file's token is sent.
    res = await runFStats(sb, { baseUrl: srv.url, extra: { CLAUDE_CODE_OAUTH_TOKEN: '' } });
    assert.equal(res.status, 0, res.stderr);
    assert.equal(srv.requests.length, 3);
    assert.equal(srv.requests[2].headers.authorization, `Bearer ${fileTok}`, 'an empty variable falls through to the file');
    assertTokenNowhere(fileTok, res, sb.root);
  } finally { await srv.close(); sb.cleanup(); }
});

test('FS10c — §12 E: a refused login from the variable → the F4 line, and the token appears nowhere', async () => {
  const sb = mkSandbox();
  const srv = await startServer({ status: 401, body: '{"error":"synthetic"}' });
  try {
    smallSession(sb);
    const envTok = fakeToken('env-401');
    const res = await runFStats(sb, { baseUrl: srv.url, extra: { CLAUDE_CODE_OAUTH_TOKEN: envTok } });
    assert.equal(res.status, 0, res.stderr);
    const out = splitOutput(res.stdout);
    assert.ok(out.quotaLine && out.quotaLine.startsWith('Quota left out: '), `a quota line: ${res.stdout}`);
    assert.match(out.quotaLine, /HTTP 401/);
    assert.ok(!out.quotaLine.includes(envTok));
    assertTokenNowhere(envTok, res, sb.root);
  } finally { await srv.close(); sb.cleanup(); }
});

test('FS11 — E18 / F5: a server that never answers → after 20 s, "got no answer (no answer within 20 s)"', { timeout: 90000 }, async () => {
  const sb = mkSandbox();
  const srv = await startServer({ hang: true });
  try {
    withCredentials(sb.home, 'fs11');
    smallSession(sb);
    const t0 = Date.now();
    const res = await runFStats(sb, { baseUrl: srv.url });
    assert.equal(res.status, 0, res.stderr);
    assert.ok(Date.now() - t0 >= 19000, 'it waited for the bound');
    const out = splitOutput(res.stdout);
    for (const l of QUOTA_LABELS) assert.equal(out.get(l), undefined);
    assert.equal(out.quotaLine, 'Quota left out: the quota request got no answer (no answer within 20 s).');
  } finally { await srv.close(); sb.cleanup(); }
});

test('FS12 — E10: a plan without a 5-hour window → "none on this plan", no 5-hour runway, the 7-day rows normal', async () => {
  const sb = mkSandbox();
  const srv = await startServer({ headers: HEADERS.SEVEN_ONLY });
  try {
    withCredentials(sb.home, 'fs12');
    smallSession(sb);
    const out = splitOutput((await runFStats(sb, { baseUrl: srv.url })).stdout);
    assert.equal(out.get('5-hour quota'), 'none on this plan');
    assert.equal(out.get('5-hour runway'), undefined);
    assert.equal(out.get('7-day quota'), '`→34%▃▅60%←` time elapsed');
    assert.ok(out.get('7-day runway'));
  } finally { await srv.close(); sb.cleanup(); }
});

test('FS13 — E11: a newest reply at 312,400 tokens proves the 1M window', async () => {
  const sb = mkSandbox();
  try {
    smallSession(sb, { legs: [{ ...PLAIN_LEG }, { cr: 312400, out: 2000 }] });
    const out = splitOutput((await runFStats(sb)).stdout);
    assert.equal(out.get('Context'), '312.4k of 1.00M tokens · auto-compact in 654.6k');
  } finally { sb.cleanup(); }
});

test('FS14 — E20 / F7: 140,605 tokens and nothing proving the window → "window size unknown"; the Verdict still prints', async () => {
  const sb = mkSandbox();
  try {
    writeFileSync(join(sb.home, 'settings.json'), JSON.stringify({ model: 'opus' }), 'utf8');
    smallSession(sb, { legs: [{ ...PLAIN_LEG }, { inT: 5, cw: 600, cr: 140000, out: 2000 }] });
    const out = splitOutput((await runFStats(sb)).stdout);
    assert.equal(out.get('Context'), '140.6k tokens · window size unknown');
    assert.match(out.get('Verdict') ?? '', /^(Plenty of room|Getting deeper|Wind down soon|Time to hand over)/);
  } finally { sb.cleanup(); }
});

test('FS15 — E21 / F8: a model with no list price → "no list price for <id>"; no trend, sub-agent dollars or big legs', async () => {
  const sb = mkSandbox();
  try {
    const spec = fullSessionSpec({ cwd: sb.proj, agents: 2 });
    const lines = spec.lines.map((l) => (l.type === 'assistant' ? { ...l, message: { ...l.message, model: 'claude-nova-7' } } : l));
    writeSession(sb.home, { lines, agents: spec.agents });
    const out = splitOutput((await runFStats(sb)).stdout);
    assert.equal(out.get('Cost'), 'no list price for claude-nova-7');
    assert.equal(out.get('Leg trend'), undefined);
    assert.ok(!out.labels.some((l) => /^Big leg/.test(l)));
    const agents = out.get('Sub-agents');
    if (agents !== undefined) assert.ok(!agents.includes('$'), agents);
  } finally { sb.cleanup(); }
});

test('FS16 — E12: three sub-agents and one reply over three times the median', async () => {
  const sb = mkSandbox();
  try {
    writeSession(sb.home, fullSessionSpec({ cwd: sb.proj, agents: 3 }));
    const out = splitOutput((await runFStats(sb)).stdout);
    assert.equal(out.get('Sub-agents'), '3 agents · peak contexts 30.0k combined · $0.90 (29% of spend) · 4.0 legs per agent');
    assert.match(out.get('Big leg 10') ?? '', /^[◆❆] \$1\.10 generated ~42k output$/);
  } finally { sb.cleanup(); }
});

test('FS17 — E13: the newest reply ran in fast mode → the Flags row', async () => {
  const sb = mkSandbox();
  try {
    smallSession(sb, { legs: [{ ...PLAIN_LEG }, { ...PLAIN_LEG, speed: 'fast' }] });
    const out = splitOutput((await runFStats(sb)).stdout);
    assert.equal(out.get('Flags'), 'fast on · ⚠ $ excludes fast premium (understated)');
  } finally { sb.cleanup(); }
});

test('FS18 — E24: a second config home — its transcript, its login, only its quota file', async () => {
  const sb = mkSandbox();
  const srv = await startServer({ headers: HEADERS.FULL });
  try {
    // The default home (profile/.claude) holds the same session id on another model, and its own login.
    const defaultToken = withCredentials(sb.home, 'default-home');
    smallSession(sb, { model: 'claude-opus-4-8' });
    // The second home, named by CLAUDE_CONFIG_DIR.
    const second = join(sb.root, 'second-home');
    const secondToken = withCredentials(second, 'second-home');
    smallSession(sb, { model: 'claude-sonnet-5-5', home: second });
    const beforeDefault = snapshotTree(sb.home);
    const res = await runFStats(sb, { configDir: second, baseUrl: srv.url });
    assert.equal(res.status, 0, res.stderr);
    const out = splitOutput(res.stdout);
    assert.ok(out.get('Model').startsWith('Sonnet 5.5'), `the second home's transcript: ${out.get('Model')}`);
    assert.equal(srv.requests.length, 1);
    assert.equal(srv.requests[0].headers.authorization, `Bearer ${secondToken}`, 'the second home\'s login');
    assert.ok(existsSync(join(second, 'statusline-quota.json')), 'the second home\'s quota file is written');
    assert.deepEqual(snapshotTree(sb.home), beforeDefault, 'the default home is untouched');
    assertTokenNowhere(secondToken, res, sb.root);
    assertTokenNowhere(defaultToken, res, sb.root);
  } finally { await srv.close(); sb.cleanup(); }
});

test('FS19 — E26: run twice beside a terminal session — its snapshot, stats file and agents cache keep bytes and times; only the quota file may change', async () => {
  const sb = mkSandbox();
  const srv = await startServer({ headers: HEADERS.FULL });
  try {
    withCredentials(sb.home, 'fs19');
    const tp = sameSession(sb);
    // The terminal session's own render, which writes its files.
    const payload = {
      session_id: SID, transcript_path: tp, cwd: sb.proj, workspace: { current_dir: sb.proj }, version: '2.1.209',
      model: { id: 'claude-opus-4-8', display_name: 'Opus 4.8' },
      context_window: { total_input_tokens: 100000, context_window_size: 1000000, used_percentage: 10 },
      cost: { total_cost_usd: 2.82 },
      rate_limits: { five_hour: { used_percentage: 70, resets_at: NOW + 7020 }, seven_day: { used_percentage: 30, resets_at: NOW + 241920 } },
    };
    const term = () => spawnSync(process.execPath, [SL], { input: JSON.stringify(payload), env: envFor(sb, { extra: { CLAUDE_PROJECT_DIR: sb.proj } }), cwd: sb.proj, encoding: 'utf8' });
    assert.equal(term().status, 0);
    const stats = join(sb.proj, '.claude', 'statusline-stats');
    for (const f of [`${SID}.json`, `${SID}.sidecar.json`, `${SID}.agents.json`]) assert.ok(existsSync(join(stats, f)), `premise: ${f}`);
    const before = snapshotTree(sb.root);
    for (let i = 0; i < 2; i++) {
      const res = await runFStats(sb, { baseUrl: srv.url, cwd: sb.proj, extra: { CLAUDE_PROJECT_DIR: sb.proj } });
      assert.equal(res.status, 0, res.stderr);
      splitOutput(res.stdout);
    }
    const after = snapshotTree(sb.root);
    const changed = Object.keys({ ...before, ...after }).filter((k) => JSON.stringify(before[k]) !== JSON.stringify(after[k]));
    for (const k of changed) assert.equal(k, 'profile/.claude/statusline-quota.json', `only the quota file may change, not ${k}`);
    const r = term();
    assert.equal(r.status, 0, 'the status line keeps rendering');
    assert.ok(r.stdout.replace(/\x1b\[[0-9;]*m/g, '').includes('│'));
  } finally { await srv.close(); sb.cleanup(); }
});

// ─────────────────────────────────────────────────────────────────────────────────────────────────
// Source invariants (spec §2.1 step 7, S2, §10).
// ─────────────────────────────────────────────────────────────────────────────────────────────────

test('FS20 — f-stats.mjs writes only through WriteQuotaFile, never forces an exit after the fetch, imports only public modules', () => {
  const src = readFileSync(FSTATS, 'utf8');
  const code = src.split('\n').filter((l) => !/^\s*\/\//.test(l)).join('\n');
  for (const re of [/\bwriteFileSync\b/, /\bappendFileSync\b/, /\bmkdirSync\b/, /\brenameSync\b/, /\bunlinkSync\b/, /\bcopyFileSync\b/]) {
    assert.ok(!re.test(code), `f-stats.mjs must write only through WriteQuotaFile: found ${re}`);
  }
  assert.match(code, /\bWriteQuotaFile\(/, 'the quota reading is stored through WriteQuotaFile');
  const fetchAt = code.search(/SendQuotaRequest\(|fetchQuota\(/);
  assert.ok(fetchAt >= 0, 'vacuity: the script sends the quota request');
  assert.ok(!/process\.exit\(/.test(code.slice(fetchAt)), 'after the fetch the exit code is set with process.exitCode, never process.exit()');
  const specs = [...code.matchAll(/\bfrom\s+['"]([^'"]+)['"]/g)].map((m) => m[1]);
  for (const s of specs) {
    if (s.startsWith('node:')) continue;
    assert.ok(s.startsWith('./'), `only Node built-ins and sibling modules: ${s}`);
    assert.notEqual(s, './quota-probe.mjs', 'the public script must not import the private probe');
  }
  // The manifest ships in both checkouts (the exporter copies it into the kit), so this runs in both.
  const manifestPath = join(REPO, 'manifest.public.json');
  assert.ok(existsSync(manifestPath), 'manifest.public.json is missing — it is the list of what the public kit ships, and the installer reads it in both checkouts');
  const shipped = new Set(JSON.parse(readFileSync(manifestPath, 'utf8')).files.map((f) => f.source));
  for (const s of specs.filter((x) => x.startsWith('./'))) assert.ok(shipped.has(`home/${s.slice(2)}`), `the kit ships ${s}`);
  for (const f of ['home/f-stats.mjs', 'home/quota-request.mjs', 'home/session-verdict.mjs', 'home/commands/f-stats.md']) {
    assert.ok(shipped.has(f), `manifest.public.json lists ${f}`);
  }
});

test('FS21 — S1: the command runs the script from the resolved config home and pastes its output verbatim', () => {
  const md = readCommandFile();
  assert.match(md, /f-stats\.mjs/, 'it runs f-stats.mjs');
  assert.match(md, /CLAUDE_CONFIG_DIR/, 'it resolves the config home from CLAUDE_CONFIG_DIR');
  assert.match(md, /\$HOME\/\.claude|USERPROFILE/, 'and names the fallback');
  assert.match(md, /verbatim/i, 'the output is pasted verbatim');
  assert.match(md, /fence/i, 'and says it goes in no code fence');
});

// ─────────────────────────────────────────────────────────────────────────────────────────────────
// The command file: gate H1 (the default home inside the quoted command) and ruling F (allowed-tools).
// ─────────────────────────────────────────────────────────────────────────────────────────────────

const COMMAND_FILE = join(HOME_SRC, 'commands', 'f-stats.md');
function readCommandFile() {
  assert.ok(existsSync(COMMAND_FILE), 'home/commands/f-stats.md is missing — it is the /f-stats command itself');
  return readFileSync(COMMAND_FILE, 'utf8');
}
// The commands the file tells Claude to run: code lines that start by running node on f-stats.mjs.
const documentedCommands = (md) => md.split(/\r?\n/).map((l) => l.trim()).filter((l) => /^node\s.*f-stats\.mjs/.test(l));
// Commands meant for a POSIX shell: a line in PowerShell's own syntax, or one holding a Windows drive
// path, is not one.
const WINDOWS_FORM = /\$env:|USERPROFILE|\\|\b[A-Za-z]:\//;
const posixCommands = (md) => documentedCommands(md).filter((c) => !WINDOWS_FORM.test(c));
// The default config home as the file names it for a POSIX shell: a code-span literal ending in
// `.claude` that is not a Windows form.
const posixDefaultHomes = (md) => [...md.matchAll(/`([^`\s]+\.claude)`/g)].map((m) => m[1])
  .filter((d) => !WINDOWS_FORM.test(d) && d !== '.claude');
// One documented command made concrete the way Claude makes it: `<config home>` replaced by `home`.
const concreteCommand = (cmd, home) => cmd.split('<config home>').join(home);

test('FS22 — H1: the command never puts `~` inside quotes, and its default config home is `$HOME/.claude`', () => {
  const md = readCommandFile();
  const cmds = documentedCommands(md);
  assert.ok(cmds.length > 0, `vacuity: the file shows the node command it runs:\n${md}`);
  for (const c of cmds) {
    assert.ok(!/["']~/.test(c), `a quoted path starting with ~ is not expanded by bash or zsh: ${c}`);
  }
  // A default named with `~` is substituted into the quoted command, which is how H1 happened.
  assert.ok(!/~[/\\]\.claude/.test(md), 'the file names no `~/.claude` path: substituted into the quoted command, bash and zsh do not expand it');
  assert.ok(md.includes('$HOME/.claude'), 'the file names `$HOME/.claude` as the default config home');
  assert.ok(posixDefaultHomes(md).includes('$HOME/.claude'), `the POSIX default home is \`$HOME/.claude\`: ${JSON.stringify(posixDefaultHomes(md))}`);
});

// A POSIX shell to run the documented command in: /bin/sh off Windows; on Windows, the Git Bash that
// ships with Git for Windows, found from git itself.
function posixShell() {
  if (process.platform !== 'win32') return '/bin/sh';
  try {
    const gitRoot = resolve(execFileSync('git', ['--exec-path'], { encoding: 'utf8', windowsHide: true }).trim(), '..', '..', '..');
    return [join(gitRoot, 'bin', 'bash.exe'), join(gitRoot, 'usr', 'bin', 'bash.exe')].find((p) => existsSync(p)) ?? null;
  } catch { return null; }
}
const POSIX_SH = posixShell();

test('FS23 — H1: the documented command, its config home substituted, runs in a POSIX shell (Git Bash on Windows) against a sandbox home', {
  skip: POSIX_SH ? false : 'no POSIX shell on this machine (Windows without Git for Windows)',
}, () => {
  const sb = mkSandbox();
  try {
    const md = readCommandFile();
    const cmds = posixCommands(md);
    assert.ok(cmds.length > 0, `vacuity: a node command a POSIX shell can run:\n${md}`);
    const defaults = posixDefaultHomes(md);
    assert.ok(defaults.length > 0, 'the file names the default config home for a POSIX shell');
    // Stand-in scripts: the row tests the command line, not the script.
    const stub = (marker) => `process.stdout.write(${JSON.stringify(marker)} + '\\n');\n`;
    writeFileSync(join(sb.home, 'f-stats.mjs'), stub('FSTATS-STUB-DEFAULT-HOME'), 'utf8');
    const second = join(sb.root, 'second-home');
    mkdirSync(second);
    writeFileSync(join(second, 'f-stats.mjs'), stub('FSTATS-STUB-SECOND-HOME'), 'utf8');
    const env = { ...process.env };
    for (const k of SCRUB) delete env[k];
    env.HOME = sb.profile;
    env.USERPROFILE = sb.profile;
    const pathKey = Object.keys(env).find((k) => k.toUpperCase() === 'PATH') ?? 'PATH';
    env[pathKey] = dirname(process.execPath) + delimiter + (env[pathKey] ?? '');
    const sh = (line, extra = {}) => spawnSync(POSIX_SH, ['-c', line], { env: { ...env, ...extra }, cwd: sb.elsewhere, encoding: 'utf8', windowsHide: true });

    // Control: a quoted `~` path is not expanded, so this row can see H1.
    const control = sh('node "~/.claude/f-stats.mjs"');
    assert.ok(!control.stdout.includes('FSTATS-STUB-DEFAULT-HOME'), `control: the shell did not expand ~ inside quotes (${POSIX_SH})`);
    const direct = sh('node "$HOME/.claude/f-stats.mjs"');
    assert.ok(direct.stdout.includes('FSTATS-STUB-DEFAULT-HOME'), `control: node runs from this shell with HOME in the sandbox: ${direct.stderr}`);

    for (const cmd of cmds) {
      // CLAUDE_CONFIG_DIR unset → the default home, as the file names it.
      const line = cmd.includes('<config home>') ? concreteCommand(cmd, defaults[0]) : cmd;
      const r = sh(line);
      assert.equal(r.status, 0, `\`${line}\` failed in ${POSIX_SH}: ${r.stderr}`);
      assert.ok(r.stdout.includes('FSTATS-STUB-DEFAULT-HOME'), `\`${line}\` must run <home dir>/.claude/f-stats.mjs: ${r.stdout}${r.stderr}`);
      // CLAUDE_CONFIG_DIR set → that home.
      const lineSet = cmd.includes('<config home>') ? concreteCommand(cmd, '$CLAUDE_CONFIG_DIR') : cmd;
      const r2 = sh(lineSet, { CLAUDE_CONFIG_DIR: second });
      assert.equal(r2.status, 0, `\`${lineSet}\` failed in ${POSIX_SH}: ${r2.stderr}`);
      assert.ok(r2.stdout.includes('FSTATS-STUB-SECOND-HOME'), `\`${lineSet}\` with CLAUDE_CONFIG_DIR set must run that home's script: ${r2.stdout}${r2.stderr}`);
    }
  } finally { sb.cleanup(); }
});

// The frontmatter's `allowed-tools` entries: separated by commas or spaces on one line, a `[a, b]`
// flow list, or a block list. A space inside an entry's parentheses belongs to the entry.
function allowedToolsEntries(md) {
  const fm = /^---\r?\n([\s\S]*?)\r?\n---/.exec(md)?.[1];
  assert.ok(fm, 'the command file has frontmatter');
  const lines = fm.split(/\r?\n/);
  const at = lines.findIndex((l) => /^allowed-tools\s*:/.test(l));
  if (at < 0) return null;
  const unquote = (s) => s.trim().replace(/^(["'])(.*)\1$/, '$2').trim();
  let value = lines[at].replace(/^allowed-tools\s*:\s*/, '').trim();
  if (value === '') {
    const items = [];
    for (let j = at + 1; j < lines.length && /^\s*-\s/.test(lines[j]); j++) items.push(unquote(lines[j].replace(/^\s*-\s+/, '')));
    return items;
  }
  value = unquote(value);
  if (value.startsWith('[') && value.endsWith(']')) value = value.slice(1, -1);
  const out = [];
  let depth = 0, cur = '';
  for (const ch of value) {
    if (ch === '(') depth++;
    if (ch === ')') depth--;
    if ((ch === ',' || /\s/.test(ch)) && depth === 0) { if (cur.trim()) out.push(unquote(cur)); cur = ''; } else cur += ch;
  }
  if (cur.trim()) out.push(unquote(cur));
  return out.filter(Boolean);
}
// A permission pattern as Claude Code reads it: a trailing `:*` is a prefix match, a `*` matches anything.
function permissionRegex(pattern) {
  const esc = (s) => s.replace(/[.+?^${}()|[\]\\]/g, '\\$&');
  if (pattern.endsWith(':*')) return new RegExp(`^${esc(pattern.slice(0, -2)).replace(/\*/g, '.*')}.*$`, 's');
  return new RegExp(`^${esc(pattern).replace(/\*/g, '.*')}$`, 's');
}

// The one command ruling F pre-approves, as ruling G narrowed it (spec §12 F, G).
const APPROVED_BASH_COMMAND = 'node "${CLAUDE_CONFIG_DIR:-$HOME/.claude}/f-stats.mjs"';

test('FS24 — rulings F and G: `allowed-tools` holds exactly the one Bash command, no PowerShell entry, and approves nothing wider', () => {
  const md = readCommandFile();
  const entries = allowedToolsEntries(md);
  assert.ok(entries && entries.length > 0, 'the frontmatter carries an allowed-tools line (spec §12 ruling F)');
  assert.ok(!entries.some((e) => /^PowerShell\b/.test(e)),
    `no PowerShell entry (ruling G, gate G3-1: Claude Code's matcher let \`PowerShell(node "*/f-stats.mjs")\` run other node code): ${entries.join(' ')}`);
  assert.deepEqual(entries, [`Bash(${APPROVED_BASH_COMMAND})`], 'exactly one entry: the exact Bash command, no wildcard');
  const patterns = entries.map((e) => {
    const m = /^([A-Za-z]+)\((.+)\)$/s.exec(e);
    assert.ok(m, `every entry names a tool AND a command pattern; a bare tool name approves every command: ${e}`);
    return { entry: e, re: permissionRegex(m[2]) };
  });
  // Nothing wider: no entry matches a command that is not this script at the config home. The first
  // two shapes after the plain ones are the ones gate round 3 proved through Claude Code's matcher.
  for (const wider of ['node', 'node --version', 'node -e "process.exit(0)"', 'node other.mjs',
    'node "$HOME/.claude/statusline.mjs"', 'node "$HOME/.claude/quota-probe.mjs"', 'npm test',
    'node "D:/somewhere/.claude/other.mjs" "/f-stats.mjs"',
    'node "-e" "require(\'child_process\').execSync(\'whoami\')" "/f-stats.mjs"',
    'node "/tmp/elsewhere/f-stats.mjs"', 'node "D:/somewhere/Downloads/f-stats.mjs"',
    `${APPROVED_BASH_COMMAND} --extra`, `${APPROVED_BASH_COMMAND}; node other.mjs`]) {
    for (const p of patterns) assert.ok(!p.re.test(wider), `${p.entry} also approves \`${wider}\``);
  }
  // It approves the Bash command the file shows, so a Bash-tool run gets the table with no prompt.
  const cmds = posixCommands(md);
  assert.ok(cmds.includes(APPROVED_BASH_COMMAND), `the file shows the approved command as a line to run: ${JSON.stringify(cmds)}`);
  for (const line of cmds) {
    assert.ok(patterns.some((p) => p.re.test(line)), `no allowed-tools entry approves the documented Bash command \`${line}\`: ${entries.join(' ')}`);
  }
});

test('FS25 — ruling G: the command file tells Claude to use the Bash tool first, and names the PowerShell tool as the fallback that asks the user', () => {
  const md = readCommandFile();
  const body = md.replace(/^---\r?\n[\s\S]*?\r?\n---\r?\n/, '');
  const atBash = body.indexOf('Bash tool');
  const atPs = body.indexOf('PowerShell tool');
  assert.ok(atBash >= 0, 'the file names the Bash tool');
  assert.ok(atPs >= 0, 'the file names the PowerShell tool as the fallback');
  assert.ok(atBash < atPs, 'the Bash tool comes first, the PowerShell tool after it');
  // The preference: the PowerShell tool is used only on a condition (the Bash tool unavailable or
  // refused), never offered as an equal choice.
  const psParagraphs = body.split(/\r?\n\s*\r?\n/).filter((p) => p.includes('PowerShell tool'));
  assert.ok(psParagraphs.length > 0, 'vacuity: a paragraph names the PowerShell tool');
  for (const p of psParagraphs) {
    assert.match(p, /only (if|when)|unavailable|not available|refused|denied|fallback|instead|cannot|can't/i,
      `the PowerShell tool is named only as the fallback when the Bash tool cannot run the command:\n${p}`);
  }
  assert.ok(psParagraphs.some((p) => /\bask|approv|permission|prompt/i.test(p)),
    `the PowerShell fallback says the user approves it (nothing pre-approves it):\n${psParagraphs.join('\n---\n')}`);
});
