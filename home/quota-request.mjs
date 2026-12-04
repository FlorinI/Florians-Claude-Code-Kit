// quota-request.mjs — the one-token quota request and its pure parts: the request, the credential
// read, and the conversion of the reply's rate-limit headers into the readings the quota ladder takes.
//
// PUBLIC AND CROSS-PLATFORM: Node >= 18 built-ins only, plus this folder's own siblings. Two callers:
// `/f-stats` (home/f-stats.mjs, public), which sends one request per run, and the private scheduled
// quota probe (home/quota-probe.mjs), which imports the pure parts from here and re-exports them.
//
// THE REQUEST IS EXACTLY WHAT WAS MEASURED TO WORK, AND NOTHING IS ADDED TO IT: no user-agent, no
// client identification, no extra beta flag. Every deviation from the measured request is unverified
// surface, and an unverified header is how a working request becomes a 4xx nobody predicted.
// `POST /v1/messages/count_tokens` is not an option: it is free and returns NONE of the rate-limit
// headers. A 1-token Haiku call is the floor.
//
// WHAT NOTHING HERE EVER DOES: write `.credentials.json` or the macOS Keychain; print, log or store
// the access token (from the CLAUDE_CODE_OAUTH_TOKEN variable, the file or the Keychain); pass the
// token on a command line. A refused login is reported, never refreshed.

import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';
import { QuotaCells, QuotaWindow } from './quota-ladder.mjs';
import { nowEpoch } from './_sl-compat.mjs';

export const API_ENDPOINT = 'https://api.anthropic.com/v1/messages';
const MESSAGES_PATH = '/v1/messages';
export const PROBE_BODY = {
  model: 'claude-haiku-4-5',
  max_tokens: 1,
  system: 'say ok',
  thinking: { type: 'disabled' },
  messages: [{ role: 'user', content: 'x' }],
};
// The bound exists to stop a hung socket from holding a caller open, not to be tuned — so there is no
// parameter for it.
export const PROBE_TIMEOUT_MS = 20000;
export const CREDENTIALS_NAME = '.credentials.json';
// The macOS Keychain entry Claude Code keeps the default config home's login under, and the bound on
// the `security` call that reads it.
export const KEYCHAIN_SERVICE = 'Claude Code-credentials';
export const KEYCHAIN_TIMEOUT_MS = 5000;
const HEADER_STEM = 'anthropic-ratelimit-unified-';
// `5h` before `7d`, the quota file's own window order.
export const WINDOWS = [
  { header: '5h', key: 'fiveHour', label: '5h', winSec: 18000 },
  { header: '7d', key: 'sevenDay', label: '7d', winSec: 604800 },
];

// ---------------------------------------------------------------------------
// ResolveEndpoint(raw) — where the request goes. PURE, and that is the point: the test seam's safety
// rule is provable without making a request.
//
// CC_QUOTA_PROBE_BASE_URL overrides the endpoint's ORIGIN so the whole live path is reachable
// offline against a local server. The override is honored ONLY for a loopback origin with an
// explicit port — `http://127.0.0.1:<port>` or `http://localhost:<port>`, no credentials in the URL
// — and anything else silently falls back to the real endpoint. So the variable can never redirect
// the token off the machine: not to another host, not to an IPv6 literal, not to
// `http://127.0.0.1.evil.example`, and not through a `user:pass@` prefix.
export function ResolveEndpoint(raw) {
  if (!raw || typeof raw !== 'string') return API_ENDPOINT;
  let u;
  try { u = new URL(raw); } catch { return API_ENDPOINT; }
  if (u.protocol !== 'http:') return API_ENDPOINT;
  if (u.hostname !== '127.0.0.1' && u.hostname !== 'localhost') return API_ENDPOINT;
  if (!u.port) return API_ENDPOINT;
  if (u.username || u.password) return API_ENDPOINT;
  return `http://${u.hostname}:${u.port}${MESSAGES_PATH}`;
}

// ---------------------------------------------------------------------------
// A header value as a finite number, or null. `Number('')` is 0 and `Number(null)` is 0, so an
// absent or empty header MUST be rejected before the coercion — storing a real 0% for a header that
// was not sent is the one wrong answer here.
export function numHeader(v) {
  if (v === null || v === undefined) return null;
  const s = String(v).trim();
  if (s === '') return null;
  const n = Number(s);
  return Number.isFinite(n) ? n : null;
}

// One header's raw value from a `Headers` (anything with `.get(name)`) or a plain lower-cased object.
// Absent reads as null or undefined.
function headerValue(headers, name) {
  if (!headers) return null;
  if (typeof headers.get === 'function') return headers.get(name);
  return headers[name];
}

// ---------------------------------------------------------------------------
// FiveHourHeadersPresent(headers) — whether the response carried EITHER 5-hour header at all,
// whatever its value (an empty string is present). False only when both are missing. This is the
// evidence test for the quota writer's drop rule: a response with no 5-hour header is what a plan
// without a 5-hour window sends; a header that is present but does not parse is a malformed
// response, not evidence of absence, and drops nothing.
export function FiveHourHeadersPresent(headers) {
  return ['utilization', 'reset'].some((s) => {
    const v = headerValue(headers, `${HEADER_STEM}5h-${s}`);
    return v !== null && v !== undefined;
  });
}

