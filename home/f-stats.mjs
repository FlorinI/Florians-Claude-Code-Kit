// f-stats.mjs — `/f-stats`: the status line's figures as a labeled markdown table, in any Claude Code
// session, including the desktop app, which never runs a status line.
//
// No tool process can reach the payload Claude Code hands the status line, so this script rebuilds
// it, in order:
//   1. the config home (resolveConfigHome: CLAUDE_CONFIG_DIR when set, else <home dir>/.claude);
//   2. the session: CLAUDE_CODE_SESSION_ID, which Claude Code sets in the shells it starts for tools;
//   3. its transcript (findTranscript: <config home>/projects/*/<sid>.jsonl);
//   4. the payload, from the transcript (buildPayload, pure — see the field notes there);
//   5. the quota: ONE request through quota-request.mjs, the same one-token request the scheduled
//      quota probe sends. A reading is stored through WriteQuotaFile exactly as the probe stores it and
//      enters the payload as `rate_limits`; a failure leaves the quota rows out and says why;
//   6. the render: `node statusline.mjs --table`, payload on stdin. Table mode writes no file.
//   7. the print: the table, then the quota line when there is one, after one blank line.
//
// WRITES NOTHING except the quota file merge through WriteQuotaFile. Never writes `.credentials.json`
// or the Keychain; never prints, logs or stores the access token, and never puts it on a command line.
//
// Exit code 0 for every state the user can be told about (the message is the answer); nonzero only for
// an unexpected crash, with the error on stderr. The exit code is SET (process.exitCode), never forced
// with process.exit(): on Node 24 a forced exit while the fetch's socket handles are still closing
// trips a libuv assert (see the end of quota-probe.mjs).