// ---------------------------------------------------------------------------
// ReadingFromHeaders(headers) — the twelve rate-limit headers down to the two figures that have a
// reader, in the payload shape the ladder already consumes. Accepts a `Headers` (or anything with a
// `.get(name)`) and equally a plain lower-cased object, so a test needs no fetch to reach this.
//
// TWO HEADERS PER WINDOW, AND BOTH MUST PARSE:
//   anthropic-ratelimit-unified-<w>-utilization -> used_percentage
//   anthropic-ratelimit-unified-<w>-reset       -> resets_at (epoch seconds, must be positive)
//
// THE HEADER IS A FRACTION, THE FILE HOLDS A PERCENTAGE — `0.61` is `61`. The round to two decimal
// places of a percent is deliberate rather than cosmetic: `Number('0.61') * 100` is not exactly 61
// in binary floating point, and an inexact figure would beat an identical session reading on merge
// rule 3, churning the file and the tray's parse cache for a number that did not move.
//
// A window whose headers do not both parse is OMITTED, never stored as nulls: WriteQuotaFile leaves
// an omitted window exactly as it found it, so a partial header set refreshes what it can and
// touches nothing else — with one exception, the writer's drop rule: when NEITHER 5-hour header was
// sent (FiveHourHeadersPresent), the caller tells WriteQuotaFile so, and a stored 5-hour window that
// ended more than the grace before this response is removed. Nothing else is stored —
// `representative-claim`, `overage-status`, `overage-disabled-reason`, `fallback-percentage`, the
// three `*-status` headers and `unified-reset` have no reader, and the quota file's invariant is
// that every key has one.
export function ReadingFromHeaders(headers) {
  const get = (name) => headerValue(headers, name);
  const out = {};
  for (const w of WINDOWS) {
    const util = numHeader(get(`${HEADER_STEM}${w.header}-utilization`));
    const reset = numHeader(get(`${HEADER_STEM}${w.header}-reset`));
    if (util === null || reset === null || reset <= 0) continue;
    out[w.key] = { used_percentage: Math.round(util * 10000) / 100, resets_at: reset };
  }
  return out;
}

// ---------------------------------------------------------------------------
// QuotaWindowsFromReading(reading, tObs) — the reading through the ladder, into the eleven-key
// window objects WriteQuotaFile stores. No caller composes JSON of its own or stamps a key the
// ladder does not stamp: a window missing `gauge` draws a row with an empty gauge column, which is
// the fleet tray's central figure.
//
// ONE CLOCK READING, USED TWICE. `tObs` is both the observation moment and "now", because for this
// caller they are the same instant — the caller's own request IS the API call that produced these
// numbers. So the stamp is `min(tObs, resetsAt)`: the clamp still applies and still cannot be
// reached by a live header read, whose reset moment is always in the future.
export function QuotaWindowsFromReading(reading, tObs) {
  const out = {};
  for (const w of WINDOWS) {
    const rl = reading ? reading[w.key] : null;
    if (!rl) continue;
    const cells = QuotaCells(rl, w.winSec, tObs);
    const win = QuotaWindow(cells, rl, tObs, tObs);
    if (win) out[w.key] = win;
  }
  return out;
}

// ---------------------------------------------------------------------------
// The access token out of one credentials JSON text: `{ token }`, or `{ outcome: 'no-credentials',
// detail }` naming why not. The detail strings are the private probe's log vocabulary.
function tokenFromCredentialsText(text, what) {
  let cred;
  try { cred = JSON.parse(text); } catch { return { outcome: 'no-credentials', detail: `${what} unparseable` }; }
  const t = cred?.claudeAiOauth?.accessToken;
  if (typeof t === 'string' && t !== '') return { token: t };
  return { outcome: 'no-credentials', detail: `${what} carries no access token` };
}

// ReadCredentialsFile(home) — `<home>/.credentials.json`, READ ONLY. `{ token }`, or
// `{ outcome: 'no-credentials', detail }` with `detail` one of `.credentials.json not found`,
// `.credentials.json unparseable`, `.credentials.json carries no access token`.
export function ReadCredentialsFile(home) {
  let text = null;
  try { text = readFileSync(join(home, CREDENTIALS_NAME), 'utf8'); } catch { text = null; }
  if (text === null) return { outcome: 'no-credentials', detail: `${CREDENTIALS_NAME} not found` };
  return tokenFromCredentialsText(text, CREDENTIALS_NAME);
}

// The default process runner for the Keychain read: execFileSync's contract — (file, args, options)
// returns stdout as a string, throws on a nonzero exit or the timeout.
function defaultRun(file, args, options) {
  return execFileSync(file, args, options);
}

// ReadAccessToken(home, { platform, env, run }) — the access token wherever Claude Code keeps it,
// first hit wins:
//   1. every platform: the CLAUDE_CODE_OAUTH_TOKEN environment variable, when set and non-empty (the
//      login a launcher can hand Claude Code instead of a saved login; the desktop app does in Cowork
//      mode, its Code tab does not);
//   2. macOS with CLAUDE_CONFIG_DIR unset only: the Keychain entry (`security find-generic-password -s
//      "Claude Code-credentials" -w`, bounded), parsed as the same JSON shape. With CLAUDE_CONFIG_DIR
//      set the Keychain is never asked: the entry for a non-default home is keyed to that directory
//      under a name the docs do not give;
//   3. every platform: the credentials file `<home>/.credentials.json`, which on macOS Claude Code
//      falls back to when the Keychain refuses a write.
// `run` is the injectable process runner (execFileSync's contract), so the macOS branch is testable
// on any OS. The token never reaches a command line: the Keychain call carries only the service name.
// Returns `{ token, source }` (`source` 'env' | 'keychain' | 'file'), or `{ outcome: 'no-credentials',
// detail, keychainTried }` — `detail` is the file's, `keychainTried` true when the Keychain was asked
// and gave nothing. The variable is always looked at first, so a no-credentials result means it was
// unset or empty.
export function ReadAccessToken(home, { platform = process.platform, env = process.env, run = defaultRun } = {}) {
  const fromEnv = String(env.CLAUDE_CODE_OAUTH_TOKEN ?? '').trim();
  if (fromEnv !== '') return { token: fromEnv, source: 'env' };
  const useKeychain = platform === 'darwin' && !env.CLAUDE_CONFIG_DIR;
  if (useKeychain) {
    let out = '';
    try {
      const r = run('security', ['find-generic-password', '-s', KEYCHAIN_SERVICE, '-w'], {
        encoding: 'utf8', timeout: KEYCHAIN_TIMEOUT_MS, stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true,
      });
      // A string (execFileSync), or a result carrying `stdout` and `status` (a spawnSync-like runner).
      const failed = r && typeof r === 'object' && Number(r.status) > 0;
      out = failed ? '' : String(r?.stdout ?? r ?? '');
    } catch { out = ''; }
    if (out.trim() !== '') {
      const r = tokenFromCredentialsText(out.trim(), 'keychain entry');
      if (r.token) return { token: r.token, source: 'keychain' };
    }
  }
  const f = ReadCredentialsFile(home);
  if (f.token) return { token: f.token, source: 'file' };
  return { ...f, keychainTried: useKeychain };
}

// ---------------------------------------------------------------------------
// Node's fetch reports every network failure as `fetch failed`; what went wrong (`ECONNREFUSED`,
// `ENOTFOUND`, a proxy refusal) is on `error.cause`. Returns ` (<code>: <cause message>)`, either part
// alone when the other is absent or the same, or '' when there is no cause. The cause is a socket or
// DNS error, which carries no request header, so the token cannot reach it.
function failureCause(e) {
  const cause = e?.cause;
  if (!cause || typeof cause !== 'object') return '';
  const code = typeof cause.code === 'string' ? cause.code : '';
  const msg = typeof cause.message === 'string' ? cause.message.trim() : '';
  const parts = [code, msg !== code ? msg : ''].filter(Boolean);
  return parts.length > 0 ? ` (${parts.join(': ')})` : '';
}

// SendQuotaRequest(token, { endpoint }) — the measured request, byte for byte: POST, the four
// headers, PROBE_BODY, aborted at PROBE_TIMEOUT_MS. The body is read and discarded, never returned.
//   reply      → { status, headers, tObs, elapsedSec }
//   no answer  → { unreachable: true, aborted, detail, elapsedSec } — `aborted` true when the bound
//                fired; `detail` is `request aborted at the bound` or `request failed: <message>`,
//                followed by the underlying cause when there is one (failureCause above).
// THE OBSERVATION MOMENT `tObs`: one local-clock reading (epoch seconds), taken the instant the
// response headers are in hand. Deliberately NOT the response's own `date` header — that is the
// server's clock, and every age in this system is computed against the local one.
export async function SendQuotaRequest(token, { endpoint = API_ENDPOINT } = {}) {
  const ac = new AbortController();
  const bound = setTimeout(() => ac.abort(), PROBE_TIMEOUT_MS);
  const t0 = Date.now();
  let res;
  try {
    res = await fetch(endpoint, {
      method: 'POST',
      signal: ac.signal,
      headers: {
        authorization: `Bearer ${token}`,
        'anthropic-beta': 'oauth-2025-04-20',
        'anthropic-version': '2023-06-01',
        'content-type': 'application/json',
      },
      body: JSON.stringify(PROBE_BODY),
    });
  } catch (e) {
    clearTimeout(bound);
    const aborted = ac.signal.aborted;
    const detail = aborted ? 'request aborted at the bound' : `request failed: ${e?.message ?? e}${failureCause(e)}`;
    return { unreachable: true, aborted, detail, elapsedSec: (Date.now() - t0) / 1000 };
  }
  clearTimeout(bound);
  const tObs = nowEpoch();
  const status = res.status;
  try { await res.arrayBuffer(); } catch { /* a truncated body costs the headers nothing */ }
  return { status, headers: res.headers, tObs, elapsedSec: (Date.now() - t0) / 1000 };
}