import { readFileSync, realpathSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import { resolveConfigHome } from './sidecar-path.mjs';
import { findTranscript, lastCustomTitle } from './session-title.mjs';
import { getScannedLegs } from './leg-driver.mjs';
import { WriteQuotaFile } from './quota-file.mjs';
import {
  ReadAccessToken, SendQuotaRequest, ResolveEndpoint, ReadingFromHeaders, FiveHourHeadersPresent,
  QuotaWindowsFromReading, CREDENTIALS_NAME,
} from './quota-request.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));

// ---------------------------------------------------------------------------
// The messages the user sees (spec §4). `home` is the resolved config home as the OS prints it.

export const NO_SESSION_MESSAGE = '/f-stats could not identify this session: CLAUDE_CODE_SESSION_ID is not set. '
  + 'Claude Code sets it in the shells it starts for its tools, so run /f-stats inside a Claude Code session.';

export function noTranscriptMessage(sessionId, home) {
  return `/f-stats found no transcript for session ${String(sessionId).slice(0, 8)} under ${home}/projects.`;
}

// A credential read that found no token: `cred` is ReadAccessToken's no-credentials result. The
// message names every place ReadAccessToken looked, in its order: the variable, the Keychain when it
// was asked, the file.
export const TOKEN_VARIABLE_PLACE = 'the CLAUDE_CODE_OAUTH_TOKEN environment variable';
export function credentialsMessage(cred, home) {
  const file = `${home}/${CREDENTIALS_NAME}`;
  if (/not found$/.test(String(cred?.detail ?? ''))) {
    return cred?.keychainTried
      ? `Quota left out: no Claude Code login found in ${TOKEN_VARIABLE_PLACE}, in the macOS Keychain or in ${file}.`
      : `Quota left out: no Claude Code login found in ${TOKEN_VARIABLE_PLACE} or in ${file}.`;
  }
  const elsewhere = cred?.keychainTried ? `${TOKEN_VARIABLE_PLACE} or the macOS Keychain` : TOKEN_VARIABLE_PLACE;
  return `Quota left out: no Claude Code login found in ${elsewhere}, and ${file} holds no usable access token.`;
}

// A request that produced no reading: `reply` is SendQuotaRequest's result. A network failure's
// `detail` already names the underlying error (`request failed: fetch failed (ECONNREFUSED: …)`).
export function quotaFailureMessage(reply) {
  if (reply?.unreachable) {
    const reason = reply.aborted ? 'no answer within 20 s' : String(reply.detail ?? 'request failed');
    return `Quota left out: the quota request got no answer (${reason}).`;
  }
  if (reply?.status === 401) {
    return 'Quota left out: the saved Claude Code login was refused as expired (HTTP 401). '
      + 'Run /f-stats again after your next message; Claude Code renews the login as it works.';
  }
  return `Quota left out: the quota request was answered with HTTP ${reply?.status} and no quota figures.`;
}

// ---------------------------------------------------------------------------
// The payload, rebuilt from the transcript.

// `claude-opus-4-8` → `Opus 4.8`: drop `claude-`, drop a trailing 8-digit date, capitalize the family
// word, join the version digits with `.`. An id of any other shape is returned as it is.
export function displayNameFromId(id) {
  const s = String(id ?? '');
  const m = /^claude-([a-z]+)-(\d+(?:-\d+)*)$/.exec(s.replace(/-\d{8}$/, ''));
  if (!m) return s;
  return m[1][0].toUpperCase() + m[1].slice(1) + ' ' + m[2].split('-').join('.');
}

// The context window, which the transcript does not record. First hit wins: a context above 200,000
// tokens cannot fit a 200k window → 1,000,000; the config home's settings `model` carrying `[1m]` →
// 1,000,000; otherwise unknown (null). 200,000 is never asserted: a 1M session below 200k looks the
// same in the transcript.
export const WINDOW_1M = 1000000;
export function contextWindowSize(ctxTokens, settingsModel) {
  if (Number(ctxTokens) > 200000) return WINDOW_1M;
  if (typeof settingsModel === 'string' && settingsModel.includes('[1m]')) return WINDOW_1M;
  return null;
}

// The `cwd` and `version` of the transcript's last line that carries each (they may be different
// lines). Read backwards; a line is parsed only when it names the key.
function lastCwdAndVersion(text) {
  let cwd = null, version = null;
  const lines = text.split('\n');
  for (let i = lines.length - 1; i >= 0 && (cwd === null || version === null); i--) {
    const line = lines[i];
    const wantCwd = cwd === null && line.includes('"cwd"');
    const wantVersion = version === null && line.includes('"version"');
    if (!wantCwd && !wantVersion) continue;
    let p;
    try { p = JSON.parse(line); } catch { continue; }
    if (wantCwd && typeof p?.cwd === 'string' && p.cwd) cwd = p.cwd;
    if (wantVersion && typeof p?.version === 'string' && p.version) version = p.version;
  }
  return { cwd, version };
}

// buildPayload — the status-line payload for one session, from its transcript. Reads the transcript
// and nothing else; no clock, no environment.
//   sessionId, transcriptPath — the session and its transcript (required);
//   fallbackCwd    — used when no transcript line carries a `cwd`;
//   settingsModel  — the config home's settings.json `model` value, or null (the window rule);
//   rateLimits     — `{ five_hour?, seven_day? }` from a quota reading, or null (no `rate_limits` key).
// "Newest leg" = the newest deduplicated, non-synthetic assistant message (getScannedLegs' rule).
// Not in the transcript, so never sent: cost.*, effort, thinking, output_style.
export function buildPayload({ sessionId, transcriptPath, fallbackCwd = null, settingsModel = null, rateLimits = null }) {
  let text = '';
  try { text = readFileSync(transcriptPath, 'utf8'); } catch { text = ''; }
  const legs = getScannedLegs(transcriptPath);
  const newest = legs.length > 0 ? legs[legs.length - 1] : null;
  const { cwd: lineCwd, version } = lastCwdAndVersion(text);
  const cwd = lineCwd ?? fallbackCwd;
  const payload = { session_id: sessionId, transcript_path: transcriptPath };
  if (cwd) { payload.cwd = cwd; payload.workspace = { current_dir: cwd }; }
  if (version) payload.version = version;
  const modelId = newest && newest.model ? newest.model : null;
  if (modelId) payload.model = { id: modelId, display_name: displayNameFromId(modelId) };
  if (newest) {
    const tokens = (Number(newest.inT) || 0) + (Number(newest.cw) || 0) + (Number(newest.cr) || 0);
    const win = contextWindowSize(tokens, settingsModel);
    payload.context_window = { total_input_tokens: tokens };
    if (win !== null) {
      payload.context_window.context_window_size = win;
      payload.context_window.used_percentage = (tokens / win) * 100;
    }
    if (newest.speed === 'fast') payload.fast_mode = true;
  }
  const name = lastCustomTitle(transcriptPath);
  if (typeof name === 'string' && name) payload.session_name = name;
  if (rateLimits) payload.rate_limits = rateLimits;
  return payload;
}

// The settings.json `model` value of the config home, or null.
function readSettingsModel(home) {
  try {
    const s = JSON.parse(readFileSync(join(home, 'settings.json'), 'utf8'));
    return typeof s?.model === 'string' ? s.model : null;
  } catch { return null; }
}

// ---------------------------------------------------------------------------
// The quota: one request. `{ rateLimits }` on a reading (stored through WriteQuotaFile first), or
// `{ message }` naming why the quota rows are left out. A reply that carries quota headers is a
// reading whatever its status — a 429 at the cap carries the figures that matter most.
export async function fetchQuota(home, { platform = process.platform, env = process.env, run } = {}) {
  const cred = ReadAccessToken(home, { platform, env, ...(run ? { run } : {}) });
  if (!cred.token) return { message: credentialsMessage(cred, home) };
  const reply = await SendQuotaRequest(cred.token, { endpoint: ResolveEndpoint(env.CC_QUOTA_PROBE_BASE_URL) });
  if (reply.unreachable) return { message: quotaFailureMessage(reply) };
  const reading = ReadingFromHeaders(reply.headers);
  if (!reading.fiveHour && !reading.sevenDay) return { message: quotaFailureMessage(reply) };
  WriteQuotaFile(home, QuotaWindowsFromReading(reading, reply.tObs),
    { fiveHourAbsent: !FiveHourHeadersPresent(reply.headers) });
  const rateLimits = {};
  if (reading.fiveHour) rateLimits.five_hour = reading.fiveHour;
  if (reading.sevenDay) rateLimits.seven_day = reading.sevenDay;
  return { rateLimits };
}

// ---------------------------------------------------------------------------
// The render: statusline.mjs beside this file, in table mode, the payload on stdin, the environment
// passed through. Its stdout is the table.
function renderTable(payload) {
  const r = spawnSync(process.execPath, [join(HERE, 'statusline.mjs'), '--table'], {
    input: JSON.stringify(payload), env: process.env, encoding: 'utf8',
    maxBuffer: 16 * 1024 * 1024, windowsHide: true,
  });
  if (r.error) throw r.error;
  if (r.status !== 0) throw new Error(`statusline.mjs --table exited ${r.status}: ${String(r.stderr || '').trim()}`);
  return r.stdout;
}

async function main() {
  const home = resolveConfigHome();
  const sid = process.env.CLAUDE_CODE_SESSION_ID;
  if (!sid) return NO_SESSION_MESSAGE + '\n';
  const tpath = findTranscript(home, sid);
  if (!tpath) return noTranscriptMessage(sid, home) + '\n';
  const quota = await fetchQuota(home);
  const payload = buildPayload({
    sessionId: sid, transcriptPath: tpath, fallbackCwd: process.cwd(),
    settingsModel: readSettingsModel(home), rateLimits: quota.rateLimits ?? null,
  });
  const table = renderTable(payload);
  return table + (quota.message ? '\n' + quota.message + '\n' : '');
}

// Both sides through realpath: import.meta.url has symlinks and junctions resolved, process.argv[1]
// does not, so a script reached through one (macOS /var -> /private/var, a dotfiles-managed ~/.claude)
// would otherwise never run.
function isMain() {
  if (!process.argv[1]) return false;
  const lc = (p) => (process.platform === 'win32' ? p.toLowerCase() : p);
  try {
    return lc(realpathSync.native(process.argv[1])) === lc(realpathSync.native(fileURLToPath(import.meta.url)));
  } catch {
    return false;
  }
}

if (isMain()) {
  main().then((out) => {
    process.stdout.write(out);
    process.exitCode = 0;
  }, (e) => {
    process.stderr.write(`f-stats: unexpected failure: ${e?.message ?? e}\n`);
    process.exitCode = 1;
  });
}
