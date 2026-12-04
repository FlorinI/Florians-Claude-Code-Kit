// statusline.mjs — the live status-line renderer.
//
// Reads the Claude Code stdin JSON, renders the multi-cluster ANSI line to stdout, and writes the
// sidecar snapshot, the per-session/agent rollup caches and the config home's quota file. All
// numeric formatting / rounding / timestamp parsing goes through _sl-compat.mjs. Rendering is guarded
// by the Node golden test (tools/parity/run-parity.mjs) against committed fixtures.
//
// TABLE MODE (`statusline.mjs --table`, run by /f-stats through f-stats.mjs): the same computation
// from a payload rebuilt from the transcript, printed as a plain markdown table instead of the grid,
// and it WRITES NO FILE — no snapshot, no rollup or agents cache (both are built fresh in memory from
// the transcript, never read), no quota file, no debug sample, no dialogue probe. A payload without
// `cost.total_cost_usd` is priced from list prices. See docs/status-line.md, "Table mode".

import { readFileSync, writeFileSync, existsSync, mkdirSync, statSync, readdirSync, openSync, readSync, closeSync, writeSync, unlinkSync } from 'node:fs';
import { join, dirname, isAbsolute } from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFileSync, spawn } from 'node:child_process';
import {
  nowEpoch, psRound, fmtN, mathRoundD, parseUtcEpoch, parseUtcMs, atomicWriteFile, sweepStaleFiles,
} from './_sl-compat.mjs';
import { QuotaCells, QuotaWindow } from './quota-ladder.mjs';
import {
  getDriver, testColdLeg, ModelTier, priceWeight, inputPrice, readMult,
  pricedUnits, pricedRecentUnits, pricedColdAvoidable,
  M_INPUT, M_CACHE_WRITE_5M, M_CACHE_WRITE_1H, M_CACHE_READ, M_OUTPUT,
  isSyntheticLeg, servingTierReport, modelSwitchReport, median, DRIVER_VERBS, COLD_PREMIUM_MIN_USD,
} from './leg-driver.mjs';
import { resolveConfigHome } from './sidecar-path.mjs';
import { sanitizeSessionName } from './sanitize-name.mjs';
import { WriteQuotaFile, ReadQuotaFile, QuotaAbsence } from './quota-file.mjs';
import { detectDialoguesInLine, detectDialoguesInText, dialogueStatus, resolveLimits, poolSizeFor } from './open-dialogues.mjs';
import { sessionVerdict } from './session-verdict.mjs';

// Status-line software version (OUR version). Rendered as a trailing `bsl<ver>` badge.
// Bump on any change that shifts what the numbers mean.
// (The installer auto-ticks the BUILD digit on deploy of a changed cluster.)
export const SL_VERSION = '6.2.0.1';

// Table mode (see the header): read once, from the command line. Every write below is gated on it.
const TABLE = process.argv.slice(2).includes('--table');

// The USER config home this session belongs to — CLAUDE_CONFIG_DIR when set, else ~/.claude. Every
// user-level read (settings.json) and write (the quota file; the rollup caches and the snapshot when
// the payload has no cwd)
// goes through it, so a second-subscription session sees its own state. PROJECT-level paths
// (<cwd>/.claude/…) are per-project, not per-subscription, and are deliberately untouched.
const ConfigHome = resolveConfigHome();
const NOW = nowEpoch();

let input_json = '';
try { input_json = readFileSync(0, 'utf8'); } catch {}
let d = {};
try { d = JSON.parse(input_json); } catch { d = {}; }

if (process.env.CLAUDE_STATUSLINE_DEBUG === '1' && !TABLE) {
  try { writeFileSync(join(ConfigHome, 'statusline-input-sample.json'), input_json, 'utf8'); } catch {}
}

// Transcript read cap (golden-test determinism). When CLAUDE_SL_TRANSCRIPT_MAXBYTES is set, the
// rollup scan reads the transcript only up to this byte length, so a fixture replay sees a fixed view
// of the transcript. Unset (production) → read to EOF.
const TRANSCRIPT_MAXBYTES = process.env.CLAUDE_SL_TRANSCRIPT_MAXBYTES ? Number(process.env.CLAUDE_SL_TRANSCRIPT_MAXBYTES) : null;
function claudeStateDir(projRoot) {
  return projRoot ? join(projRoot, '.claude') : ConfigHome;
}

// --- helpers ---------------------------------------------------------------
const isNil = (v) => v === null || v === undefined;
function readJson(path) { try { return JSON.parse(readFileSync(path, 'utf8')); } catch { return null; } }
function pad2(n) { return String(n).padStart(2, '0'); }

function FmtPct(v) { return isNil(v) ? '--' : fmtN(v, 0) + '%'; }
function FmtNum(v) {
  if (isNil(v)) return '--';
  if (v >= 1e6) return fmtN(v / 1e6, 2) + 'M';
  if (v >= 1e3) return fmtN(v / 1e3, 1) + 'k';
  return fmtN(v, 0);
}
function FmtDuration(sec) {
  if (isNil(sec)) return '--';
  sec = psRound(sec);
  if (sec < 0) return 'now';
  if (sec < 60) return `${sec}s`;
  if (sec < 3600) return `${Math.floor(sec / 60)}m${pad2(sec % 60)}s`;
  if (sec < 86400) return `${Math.floor(sec / 3600)}h${pad2(Math.floor((sec % 3600) / 60))}m`;
  return `${Math.floor(sec / 86400)}d${pad2(Math.floor((sec % 86400) / 3600))}h`;
}
function Median(arr) {
  const vals = arr.filter((x) => !isNil(x)).map(Number).sort((a, b) => a - b);
  const n = vals.length;
  if (n === 0) return 0.0;
  const mid = Math.floor(n / 2);
  if (n % 2 === 1) return vals[mid];
  return (vals[mid - 1] + vals[mid]) / 2.0;
}

function CacheWriteMult(ttlSec) { return ttlSec >= 3600 ? M_CACHE_WRITE_1H : M_CACHE_WRITE_5M; }
function CacheWriteUnits(cw1h, cw5m, cwTotal) {
  cw1h = Number(cw1h) || 0; cw5m = Number(cw5m) || 0; cwTotal = Number(cwTotal) || 0;
  return (cw1h + cw5m) > 0 ? cw1h * M_CACHE_WRITE_1H + cw5m * M_CACHE_WRITE_5M : cwTotal * M_CACHE_WRITE_5M;
}

// Auto-compact fires 33k short of `min(auto-compact window, model window)` (see `CompactPoint` below).
// The window is NOT in the status-line payload; we resolve it the way CC does. CC's resolver (function `KV`, extracted from the running
// binary 2.1.233 on 2026-08-16), first hit wins:
//
//   1. env CLAUDE_CODE_AUTO_COMPACT_WINDOW — when the string is non-empty. Parsed by CC's `Tg`:
//      trim; an integer in exponent form (`5e5`) → that number; digits grouped by `_ , space NBSP
//      NNBSP` (`500,000`, `500_000`) → separators stripped; otherwise `parseInt(v, 10)` (`500k` → 500,
//      `abc` → NaN). NaN or ≤ 0 → INVALID → ignored, fall through to 2 (CC logs "using default").
//      > 1e6 → CAPPED to 1e6; then FLOORED at 1e5 (`Math.max(1e5, n)`), so `500k` → 500 → 100k.
//      `/autocompact` reports "CLAUDE_CODE_AUTO_COMPACT_WINDOW is set and takes precedence" — the
//      setting is ignored while the env var is valid.
//   2. settings `autoCompactWindow` (USER settings.json, top-level key — authoritative, no
//      observer-effect; `/autocompact` on 2.1.299 writes the per-model key instead, see below). Read through zod
//      `.int().min(1e5).max(1e6).optional().catch(undefined)`: an integer in [1e5, 1e6] is used;
//      ANYTHING else (non-integer, string, out of range, `null`, absent) is `undefined` = auto. NOT
//      clamped — it DROPS to auto (asymmetric with the env channel, which clamps).
//   3. client-data / experiment / model-tuned default. Re-extracted 2026-10-14 from 2.1.299 (resolver
//      `ev`): with no server client-data window and no experiment, a native 1M model on `auto` gets
//      its FULL window (source "model-default"). The server channels stay invisible to us, so the
//      value remains an estimate and is flagged as one. The earlier ~500k server default is gone.
//
// Blind channels: the `--autocompact` CLI flag has no payload field; we do not guess it. 2.1.299 also
// reads a per-model `modelSettings.<model>.autoCompactWindow` (what `/autocompact` now writes); we do
// not read it.
// Why the 1M branch stays separate from the 200k one: in 2026-07 (2.1.197) the server delivered a
// ~500k default, and the model window then overstated headroom and never warned before compaction.
// A server value can return with no CLI change; AUTO_COMPACT_1M is the one number to move when it does.
const AUTO_COMPACT_1M = 1000000;  // model-tuned `auto` default for the 1M regime (estimate; drifts server-side)
const CW_GROUPED = /^[+-]?\d{1,3}([_,\u00A0\u202F ])\d{3}(?:\1\d{3})*$/;
const CW_EXPONENT = /^[+-]?(\d+(\.\d*)?|\.\d+)[eE][+-]?\d+$/;
function ccParseInt(v) {   // CC's `Tg`
  const t = String(v).trim();
  if (t.length <= 32 && CW_EXPONENT.test(t)) { const n = Number(t); return Number.isInteger(n) ? n : NaN; }
  if (CW_GROUPED.test(t)) return parseInt(t.replace(/[_,\u00A0\u202F ]/g, ''), 10);
  return parseInt(t, 10);
}
function readAutoCompactWindow() {
  try {
    const env = process.env.CLAUDE_CODE_AUTO_COMPACT_WINDOW;
    if (env !== undefined && env !== '') {
      let n = ccParseInt(env);
      if (!Number.isNaN(n) && n > 0) {
        if (n > 1e6) n = 1e6;
        return { win: Math.max(1e5, n), source: 'env' };
      }
    }
    const s = readJson(join(ConfigHome, 'settings.json'));
    const v = s ? s.autoCompactWindow : undefined;
    if (Number.isInteger(v) && v >= 1e5 && v <= 1e6) return { win: v, source: 'settings' };
  } catch {}
  return { win: null, source: null };
}
// Effective auto-compact window + whether it's an ESTIMATE (on `auto`, using the default) vs an
// authoritative value resolved from env / settings.
function CompactWindow(ctxSize) {
  const { win } = readAutoCompactWindow();
  if (typeof win === 'number') return { win: Math.min(win, ctxSize), estimate: false };
  // 1M on `auto` → estimated default, capped at the model's own window as CC's resolver caps it
  // (a window in [700k, 1M) must never get a compaction point past its own end).
  if (ctxSize >= 700000) return { win: Math.min(AUTO_COMPACT_1M, ctxSize), estimate: true };
  return { win: ctxSize, estimate: false };                                 // 200k `auto` ≈ the model window
}
// The compaction point, as CC 2.1.299 computes it from the resolved window:
//   `_5`: effective window = window − min(max output tokens, `hlr` = 20000)  (summary reservation)
//   `N3`: threshold        = effective window − 13000                        (buffer)
// Every current model's max output exceeds 20k, so the point is window − 33000 for every window and
// every source. Blind channels — inputs that move the point without reaching the payload:
//   - CLAUDE_CODE_MAX_OUTPUT_TOKENS below 20000 shrinks the reservation, so compaction fires LATER
//     than this line says;
//   - CLAUDE_AUTOCOMPACT_PCT_OVERRIDE (`testPctOverride`, a percent in (0, 100]) sets the threshold
//     to min(floor(effective window × pct/100), effective window − 13000), so compaction fires
//     EARLIER than this line says.
const COMPACT_SUMMARY_RESERVE = 20000;   // CC `hlr`
const COMPACT_BUFFER = 13000;            // CC `N3`
function CompactPoint(win) { return win - COMPACT_SUMMARY_RESERVE - COMPACT_BUFFER; }
function CompactAt(ctxSize) { return CompactPoint(CompactWindow(ctxSize).win); }
// Auto-compact can also be OFF entirely — then the countdown (and its red `NOW`) is a lie: compaction
// never fires. CC checks THREE off switches, in this order, and so do we:
//
//   function GH(){ if(te.DISABLE_COMPACT) return!1;
//                  if(_r(process.env.DISABLE_AUTO_COMPACT)) return!1;
//                  return Ju("autoCompactEnabled",!0).value }
//
// Both env vars parse through the SAME truthiness rule: `te.DISABLE_COMPACT` is `Fe.bool()`, which is
// `_r(String(v))`, and `_r` is `["1","true","yes","on"].includes(v.toLowerCase().trim())`. So only
// '1' / 'true' / 'yes' / 'on' disable auto-compact; EVERY other value — including 'off', 'no', '0',
// 'false', '' and junk — leaves it ON and the countdown must keep rendering.
//
// Extracted from the running CC binary: 2026-07-04 (2.1.198, DISABLE_AUTO_COMPACT only) and
// re-extracted 2026-08-08 (2.1.225, all three + the shared parser). If CC's parser drifts, this
// allowlist must follow. Tickets: 2026-07-04-acoff-env-predicate-vs-cc,
// 2026-07-04-disable-compact-sibling-switch.
const CC_TRUTHY = ['1', 'true', 'yes', 'on'];
const ccEnvTrue = (v) => v != null && CC_TRUTHY.includes(String(v).toLowerCase().trim());
function autoCompactDisabled() {
  if (ccEnvTrue(process.env.DISABLE_COMPACT)) return true;
  if (ccEnvTrue(process.env.DISABLE_AUTO_COMPACT)) return true;
  const s = readJson(join(ConfigHome, 'settings.json'));
  if (s && s.autoCompactEnabled === false) return true;
  return false;
}
const AC_OFF = autoCompactDisabled();

// --- ANSI color helpers ----------------------------------------------------
// TWO non-signal tones and nothing else: chrome is 256-colour 240 (`DarkGray` — every label, unit,
// separator, connective and deliberately-quiet value), and a neutral value carries NO SGR at all.
// There is no second gray: SGR-2 is retired from this file entirely, and so is colour 250. Every
// other colour below is a CALIBRATED LADDER, where the colour is the meaning.
const ESC = '\x1b';
const Red = (t) => `${ESC}[31m${t}${ESC}[0m`;
const Green = (t) => `${ESC}[32m${t}${ESC}[0m`;
const Yellow = (t) => `${ESC}[33m${t}${ESC}[0m`;
const RedBold = (t) => `${ESC}[1;31m${t}${ESC}[0m`;
const White = (t) => `${ESC}[97m${t}${ESC}[0m`;
const Orange = (t) => `${ESC}[38;5;208m${t}${ESC}[0m`;
const Magenta = (t) => `${ESC}[95m${t}${ESC}[0m`;
const BrightCyan = (t) => `${ESC}[96m${t}${ESC}[0m`;
const DarkGray = (t) => `${ESC}[38;5;240m${t}${ESC}[0m`;
const ColdBlue = (t) => `${ESC}[38;5;33m${t}${ESC}[0m`;

function ColorEffort(lvl) {
  switch (lvl) {
    case 'low': return `${ESC}[38;5;220m${lvl}${ESC}[0m`;
    case 'medium': return `${ESC}[38;5;40m${lvl}${ESC}[0m`;
    case 'high': return `${ESC}[38;5;147m${lvl}${ESC}[0m`;
    case 'xhigh': return `${ESC}[38;5;61m${lvl}${ESC}[0m`;
    case 'max': return `${ESC}[1;38;5;255mMAX${ESC}[0m`;
    default: return lvl;
  }
}
function ColorCost(v, text) {
  if (isNil(v)) return text;
  if (v < 1) return DarkGray(text);
  if (v <= 5) return text;
  if (v <= 10) return White(text);
  if (v <= 20) return Yellow(text);
  if (v <= 50) return Orange(text);
  return RedBold(text);
}
function ColorByTokenCount(tokens, text) {
  if (isNil(tokens)) return text;
  if (tokens < 32000) return `${ESC}[38;5;46m${text}${ESC}[0m`;
  if (tokens < 128000) return `${ESC}[38;5;40m${text}${ESC}[0m`;
  if (tokens < 256000) return Yellow(text);
  if (tokens < 500000) return Orange(text);
  return RedBold(text);
}
function LegRGB(cost) {
  const greenAnchor = 0.05, yellowAnchor = 0.28, redAnchor = 0.50;
  const g = [0, 215, 0], y = [215, 215, 0], r = [215, 0, 0];
  if (cost <= greenAnchor) return g;
  if (cost >= redAnchor) return r;
  if (cost <= yellowAnchor) {
    const t = (cost - greenAnchor) / (yellowAnchor - greenAnchor);
    return [psRound(g[0] + (y[0] - g[0]) * t), psRound(g[1] + (y[1] - g[1]) * t), psRound(g[2] + (y[2] - g[2]) * t)];
  }
  const t = (cost - yellowAnchor) / (redAnchor - yellowAnchor);
  return [psRound(y[0] + (r[0] - y[0]) * t), psRound(y[1] + (r[1] - y[1]) * t), psRound(y[2] + (r[2] - y[2]) * t)];
}
function ColorLegCell(cost, text) {
  if (isNil(cost)) return text;
  const rgb = LegRGB(cost);
  return `${ESC}[38;2;${rgb[0]};${rgb[1]};${rgb[2]}m${text}${ESC}[0m`;
}

// The trend row's chips: foreground at the cell's own gradient colour, background at 30% of that
// same colour. The caller passes the WHOLE slot (value plus its pad), so the tint covers every cell
// of the slot and adjacent chips form one continuous band with no untinted gap between them.
function BgTint(rgb, text) {
  const m0 = psRound(rgb[0] * 0.30), m1 = psRound(rgb[1] * 0.30), m2 = psRound(rgb[2] * 0.30);
  return `${ESC}[38;2;${rgb[0]};${rgb[1]};${rgb[2]};48;2;${m0};${m1};${m2}m${text}${ESC}[0m`;
}

// --- Grid geometry ---------------------------------------------------------
// A fixed two-column grid: a 53-cell left column, the 2-cell divider `│ `, then a 62-cell right
// column — 117 cells in all. The left column's width positions the divider, so it NEVER overruns:
// its two unbounded strings (the model name, a spotlight driver) truncate with `…`. The right column
// may overrun and never truncates, because nothing renders to the right of it.
//
// Width is counted on the ANSI-stripped string, ONE CELL PER CODE POINT. Classified against the
// Unicode EastAsianWidth data, the glyphs this layout emits are either AMBIGUOUS — `▁▂▃▄▅▆▇█`
// (U+2581–2588), `→` U+2192, `←` U+2190, `│` U+2502, `◆` U+25C6, `·` U+00B7, `…` U+2026, `×` U+00D7,
// `—` U+2014 — or NEUTRAL: `⁂` U+2042, `⚠` U+26A0, `❆` U+2746. NOTHING here is Wide or Fullwidth, so
// no glyph is unconditionally double-width; only the Ambiguous ones can draw double, and only on a
// CJK-configured font or locale. Each glyph sits in a padded field of fixed width and each HALF is
// padded independently, so a double-drawn glyph pushes that one row's tail right — carrying that
// row's own divider when it is in the left half — and every other row keeps its alignment. A per-row
// effect, never a column-wide one. `…` is the one that matters most: it is the left column's
// truncation marker, and the left column is what positions the divider. See docs/status-line.md.
const ANSI_RE = /\x1b\[[0-9;]*m/g;
function visLen(s) { return [...String(s).replace(ANSI_RE, '')].length; }
function padTo(s, n) { const d = n - visLen(s); return d > 0 ? s + ' '.repeat(d) : s; }
function padStartTo(s, n) { const d = n - visLen(s); return d > 0 ? ' '.repeat(d) + s : s; }
function rtrim(s) { return String(s).replace(/ +$/, ''); }
// Right-truncate an UNSTYLED string to n cells, marking the cut with a trailing `…`.
function truncTo(s, n) {
  const cp = [...String(s)];
  if (cp.length <= n) return String(s);
  return cp.slice(0, Math.max(0, n - 1)).join('') + '…';
}
const LEFT_LABEL_W = 6, LEFT_VALUE_W = 45, LEFT_HALF_W = 53;
const RIGHT_LABEL_W = 7, RIGHT_VALUE_W = 53;
// One grid row. Labels are right-aligned in their own field, so within a column every label ends at
// the same screen column and the value text starts immediately after. The left half is padded to
// exactly 53 cells, so the divider lands in column 54 on EVERY row — including a row whose right
// half is empty, where the trailing space is trimmed and the divider is the line's last glyph.
// A ROW MAY NOT BEGIN WITH WHITESPACE. Leading spaces are stripped before the row reaches the
// screen, and every row's label leaves a different number of them (`model` 1 … the label-less
// runway row 8), so each row slid left by a different amount and the grid visibly bent — the right
// half dragged along with it, which is why the right column's labels staggered too. One near-black
// `.` takes the place of the FIRST pad space: position 0 is never whitespace, so nothing is
// stripped. ASCII, so it cannot misdraw; it REPLACES a space rather than being prepended, so the
// row stays 53 cells and no layout math moves. Interior padding was never affected.
const LEAD_DOT = `${ESC}[38;5;234m.${ESC}[0m`;
function guardLead(s) { return s.startsWith(' ') ? LEAD_DOT + s.slice(1) : s; }
// A label belongs to its value: a half with nothing to say renders as blank space, not as a label
// standing alone, and a row with nothing to say on either side does not render at all (returns
// null — the assembler filters it). This replaced the Dossier IV "six always-present rows, empty
// cluster shows its label alone" rule: a bare `cold` or `flags` is noise, and the agents label was
// worse, printing a glyph on every session that has never spawned an agent.
function gridRow(lLabel, lValue, rLabel, rValue) {
  const lHas = visLen(lValue) > 0, rHas = visLen(rValue) > 0;
  if (!lHas && !rHas) return null;
  const left = padTo(rtrim(padStartTo(lHas ? lLabel : '', LEFT_LABEL_W) + '  ' + lValue), LEFT_HALF_W);
  const right = rtrim(padStartTo(rHas ? rLabel : '', RIGHT_LABEL_W) + (rHas ? '  ' + rValue : ''));
  return guardLead(right ? left + DarkGray('│ ') + right : left + DarkGray('│'));
}

// The totalCostUSD of the transcript's LAST `cost-state` record carrying a numeric total, or null.
// Searched backward from the end of the bytes in hand. Only a line whose TOP-LEVEL type is
// `cost-state` counts: a message that quotes one carries it JSON-escaped inside a string, which the
// raw pre-test cannot match and the parse would reject anyway.
function lastCostStateTotal(buf) {
  let pos = buf.length;
  while (pos > 0) {
    const hit = buf.lastIndexOf('cost-state', pos - 1);
    if (hit < 0) return null;
    const start = buf.lastIndexOf(0x0a, hit) + 1;
    let end = buf.indexOf(0x0a, hit); if (end < 0) end = buf.length;
    const line = buf.subarray(start, end).toString('utf8').trim();
    if (/"type"\s*:\s*"cost-state"/.test(line)) {
      try {
        const p = JSON.parse(line);
        const t = p?.totalCostUSD;
        if (p?.type === 'cost-state' && typeof t === 'number' && Number.isFinite(t)) return t;
      } catch {}
    }
    pos = start;
  }
  return null;
}

// === Per-session cumulative-token rollups (incremental transcript scan) =====
function UpdateSessionRollups(sessionId, tpath, currentCost, projRoot, mainModel, sessionName) {
  if (!sessionId || !tpath || !existsSync(tpath)) return null;
  const statsDir = join(claudeStateDir(projRoot), 'statusline-stats');
  if (!TABLE) { try { if (!existsSync(statsDir)) mkdirSync(statsDir, { recursive: true }); } catch {} }
  const statsPath = join(statsDir, sessionId + '.json');
  // The text as read, kept for the skip-unchanged compare at the write below. Table mode never reads
  // it: it starts from nothing, so no resume detection runs against a cost it never saw.
  let priorText = null;
  if (!TABLE) { try { if (existsSync(statsPath)) priorText = readFileSync(statsPath, 'utf8'); } catch {} }
  let r = null;
  if (priorText !== null) { try { r = JSON.parse(priorText); } catch { r = null; } }
  const hadPrior = r !== null;
  // The stats file's own mtime = the last render's time (read BEFORE this render overwrites it); it
  // is the sweep trigger's only state — see the housekeeping sweep below.
  let priorMtimeSec = null;
  if (hadPrior) { try { priorMtimeSec = statSync(statsPath).mtimeMs / 1000; } catch {} }
  const freshRollup = () => ({
    lastByteOffset: 0, nLegs: 0, sumUnits: 0, sumOutputTokens: 0, lastMsgId: '',
    lastInputBilled: 0, lastOutputTokens: 0, lastSeenCost: 0, lastLegCost: null,
    perLegUnits: [], perLegOwnUnits: [], perLegModels: [], lastLegTs: null, lastWarm: 0,
    nColdLegs: 0, coldWastedUnits: 0, lastColdLegIdx: 0, lastColdWastedUnits: 0, coldLegs: [],
    lastLegTtlSec: 0, recentWriteTtls: [], recentLegs: [], seenMsgIds: [], mainModel: '',
    runIdx: 0, runStartLeg: 0, runStartCost: 0, dialogues: [],
  });
  // The stats file is written as a PROJECTION of the declared shape, never as "the object we read
  // plus whatever it already had": UpdateSessionRollups mutates what it reads and writes it back, so
  // a key nothing writes any more rides along for the life of the session file (a retired key
  // survives even a forced full re-bank). The key list is DERIVED from freshRollup(), not
  // hand-maintained — a field added to the fresh shape is preserved automatically and only genuinely
  // unknown keys drop. The one optional key is assigned outside the fresh shape, conditional and
  // live; losing sessionName would silently break the fact sheet's FOREIGN naming. (The retired
  // modelSwitch / modelSwitchedAtLeg stamps are DERIVED per render from perLegModels now —
  // modelSwitchReport — so old files' stale stamps are dropped by this projection, by design.)
  // No version marker: a marker is itself a new key, and the older build that resets on a
  // missing required key ignores every key it does not know — so a marker could only ever help
  // readers built after it exists, which are exactly the readers that need no help.
  // BACK-COMPAT, one entry, retire per spec §A9.1 (2026-08-22): the 5.x build — deployed until every
  // config home installs 6.x — lists `openingLegs` in its requiredFields, so a stats file without it
  // reads as structurally unusable and gets RESET, destroying sessionName and runStartLeg, neither
  // of which a later render can re-derive. Nothing in this
  // build reads or fills the key; it is a placeholder that keeps a lagging reader from throwing the
  // file away. RETIRE IT once every config home on every machine reports SL_VERSION >= 6.0.0.0 —
  // one grep per machine, so the condition is checkable rather than remembered.
  // Ticket: .inbox/2026-08-22-retire-openinglegs-rollup-compat-key.md
  const ROLLUP_COMPAT_KEYS = { openingLegs: [] };
  const ROLLUP_OPTIONAL_KEYS = ['sessionName'];
  const ROLLUP_KEYS = new Set([...Object.keys(freshRollup()), ...ROLLUP_OPTIONAL_KEYS,
    ...Object.keys(ROLLUP_COMPAT_KEYS)]);
  if (!hadPrior) r = freshRollup();

  // perLegModels (4.4) is REQUIRED (not additive): a pre-4.4 stats file triggers the one-time full
  // rescan so every banked leg gets its model (else old legs would stay flat-priced).
  const requiredFields = ['lastByteOffset', 'nLegs', 'sumUnits', 'sumOutputTokens',
    'lastMsgId', 'lastInputBilled', 'lastOutputTokens', 'lastSeenCost',
    'lastLegCost', 'perLegUnits', 'perLegOwnUnits', 'perLegModels'];
  let needsReset = false;
  for (const f of requiredFields) { if (!(f in r)) { needsReset = true; break; } }
  if (needsReset) {
    r = freshRollup();
  }
  if (isNil(r.perLegUnits)) r.perLegUnits = [];
  if (isNil(r.perLegOwnUnits)) r.perLegOwnUnits = [];
  // Patch additive cold-cache fields onto an existing (non-reset) rollup that predates them.
  if (!('lastLegTs' in r)) r.lastLegTs = null;
  if (!('lastWarm' in r)) r.lastWarm = 0;
  if (!('nColdLegs' in r)) r.nColdLegs = 0;
  if (!('coldWastedUnits' in r)) r.coldWastedUnits = 0;
  if (!('lastColdLegIdx' in r)) r.lastColdLegIdx = 0;
  if (!('lastColdWastedUnits' in r)) {
    r.lastColdWastedUnits = (Number(r.nColdLegs) === 1) ? Number(r.coldWastedUnits) : 0;
  }
  // Additive, NEVER required (a required key is the reset ping-pong of the rollup-projection ticket
  // all over again): per-cold-leg { idx, avoidableUnits, model, cw } records, so the cold tax can be
  // priced at the model that paid each leg (`cw` added in 6.1.19; records without it still read). A lagging 6.1.x home's projection drops the key on its
  // next write; this build re-patches [] and, finding it incomplete (length !== nColdLegs), the read
  // side falls back to the raw accumulators — today's figure, never a wrong new one, and no reset.
  if (!('coldLegs' in r)) r.coldLegs = [];
  // Additive, NEVER required: the message ids this session has already banked, so the incremental
  // scan dedups GLOBALLY — the same discipline getScannedLegs uses. A fork or history rewrite
  // re-emits an earlier assistant line verbatim thousands of lines later, and an adjacent-only
  // dedup banks that re-emission as a second leg: the banked world then disagrees with the scanned
  // world on the leg count, on every leg index, and — through the re-emitted leg's warm baseline —
  // on whether the next leg was cold. One id per banked leg, the same order of size as the per-leg
  // arrays beside it. A lagging home's projection drops the key; this build re-patches [], which
  // forgets the ids banked so far and degrades to the adjacent-only behaviour — today's answer,
  // never a wrong new one. Ticket: .inbox/2026-08-29-nonadjacent-dup-msgids-bank-vs-scan-divergence.md
  if (!Array.isArray(r.seenMsgIds)) r.seenMsgIds = [];
  if (!('lastLegTtlSec' in r)) r.lastLegTtlSec = 0;
  if (!('recentWriteTtls' in r)) r.recentWriteTtls = [];
  if (!('recentLegs' in r)) r.recentLegs = [];
  if (!('mainModel' in r)) r.mainModel = '';
  if (!('runIdx' in r)) r.runIdx = 0;
  if (!('runStartLeg' in r)) r.runStartLeg = 0;
  // Additive, NEVER required: the current run's starting amount (see the resume detection below).
  // A file without it (written before this build, or by a lagging home's projection) reads as 0,
  // which prices the run from the whole payload — the previous build's figure, and no reset.
  if (!(typeof r.runStartCost === 'number' && Number.isFinite(r.runStartCost) && r.runStartCost >= 0)) r.runStartCost = 0;
  // Additive, NEVER required: the dialogues this session has joined (open-dialogues.mjs — one entry
  // per dialogue file: { file, label, shell, command }). A stats file without the key was written
  // before this build (or by a lagging one): its offset already sits past every watch armed so far,
  // so the detection runs ONCE over the bytes before that offset (the backfill below). A lagging
  // build that drops the key costs one more backfill, which finds the same entries.
  const needDialogueBackfill = hadPrior && !needsReset && !Array.isArray(r.dialogues);
  if (!Array.isArray(r.dialogues)) r.dialogues = [];
  const skipLastLegCost = needsReset;
  const nLegsBefore = Number(r.nLegs);

  // Resume detection — BEFORE the scan (it needs nLegs as of the previous run). On a resume, CC
  // restores total_cost_usd from the transcript's last `cost-state` record (a record CC writes when a
  // run ends; not every run writes one), and starts at $0 only when there is none. So the payload
  // can restart at $0 or at an older total than the last one seen, while the rollup spans every run
  // of the transcript. A cost that fell below the last seen one marks a new run: the pricing window
  // starts at the current leg count, and the run's starting amount (runStartCost) is the total CC
  // restored — read from the transcript once, on this render, below. Base = (cost − runStartCost) /
  // this run's units; earlier legs stay listed and are priced at this run's rate (sidecar
  // runStartLeg says so).
  let resumeDetected = false;
  if (hadPrior && !needsReset && Number(currentCost) < Number(r.lastSeenCost) - 1e-9) {
    resumeDetected = true;
    r.runIdx = Number(r.runIdx) + 1;
    r.runStartLeg = Number(r.nLegs);
    r.runStartCost = 0;
    r.lastSeenCost = 0;
    r.lastLegCost = null;
  }

  try {
    if (existsSync(tpath)) {
      let fileBuf = readFileSync(tpath);
      if (TRANSCRIPT_MAXBYTES != null && fileBuf.length > TRANSCRIPT_MAXBYTES) fileBuf = fileBuf.subarray(0, TRANSCRIPT_MAXBYTES);
      const totalLen = fileBuf.length;
      // The run's starting amount, read on the detection render only: the current run has written
      // no `cost-state` record yet, so the last one in the file is the one CC restored from. Used
      // only when it is at most this render's cost (else 0: a run never starts below $0). `last` is
      // then measured from it, so a leg that lands in this same render shows its own cost.
      if (resumeDetected) {
        const restored = lastCostStateTotal(fileBuf);
        r.runStartCost = (restored != null && restored > 0 && restored <= Number(currentCost) + 1e-9) ? restored : 0;
        r.lastSeenCost = r.runStartCost;
      }
      if (Number(r.lastByteOffset) > totalLen) {
        r.lastByteOffset = 0; r.nLegs = 0; r.sumUnits = 0; r.sumOutputTokens = 0;
        r.lastInputBilled = 0; r.lastOutputTokens = 0; r.perLegUnits = []; r.perLegOwnUnits = [];
        r.perLegModels = []; r.runStartLeg = 0; r.runStartCost = 0;
        if (resumeDetected) r.lastSeenCost = 0;
        // The cold counters and clock reset with the arrays — the rescan below re-derives all of
        // them; leaving them standing would double-count every cold leg the rescan re-walks.
        r.nColdLegs = 0; r.coldWastedUnits = 0; r.lastColdWastedUnits = 0; r.lastColdLegIdx = 0;
        r.coldLegs = []; r.lastLegTs = null; r.lastLegTtlSec = 0; r.seenMsgIds = [];
        r.dialogues = [];
        if ('recentWriteTtls' in r) r.recentWriteTtls = [];
        if ('recentLegs' in r) r.recentLegs = [];
        if ('lastWarm' in r) r.lastWarm = 0;
      } else if (needDialogueBackfill && Number(r.lastByteOffset) > 0) {
        detectDialoguesInText(fileBuf.subarray(0, Number(r.lastByteOffset)).toString('utf8'), projRoot, r.dialogues);
      }
      if (Number(r.lastByteOffset) < totalLen) {
        const newText = fileBuf.subarray(Number(r.lastByteOffset)).toString('utf8');
        const lastNl = newText.lastIndexOf('\n');
        if (lastNl >= 0) {
          const processable = newText.substring(0, lastNl + 1);
          const consumedBytes = Buffer.byteLength(processable, 'utf8');
          const seenIds = new Set(r.seenMsgIds);
          for (let line of processable.split('\n')) {
            line = line.trim();
            if (!line) continue;
            if (!/"type"\s*:\s*"assistant"/.test(line)) continue;
            try {
              const p = JSON.parse(line);
              if (p.type !== 'assistant') continue;
              // Dialogue detection BEFORE the dedup skip: Claude Code writes one line per content
              // block, all under one message id, and the watch's tool_use block is rarely the first.
              // The raw-line pre-test inside keeps ordinary lines at one substring search.
              detectDialoguesInLine(line, projRoot, r.dialogues, p);
              const msgId = p?.message?.id;
              // First-wins GLOBAL dedup, keyed on every id this session has banked — the identical
              // discipline getScannedLegs uses, at the identical point in the line (before the usage
              // and synthetic tests), so the banked world and the scanned world cannot disagree
              // about what counts as a leg. Exact for MAIN transcripts (per-block dup lines carry
              // byte-identical usage); agent transcripts carry PROGRESSIVE output_tokens and are
              // handled by the max-wins branch in UpdateAgentRollups, never by this scan.
              if (!msgId || seenIds.has(msgId)) continue;
              seenIds.add(msgId); r.seenMsgIds.push(msgId);
              const u = p?.message?.usage;
              if (!u) continue;
              const inTok = Number(u.input_tokens) || 0;
              const cwTok = Number(u.cache_creation_input_tokens) || 0;
              const crTok = Number(u.cache_read_input_tokens) || 0;
              const outTok = Number(u.output_tokens) || 0;
              const cw1h = Number(u.cache_creation?.ephemeral_1h_input_tokens) || 0;
              const cw5m = Number(u.cache_creation?.ephemeral_5m_input_tokens) || 0;
              const legTtlSec = cw1h > 0 ? 3600 : (cw5m > 0 ? 300 : 0);
              const cwUnits = CacheWriteUnits(cw1h, cw5m, cwTok);
              const units = inTok * M_INPUT + cwUnits + crTok * M_CACHE_READ + outTok * M_OUTPUT;
              const ownUnits = inTok * M_INPUT + cwUnits + outTok * M_OUTPUT;
              const legModel = String(p?.message?.model ?? '');
              // Placeholder lines are NOT legs (isSyntheticLeg — the SAME predicate getScannedLegs
              // uses, so the two scans can never disagree): a `<synthetic>` line or an all-zero-usage
              // line processed no tokens. Skipped AFTER the message-id dedup and BEFORE any state is
              // touched, so it consumes no leg index and no sparkline cell,
              // and — critically — does not reset the cold-cache clock: it refreshed no cache.
              // Its id is already in `seenMsgIds` (recorded above, as getScannedLegs records it), so
              // a multi-line placeholder is dropped once by the dedup and once here, never banked.
              if (isSyntheticLeg({ model: legModel, inT: inTok, cw: cwTok, cr: crTok, out: outTok })) continue;
              r.nLegs = Number(r.nLegs) + 1;
              r.sumUnits = Number(r.sumUnits) + units;
              r.sumOutputTokens = Number(r.sumOutputTokens) + outTok;
              // Still stamped although `seenMsgIds` now does the deduping: `lastMsgId` is on
              // requiredFields, and a deployed reader that finds it missing resets the whole file.
              r.lastMsgId = msgId;
              r.lastInputBilled = inTok + cwTok + crTok;
              r.lastOutputTokens = outTok;
              r.perLegUnits.push(units);
              r.perLegOwnUnits.push(ownUnits);
              r.perLegModels.push(legModel);
              let legTs = null;
              if (p.timestamp) legTs = parseUtcEpoch(p.timestamp);
              const prevWarm = Number(r.lastWarm); // tokens warm one leg ago
              if (legTs != null && r.lastLegTs != null) {
                const gap = legTs - Number(r.lastLegTs);
                const prevTtl = Number(r.lastLegTtlSec) > 0 ? Number(r.lastLegTtlSec) : 300;
                const blLowReadBack = (crTok < 0.5 * cwTok);
                const blCollapsed = (prevWarm > 0 && crTok < prevWarm * 0.7);
                // Twin of leg-driver.mjs testColdLeg — the SHAPE test only (gap > TTL, and the 0.5
                // read-back or 0.7 collapse ratio), kept in lockstep; no size floor. A collapse WITHOUT
                // a TTL-exceeding gap is the `compacted` display class (getDriver) and deliberately does
                // NOT count here: `gap > prevTtl` keeps the cold-tax counters clean of mid-session
                // compactions. Every cold-SHAPED leg is banked; which of them the tax COUNTS is the
                // read side's dollar gate (COLD_PREMIUM_MIN_USD), which needs a `base` this scan lacks.
                if (gap > prevTtl && (blLowReadBack || blCollapsed)) {
                  const thisColdWaste = cwUnits - (cwTok * M_CACHE_READ);
                  r.nColdLegs = Number(r.nColdLegs) + 1;
                  r.coldWastedUnits = Number(r.coldWastedUnits) + thisColdWaste;
                  r.lastColdWastedUnits = thisColdWaste;
                  r.lastColdLegIdx = Number(r.nLegs);
                  // Per-cold-leg record: raw avoidable units (storage basis, reads at 0.10) + the
                  // model that paid them + the leg's cache-write tokens, so the read side can price
                  // the read-equivalent at that model's read rate (pricedColdAvoidable) and weight
                  // the leg against the CURRENT main model (never frozen to the scan-time label).
                  // `cw` is additive (6.1.19): older records lack it and keep their stored figure.
                  // Bounded — one small record per cold leg.
                  r.coldLegs.push({ idx: Number(r.nLegs), avoidableUnits: thisColdWaste, model: legModel, cw: cwTok });
                }
              }
              if (!('recentLegs' in r)) r.recentLegs = [];
              const blGap = (legTs != null && r.lastLegTs != null) ? legTs - Number(r.lastLegTs) : null;
              const blTtl = Number(r.lastLegTtlSec) > 0 ? Number(r.lastLegTtlSec) : 300;
              r.recentLegs.push({ idx: Number(r.nLegs), inT: inTok, cw: cwTok, cwUnits, cr: crTok, out: outTok, units, gapToPrev: blGap, coldTtl: blTtl, prevWarm, model: legModel });
              if (r.recentLegs.length > 12) r.recentLegs = r.recentLegs.slice(-12);
              if (legTs != null) r.lastLegTs = legTs;
              r.lastWarm = crTok + cwTok;
              if (legTtlSec > 0) {
                if (!('recentWriteTtls' in r)) r.recentWriteTtls = [];
                r.recentWriteTtls.push(legTtlSec);
                if (r.recentWriteTtls.length > 8) r.recentWriteTtls = r.recentWriteTtls.slice(-8);
                r.lastLegTtlSec = r.recentWriteTtls.includes(3600) ? 3600 : 300;
              }
            } catch {}
          }
          r.lastByteOffset = Number(r.lastByteOffset) + consumedBytes;
        }
      }
    }
  } catch {}

  if (hadPrior && !skipLastLegCost && Number(r.nLegs) > nLegsBefore) {
    const delta = Number(currentCost) - Number(r.lastSeenCost);
    if (delta > 0) r.lastLegCost = delta;
  }
  r.lastSeenCost = Number(currentCost);

  // The model-switch stamp is gone: the switch is a TRANSCRIPT fact, derived per render from the
  // banked perLegModels (modelSwitchReport, at the sidecar build) — a display-label change alone
  // neither adds nor removes it. mainModel is still recorded (cheap truth for rigs and readers).
  if (mainModel) r.mainModel = String(mainModel);
  // Session name (payload session_name: /rename · --name, else the AI title) — persisted so the
  // fact sheet's FOREIGN guard can name THIS session in words; a nameless render never clears it.
  if (sessionName) r.sessionName = sessionName;

  // Write the projection (see ROLLUP_KEYS above), not `r` itself — anything outside the declared
  // shape is dropped here rather than carried forward forever. Existing key order is preserved.
  const rOut = {};
  for (const k of Object.keys(r)) { if (ROLLUP_KEYS.has(k)) rOut[k] = r[k]; }
  // A back-compat key already in the file rode through the loop above untouched; one that was never
  // there gets stamped now, so a file this build CREATED is also safe for a lagging reader.
  for (const [k, v] of Object.entries(ROLLUP_COMPAT_KEYS)) if (!(k in rOut)) rOut[k] = v;

  // Housekeeping sweep — runs on a NEW session's first render OR on a session's first render on a
  // new UTC day (the stats file's pre-write mtime vs NOW, calendar-day compare). "New session only"
  // was too rare: sessions here live for days, so nothing reclaimed stale entries for weeks; and
  // ConfigHome/statusline-stats is only ever written when the payload has no cwd, so nothing else
  // reclaims it. Cutoff 7 days. Stats dirs: .json = expired session state (incl. .agents.json /
  // .nudge.json / .sidecar.json), .tmp. = an orphaned atomic-write temp — a concurrent writer's
  // in-flight temp is never that old. The current session's own files (every `<sessionId>.` name)
  // are never touched. The state dirs themselves (<cwd>/.claude and ConfigHome) are swept ONLY for
  // the orphaned atomic-write temps of statusline-last.json and statusline-quota.json, and for the
  // legacy statusline-last.json itself — older builds wrote it on every render; this build writes it
  // nowhere, so a copy 7 days old has no writer left. Never anything else in those dirs.
  // Best-effort, never throws.
  const utcDay = (sec) => Math.floor(sec / 86400);
  const doSweep = !hadPrior || (priorMtimeSec !== null && utcDay(priorMtimeSec) < utcDay(NOW));

  // Skip-unchanged: an idle render produces the same bytes, and rewriting them wakes every session
  // whose Claude Code watches this folder. A sweep render always writes: the day-rollover trigger
  // above reads this file's mtime, and the forced write keeps it firing once per day, not per render.
  const outText = JSON.stringify(rOut, null, 2);
  if (!TABLE && (doSweep || outText !== priorText)) {
    try { atomicWriteFile(statsPath, outText); } catch {}
  }

  if (!TABLE && doSweep) {
    try {
      const cutoff = NOW - 7 * 86400;
      const stateMatch = (n) => n.endsWith('.json') || n.includes('.tmp.');
      const sidecarTmpMatch = (n) => n === 'statusline-last.json'
        || n.startsWith('statusline-last.json.tmp.')
        || n.startsWith('statusline-quota.json.tmp.');
      // Stats folders age each session's files TOGETHER (groupBySession): a live idle session writes
      // only its snapshot heartbeat, so its unchanged agents cache and other files must not be swept
      // on their own mtimes. The two state-dir sweeps below do not group.
      const keep = { match: stateMatch, keepPrefix: sessionId + '.', groupBySession: true };
      sweepStaleFiles(statsDir, cutoff, keep);
      const globalStatsDir = join(ConfigHome, 'statusline-stats');
      if (globalStatsDir !== statsDir) sweepStaleFiles(globalStatsDir, cutoff, keep);
      if (projRoot) sweepStaleFiles(join(projRoot, '.claude'), cutoff, { match: sidecarTmpMatch });
      sweepStaleFiles(ConfigHome, cutoff, { match: sidecarTmpMatch });
    } catch {}
  }
  return r;
}

// === Sub-agent cost rollup =================================================
const AGENT_SCAN_THROTTLE = 15;
function walkAgentFiles(dir, out) {
  let entries;
  try { entries = readdirSync(dir, { withFileTypes: true }); } catch { return; }
  for (const e of entries) {
    const fp = join(dir, e.name);
    if (e.isDirectory()) walkAgentFiles(fp, out);
    else if (e.isFile() && /^agent-.*\.jsonl$/.test(e.name)) out.push(fp);
  }
}
// Agent label = the task, read from the agent's FIRST user message (the parent-issued prompt). The
// transcript carries no harness metadata (no description/label field), so prompt text is the only
// in-file source. Boilerplate openers are stripped so the task shows from the first character.
function agentLabelFromText(s) {
  if (!s) return '';
  let t = String(s).replace(/\s+/g, ' ').trim();
  // Structured prompts (workflow fan-outs especially) bury the task after a long SHARED preamble;
  // measured on real siblings, divergence starts right at a "TASK:" marker — prefer the text after it.
  const m = t.match(/\b(?:your )?task\b\s*(?:\([^)]{0,60}\))?\s*[:—–]\s*/i);
  if (m && t.length - (m.index + m[0].length) >= 12) t = t.slice(m.index + m[0].length);
  t = t.replace(/^you are (an? |the )?/i, '').replace(/^context\s*[—:–-]+\s*/i, '');
  t = t.replace(/^[#*`>\s]+/, '');
  return t.slice(0, 160);
}
function agentLabelFromEntry(p) {
  const c = p?.message?.content;
  if (typeof c === 'string') return agentLabelFromText(c);
  if (Array.isArray(c)) { for (const b of c) { if (b && b.type === 'text' && typeof b.text === 'string') return agentLabelFromText(b.text); } }
  return '';
}
// One-time backfill for cache entries scanned before labels existed: read only the file head.
function agentLabelFromFileHead(fp) {
  try {
    const fd = openSync(fp, 'r');
    const buf = Buffer.alloc(262144);
    const n = readSync(fd, buf, 0, buf.length, 0);
    closeSync(fd);
    for (const line of buf.subarray(0, n).toString('utf8').split('\n')) {
      const t = line.trim();
      if (!t || !/"type"\s*:\s*"user"/.test(t)) continue;
      try { const p = JSON.parse(t); if (p.type === 'user') { const l = agentLabelFromEntry(p); if (l) return l; } } catch {}
    }
  } catch {}
  return '';
}
function agentIdFromPath(fp) { return String(fp).replace(/^.*agent-/, '').replace(/\.jsonl$/, '').slice(0, 9); }
// (Model → price lives in leg-driver.mjs's MODEL_PRICES — shared with handover-facts.)
// `runIdx` = the main rollup's current run (see UpdateSessionRollups' resume detection). Every
// entry is stamped with the run it was FIRST seen in; only this run's agents count toward the
// aggregate, matching the run's spend (total_cost_usd minus the amount CC restored at the resume),
// which is this run's scope.
function UpdateAgentRollups(sessionId, tpath, projRoot, mainModelKey, runIdx) {
  if (!sessionId || !tpath) return null;
  const subDir = tpath.replace(/\.jsonl$/, '') + require_sep() + 'subagents';
  if (!existsSync(subDir)) return null;
  const statsDir = join(claudeStateDir(projRoot), 'statusline-stats');
  if (!TABLE) { try { if (!existsSync(statsDir)) mkdirSync(statsDir, { recursive: true }); } catch {} }
  const cachePath = join(statsDir, sessionId + '.agents.json');
  // Table mode starts from nothing: the cache is built fresh in memory and never read or written.
  let cache = (!TABLE && existsSync(cachePath)) ? readJson(cachePath) : null;
  // The file's content as read, re-serialized, for the skip-unchanged compare after the scan.
  const priorCacheText = (cache !== null && typeof cache === 'object') ? JSON.stringify(cache, null, 2) : null;
  if (cache === null || !('agents' in cache)) cache = { lastScanTs: 0, agents: [] };
  if (isNil(cache.agents)) cache.agents = [];
  runIdx = Number(runIdx) || 0;
  const nEpoch = NOW;
  const byPath = {};
  for (const a of cache.agents) { if (a && a.path) byPath[String(a.path)] = a; }
  const doScan = (cache.agents.length === 0) || ((nEpoch - Number(cache.lastScanTs)) >= AGENT_SCAN_THROTTLE);
  if (doScan) {
    try {
      const files = [];
      walkAgentFiles(subDir, files);
      for (const fp of files) {
        let e = byPath[fp];
        if (!e) { e = { path: fp, offset: 0, units: 0, ownUnits: 0, legs: 0, out: 0, maxCtx: 0, maxLegUnits: 0, label: '', model: '', lastMsgId: '', lastOut: 0, lastLegUnits: 0, seenLegs: {}, run: runIdx }; byPath[fp] = e; }
        if (!('run' in e)) e.run = runIdx;
        // Per-id leg state, the agent-transcript answer to the main scan's `seenMsgIds` (which cannot
        // be reused here: a main transcript's duplicate lines are byte-identical, so first-wins is
        // exact, while an agent's duplicate lines carry PROGRESSIVE output_tokens and must be folded
        // into the leg they belong to). Keyed on the message id rather than on adjacency, so a
        // re-emitted line lands back on its own leg however far away the first copy sits. One small
        // record per agent leg. Additive and never required: an entry written by a build that does
        // not know the key arrives without it and is re-seeded from the adjacency stamp below, which
        // keeps a group straddling that boundary resolving as it did before.
        if (!e.seenLegs || typeof e.seenLegs !== 'object') e.seenLegs = {};
        if (e.lastMsgId && Object.keys(e.seenLegs).length === 0) {
          e.seenLegs[e.lastMsgId] = { out: Number(e.lastOut) || 0, units: Number(e.lastLegUnits) || 0 };
        }
        // Idle skip: an unchanged transcript (same mtime, same size as the banked offset) is not
        // re-read and not label-backfilled. `mtimeMs` is bookkeeping only, never counted/displayed;
        // an entry without it (older cache) takes the full path once and gains it.
        let len = 0, mtimeMs = null; try { const st = statSync(fp); len = st.size; mtimeMs = st.mtimeMs; } catch {}
        if (mtimeMs !== null && e.mtimeMs === mtimeMs && Number(e.offset) === len) continue;
        if (mtimeMs !== null) e.mtimeMs = mtimeMs;
        if (Number(e.offset) > len) { e.offset = 0; e.units = 0; e.ownUnits = 0; e.legs = 0; e.out = 0; e.maxCtx = 0; e.maxLegUnits = 0; e.label = ''; e.model = ''; e.lastMsgId = ''; e.lastOut = 0; e.lastLegUnits = 0; e.seenLegs = {}; e.run = runIdx; }
        if (Number(e.offset) < len) {
          try {
            const buf = readFileSync(fp);
            const txt = buf.subarray(Number(e.offset)).toString('utf8');
            const lastNl = txt.lastIndexOf('\n');
            if (lastNl >= 0) {
              const proc = txt.substring(0, lastNl + 1);
              const consumed = Buffer.byteLength(proc, 'utf8');
              for (let line of proc.split('\n')) {
                line = line.trim();
                if (!line) continue;
                if (!e.label && /"type"\s*:\s*"user"/.test(line)) {
                  try { const up = JSON.parse(line); if (up.type === 'user') { const lbl = agentLabelFromEntry(up); if (lbl) e.label = lbl; } } catch {}
                  continue;
                }
                if (!/"type"\s*:\s*"assistant"/.test(line)) continue;
                try {
                  const p = JSON.parse(line);
                  if (p.type !== 'assistant') continue;
                  if (p?.message?.model) e.model = String(p.message.model);
                  const mid = p?.message?.id;
                  if (!mid) continue;
                  const u = p?.message?.usage;
                  if (!u) continue;
                  const outTok = Number(u.output_tokens) || 0;
                  const seen = e.seenLegs[mid];
                  if (seen) {
                    // Max-wins on output_tokens: agent transcripts stream one line per content
                    // block with PROGRESSIVE output_tokens (the last line carries the total; the
                    // first is a tiny partial). Input/cache fields are identical across the group,
                    // so only the output delta is banked. The record persists per entry, so a group
                    // straddling two scans still resolves — and so does a line re-emitted by a fork
                    // or history rewrite, which is not adjacent to its first copy and used to bank a
                    // whole second leg, inflating the agent's units, output and dollars.
                    const prevOut = Number(seen.out) || 0;
                    if (outTok > prevOut) {
                      const dU = (outTok - prevOut) * M_OUTPUT;
                      e.units = Number(e.units) + dU;
                      e.ownUnits = Number(e.ownUnits) + dU;
                      e.out = Number(e.out) + (outTok - prevOut);
                      seen.out = outTok;
                      seen.units = Number(seen.units) + dU;
                      if (Number(seen.units) > Number(e.maxLegUnits || 0)) e.maxLegUnits = Number(seen.units);
                      // The adjacency stamps stay current for a reader that only knows them.
                      e.lastMsgId = mid; e.lastOut = seen.out; e.lastLegUnits = seen.units;
                    }
                    continue;
                  }
                  const inTok = Number(u.input_tokens) || 0, cwTok = Number(u.cache_creation_input_tokens) || 0;
                  const crTok = Number(u.cache_read_input_tokens) || 0;
                  const cwUnits = CacheWriteUnits(u.cache_creation?.ephemeral_1h_input_tokens, u.cache_creation?.ephemeral_5m_input_tokens, cwTok);
                  const legU = inTok * M_INPUT + cwUnits + crTok * M_CACHE_READ + outTok * M_OUTPUT;
                  e.units = Number(e.units) + legU;
                  e.ownUnits = Number(e.ownUnits) + (inTok * M_INPUT + cwUnits + outTok * M_OUTPUT);
                  if (legU > Number(e.maxLegUnits || 0)) e.maxLegUnits = legU;
                  e.legs = Number(e.legs) + 1;
                  e.out = Number(e.out) + outTok;
                  const ctx = inTok + cwTok + crTok;
                  if (ctx > Number(e.maxCtx)) e.maxCtx = ctx;
                  e.lastMsgId = mid;
                  e.lastOut = outTok;
                  e.lastLegUnits = legU;
                  e.seenLegs[mid] = { out: outTok, units: legU };
                } catch {}
              }
              e.offset = Number(e.offset) + consumed;
            }
          } catch {}
        }
        if (!e.label) e.label = agentLabelFromFileHead(fp) || agentIdFromPath(fp);
      }
      const priorScanTs = cache.lastScanTs;
      cache.lastScanTs = nEpoch;
      cache.run = runIdx;
      cache.agents = Object.values(byPath);
      // Skip-unchanged, ignoring lastScanTs (it moves on every scan): an idle session's cache keeps
      // its bytes, so its folder sees no write. The stored lastScanTs then stays old and the next
      // render scans again — stat-only, through the mtime+size idle skip above.
      const unchanged = priorCacheText !== null
        && JSON.stringify({ ...cache, lastScanTs: priorScanTs }, null, 2) === priorCacheText;
      if (!unchanged && !TABLE) { try { atomicWriteFile(cachePath, JSON.stringify(cache, null, 2)); } catch {} }
    } catch {}
  }
  // This run's agents only: a prior run's agents are not in total_cost_usd, so they leave the
  // divisor AND the fleet line (one meaning — "this run's agents"). Entries without a run stamp
  // (pre-4.4 caches, throttled seeds) count as current.
  const live = cache.agents.filter((a) => a && Number(a.legs) > 0 && (a.run ?? runIdx) === runIdx);
  if (live.length === 0) return null;
  let sumUnits = 0, sumEffUnits = 0, sumLegs = 0, sumOut = 0, sumMaxCtx = 0, maxCtx = 0, maxUnits = 0;
  for (const a of live) {
    // Price-weighted effective units (pricedUnits × priceWeight — the same pair render-spikes
    // uses): an agent's banked units are converted to its own model's read rate, then scaled by its
    // model's input price relative to the MAIN model, so the main-vs-agents $ split of
    // total_cost_usd stays honest when models mix. The total itself is never recomputed — only its
    // attribution.
    const w = priceWeight(a.model, mainModelKey);
    sumUnits += Number(a.units); sumEffUnits += pricedUnits(a.units, a.ownUnits, a.model) * w;
    sumLegs += Number(a.legs); sumOut += Number(a.out);
    sumMaxCtx += Number(a.maxCtx);
    if (Number(a.maxCtx) > maxCtx) maxCtx = Number(a.maxCtx);
    if (Number(a.units) > maxUnits) maxUnits = Number(a.units);
  }
  // No median of the per-agent peak contexts: the fleet cluster no longer displays one, and the
  // sidecar never carried it (`agentCtxMax` is the surviving snapshot key). The median over agent
  // peak contexts is guarded directly by tests/agent-ctx-median.test.mjs.
  return { nAgents: live.length, sumUnits, sumEffUnits, sumLegs, sumOut, sumMaxCtx, maxCtx, maxUnits, cachePath };
}
function require_sep() { return process.platform === 'win32' ? '\\' : '/'; }

// === Row 1 left: model + effort ============================================
const model = (d?.model?.display_name) ? d.model.display_name : 'unknown';
// The MAIN model for pricing: the payload's `model.id`, falling back to `model.display_name` — the
// RAW payload strings, never the 'unknown' render fallback. Both absent → '' → no price entry →
// weight 1.0 and the default read rate, the un-weighted baseline.
const mainModelKey = (d?.model?.id) ? String(d.model.id) : String(d?.model?.display_name ?? '');
// Family of the main model — the (hidden) dollar-gate calibration chip only; no figure reads it.
const mainTier = ModelTier(mainModelKey);
const version = d?.version;
const effort = (d?.effort?.level) ? d.effort.level : '?';
const style = (d?.output_style?.name) ? d.output_style.name : 'default';
const fast = d?.fast_mode;
const fastMode = fast === true;
const thinking = d?.thinking?.enabled;

// The name is neutral (no SGR, no bold) and is one of the two unbounded strings in the left column,
// so it truncates at its 30-cell budget — less when the field would otherwise push `v<version>` out.
// `v<version>` (Claude Code's) is right-aligned one cell short of the divider and never cut: the name
// gives way first. The serving-tier chip lives in the flags cluster.
const MODEL_NAME_W = 30;
const MODEL_ROW_W = LEFT_VALUE_W - 1;
const effortPart = DarkGray('effort ') + ColorEffort(effort);
const ccVersionBadge = version ? DarkGray('v' + version) : '';
const modelNameW = Math.min(MODEL_NAME_W,
  MODEL_ROW_W - 2 - visLen(effortPart) - (ccVersionBadge ? 2 + visLen(ccVersionBadge) : 0));
const modelHead = truncTo(model, Math.max(4, modelNameW)) + '  ' + effortPart;
const modelValue = ccVersionBadge
  ? modelHead + ' '.repeat(Math.max(2, MODEL_ROW_W - visLen(modelHead) - visLen(ccVersionBadge))) + ccVersionBadge
  : modelHead;

// === Row 2 left: context window ============================================
// `fillPct` / `fillState` still feed the sidecar; the `%` fill chip that displayed them is gone, as
// is the `/handover-check` advert.
const ctxPct = d?.context_window?.used_percentage;
const ctxUsed = d?.context_window?.total_input_tokens;
const ctxSize = d?.context_window?.context_window_size;
let ctxValue = '';
if (!isNil(ctxUsed) && !isNil(ctxSize)) {
  let wall;
  if (AC_OFF) {
    // Auto-compact is off — no countdown, no red NOW: compaction will not fire.
    wall = DarkGray('off');
  } else {
    const cw = CompactWindow(ctxSize);
    const compactAt = CompactPoint(cw.win);
    const remaining = compactAt - ctxUsed;
    // `~` = the window is an ESTIMATE (on `auto`, using the model-tuned default) — shown ONLY when it's also
    // near the bar (remaining < 200k), so a calm line never carries it and an authoritative
    // override (a real number read from settings) never marks. One glyph, event-gated.
    const est = (cw.estimate && remaining < 200000) ? '~' : '';
    // The distance is a quiet fact and is never band-coloured. NOW is the exception: past the
    // compaction point the field stops being a distance and becomes a hard event, marker included.
    wall = remaining > 0 ? DarkGray(est + FmtNum(remaining)) : RedBold(est + 'NOW');
  }
  ctxValue = ColorByTokenCount(ctxUsed, FmtNum(ctxUsed)) + DarkGray('/' + FmtNum(ctxSize))
    + '  ' + DarkGray('wall ') + wall;
}

// === Row 1 right: cost =====================================================
let costTotalPart = null, costLastPart = null, costNextPart = null, costMedPart = null;
const tpath = d?.transcript_path;
const sessionId = d?.session_id;
// session_name = the /rename · --name custom name, else the AI-generated title; absent when neither.
// Sanitized through the SHARED sanitizer (sanitize-name.mjs — the fact sheet runs the same function
// on read, so the invariant holds whoever wrote the file): single-line, control- and backtick-free,
// capped, and null rather than '' when it reduces to nothing. Never rendered here (the tab title +
// CC's header already carry it) — persisted for handover-facts only.
const sessionName = sanitizeSessionName(d?.session_name);
// `let`: table mode prices a payload that carries no total (see the list pricing below).
let costUsd = d?.cost?.total_cost_usd;
const ctxTok = d?.context_window?.total_input_tokens;
const cwd = (d?.workspace?.current_dir) ? d.workspace.current_dir : d?.cwd;

if (!isNil(costUsd)) costTotalPart = ColorCost(costUsd, '$' + fmtN(costUsd, 2));
let rollup = null;
if (sessionId && tpath && (!isNil(costUsd) || TABLE)) rollup = UpdateSessionRollups(sessionId, tpath, costUsd ?? 0, cwd, d?.model?.display_name ?? '', sessionName);

// Open dialogues this session takes part in (open-dialogues.mjs). The rollup lists the dialogues the
// session has joined; whether each is still open comes ONLY from the local state file the background
// probe writes. This render never opens, stats or reads a dialogue file: they often sit on network
// shares, and a share that stops answering must never slow a render. A session with no dialogue
// reads nothing and creates nothing here.
const DLG_LIMITS = resolveLimits();
const dlgList = (rollup && Array.isArray(rollup.dialogues)) ? rollup.dialogues : [];
const dlgStatsDir = join(claudeStateDir(cwd), 'statusline-stats');
const dlgStatePath = sessionId ? join(dlgStatsDir, sessionId + '.dialogues.json') : null;
const dlgStatus = (dlgList.length > 0 && dlgStatePath)
  ? dialogueStatus(dlgList, readJson(dlgStatePath), NOW, DLG_LIMITS.intervalSec) : null;
const openDialogues = (dlgStatus && dlgStatus.open >= 1)
  ? { open: dlgStatus.open, unreadable: dlgStatus.unreadable, missing: dlgStatus.missing } : null;

// The run's spend: CC's total minus the run's starting amount (the total CC restored on resume; 0
// for a run that started at $0), floored at 0. Every derived dollar below is priced from it; the
// `$` total stays costUsd, CC's own figure.
const runStartCost = rollup ? Number(rollup.runStartCost) || 0 : 0;
let runSpend = (runStartCost > 0 && !isNil(costUsd)) ? Math.max(0, Number(costUsd) - runStartCost) : costUsd;
let agentAgg = null;
const runIdx = rollup ? Number(rollup.runIdx) || 0 : 0;
const runStartLeg = rollup ? Number(rollup.runStartLeg) || 0 : 0;
if (sessionId && tpath) { try { agentAgg = UpdateAgentRollups(sessionId, tpath, cwd, mainModelKey, runIdx); } catch {} }
// Transcript-vs-display tier PROVENANCE — "the label names a tier that has never served in this
// run". Pure provenance: it drives one flags-cluster chip, a conditional sidecar key and a
// fact-sheet caveat, and gates NO number (the display tier cancels out of per-leg dollars — see
// servingTierReport). Reads arrays already in hand — no extra file read, no re-scan on the hot path.
// It renders as a caveat chip on the flags row (chrome-coloured: provenance, not alarm).
const tierMismatch = rollup ? servingTierReport(rollup.perLegModels, runStartLeg, d?.model?.display_name ?? '') : null;
// Transcript-tier model switch — derived per render from the banked per-leg models
// (modelSwitchReport, the sibling fact: tierMismatch is about the LABEL, this is about the priced
// legs). Never persisted; a label change alone neither adds nor removes it.
const modelSwitch = rollup ? modelSwitchReport(rollup.perLegModels) : null;
// Per-leg EFFECTIVE units = the banked units converted to the leg's own model's read rate
// (pricedUnits — the stats file stays on the 0.10 storage basis), × the leg's price weight relative
// to the main model (a Sonnet 5.5 opening leg on a Fable 5.2 session weighs 2/8). `base` = this
// run's spend (runSpend: total_cost_usd minus the amount CC restored at the resume, see the resume
// detection) over this run's effective units (main legs from runStartLeg on + this run's
// price-weighted agents), so every $ derived from units below is model-true and run-anchored, and
// mainSessionUsd + agentsUsd ≡ runSpend by construction (both are shares of the same divisor;
// with no carried amount that is total_cost_usd). Legs before runStartLeg (a resumed session's
// earlier runs) are still priced — at this run's rate.
const perLegEff = rollup ? rollup.perLegUnits.map((u, i) => {
  const m = rollup.perLegModels?.[i];
  return pricedUnits(u, rollup.perLegOwnUnits?.[i], m) * priceWeight(m, mainModelKey);
}) : [];
let runMainEff = 0; for (let i = runStartLeg; i < perLegEff.length; i++) runMainEff += perLegEff[i];
const agentUnits = agentAgg ? Number(agentAgg.sumEffUnits) : 0;
const totalUnits = runMainEff + agentUnits;
// LIST PRICING, table mode only, and only when the payload carries no total (no caller sends one
// today): the session is priced at the main model's list input price per unit — this run's effective
// units (main legs + this run's sub-agents, already price-weighted to the main model) × that price.
// Table mode builds its rollup and agents scan fresh, so it detects no resume: its "run" is the whole
// transcript, earlier runs' legs and sub-agents included (the terminal line counts the current run only).
// `base` below then IS the list price per unit, so every derived dollar follows from the code that
// already computes it. A main model with no price row leaves costUsd absent: no dollar anywhere.
// List prices exclude the fast premium, so the fast-mode caveat chip states the truth here too.
if (TABLE && isNil(costUsd)) {
  const listInput = inputPrice(mainModelKey);
  if (listInput != null && totalUnits > 0) { costUsd = totalUnits * listInput / 1e6; runSpend = costUsd; }
}
let agentsUsd = null, mainSessionUsd = null, baseTrue = null;
if (totalUnits > 0 && runSpend > 0) {
  baseTrue = Number(runSpend) / totalUnits;
  mainSessionUsd = baseTrue * runMainEff;
  agentsUsd = baseTrue * agentUnits;
}
// Sanity tripwire for the resume the detection cannot reach (no local history): a base far below
// the main model's list input price means the units span more than the cost does. Flag, never
// recompute. An unmapped main model has no list price, so the tripwire stays off.
const mainInputPrice = inputPrice(mainModelKey);
const listUnitUsd = mainInputPrice != null ? mainInputPrice / 1e6 : null; // list $/unit at the main model
const legPricingSuspect = (listUnitUsd != null && baseTrue != null && baseTrue < 0.5 * listUnitUsd);
let perLegCostArr = [];
if (rollup && totalUnits > 0 && runSpend > 0) {
  perLegCostArr = perLegEff.map((u) => baseTrue * u);
}
let forecast = null;
if (rollup && runSpend > 0 && Number(rollup.nLegs) > 0
  && totalUnits > 0 && !isNil(ctxTok) && ctxTok > 0) {
  const base = baseTrue;
  // The next leg re-reads the whole context at the MAIN model's read rate.
  const floorUnits = readMult(mainModelKey) * Number(ctxTok);
  const ownArr = rollup.perLegOwnUnits.slice();
  const ownTail = ownArr.length > 5 ? ownArr.slice(ownArr.length - 5) : ownArr;
  // Raw — the next leg runs at the CURRENT model (weight 1 against itself).
  const nextUnits = floorUnits + Median(ownTail);
  forecast = base * nextUnits;
  costNextPart = DarkGray('next ') + ColorLegCell(forecast, '$' + fmtN(forecast, 2));
}
if (rollup && !isNil(rollup.lastLegCost) && Number(rollup.lastLegCost) > 0) {
  const ltc = Number(rollup.lastLegCost);
  costLastPart = DarkGray('last ') + ColorLegCell(ltc, '$' + fmtN(ltc, 2));
}
// The recent RATE — the MEDIAN of the last min(8, N) per-leg dollars, the same figures `last leg`
// and the sparkline already show (perLegCostArr, so `base` is untouched and no per-leg dollar is
// recomputed by another route). Median, NOT mean: this chip is a per-leg dollar figure, on the
// per-leg gradient, between two other typical-leg figures — one compaction leg pulling a mean into
// the red band while every ordinary leg sat in yellow is a confidently wrong colour, which is the
// exact failure this build set out to delete. Spikes are the spikes panel's job; the cold-tax line
// counts them too. Same exported `median` as the `next` forecast's own-work term (leg-driver.mjs —
// even count → mean of the middle two), so the chip and the forecast are one statistic from one
// implementation. The label carries the REAL count (`last 3` … `last 8`), so the chip never claims a
// window it does not have; suppressed below 2 legs (at 1 it would just duplicate `last leg`). Same
// ColorLegCell gradient as `last leg` and `next`, so the three dollar figures on the line are one
// measure read against each other.
// It is labelled `med<N>`, not `last <N>`: with the realized last-leg figure two fields away and
// labelled `last`, a median labelled `last 8` would read as another member of the same series when
// the two are different statistics — one realized leg versus the median of N.
const recentN = Math.min(8, perLegCostArr.length);
let recentUsd = null;
if (recentN >= 2) {
  recentUsd = median(perLegCostArr.slice(-recentN));
  costMedPart = DarkGray('med' + recentN + ' ') + ColorLegCell(recentUsd, '$' + fmtN(recentUsd, 2));
}
// The two $-reading caveats this cluster used to carry — the Fable/Opus gate calibration and the
// fast-premium understatement — are chips on the flags row now; the money row carries figures only.

// === Row 6 left: cold cache ================================================
// Retrospective: only the tax FIGURE survives, and it renders on the COST row as `cold $x.xx`. The
// tax percentage, the `legs C/T (P%)` count and share, and the recent-cold segment that dated the
// last paid re-cache are gone; every counter that fed them is still computed and still reaches the
// sidecar.
let coldStakes = null, coldRemain = null, coldBand = null;
let costColdPart = null, coldTaxUsd = null;
let coldValue = '';
// Model-true cold-tax units — ONE pricing path for the chip and the sidecar. When the per-cold-leg
// records are complete, each leg's avoidable units are priced at the model that paid them: the
// read-equivalent at that model's read rate (pricedColdAvoidable, when the record carries `cw`),
// then priceWeight vs the CURRENT main model — the same per-leg weighting every other dollar on the
// line uses, re-read per render, never frozen to scan time. Incomplete records (a session banked by an
// older build, or a lagging home's projection dropped the key) fall back to the raw accumulators —
// the prior behaviour: priced at the current label's rate.
//
// THE DOLLAR GATE. Every cold-SHAPED leg is banked; the tax COUNTS only a leg whose own avoidable
// premium (tier-true units × baseTrue) clears COLD_PREMIUM_MIN_USD — the same gate the prospective
// stake below uses, so a leg is counted after exactly when a leg its size would have been warned about
// before. It is applied to the per-leg records; with no cost basis yet there is nothing to price the
// gate with, so every record counts (and no dollar figure renders). The raw-accumulator fallback has no
// per-leg figures and stays ungated.
let coldUnitsEff = rollup ? Number(rollup.coldWastedUnits) : 0;
let lastColdUnitsEff = rollup ? Number(rollup.lastColdWastedUnits) : 0;
let nColdCounted = rollup ? Number(rollup.nColdLegs) : 0;
if (rollup && Array.isArray(rollup.coldLegs) && rollup.coldLegs.length > 0
  && rollup.coldLegs.length === Number(rollup.nColdLegs)) {
  const effs = rollup.coldLegs.map((c) => pricedColdAvoidable(c) * priceWeight(c.model, mainModelKey));
  const counted = isNil(baseTrue) ? effs : effs.filter((u) => baseTrue * u >= COLD_PREMIUM_MIN_USD);
  coldUnitsEff = counted.reduce((a, u) => a + u, 0);
  lastColdUnitsEff = counted.length > 0 ? counted[counted.length - 1] : 0;
  nColdCounted = counted.length;
}
if (rollup && nColdCounted >= 1 && totalUnits > 0 && runSpend > 0) {
  const coldTax = baseTrue * coldUnitsEff;
  coldTaxUsd = coldTax;
  costColdPart = DarkGray('cold ') + ColorCost(coldTax, '$' + fmtN(coldTax, 2));
}
// Prospective: what a cold resume would cost from here — the only thing this row displays. Gates are
// unchanged: the COLD_PREMIUM_MIN_USD stake floor (leg-driver.mjs), and the calm-band suppression (`wCol === '2'`), which leaves the
// row EMPTY through the runway where every leg resets the clock and there is nothing to act on. The
// snowflake marker is gone from the fixed rows — the label names the cluster and the countdown
// carries the calm-to-cooling ramp — and survives as the spotlight cold-leg glyph.
if (rollup && !isNil(ctxTok) && ctxTok > 0 && totalUnits > 0 && runSpend > 0) {
  const coldBase = baseTrue;
  const ttlSec = ('lastLegTtlSec' in rollup && Number(rollup.lastLegTtlSec) > 0) ? Number(rollup.lastLegTtlSec) : 300;
  // Rebuild premium over a warm re-read, both at the MAIN model's rates.
  const mainReadMult = readMult(mainModelKey);
  coldStakes = coldBase * Number(ctxTok) * (CacheWriteMult(ttlSec) - mainReadMult);
  if (coldStakes >= COLD_PREMIUM_MIN_USD) {
    const stakesStr = '+$' + fmtN(coldStakes, 2);
    if (!isNil(rollup.lastLegTs)) {
      coldRemain = ttlSec - (NOW - Number(rollup.lastLegTs));
      if (coldRemain > 0) {
        // wCol is now purely the calm-band GATE; the ramp the row renders is tCol. tCol's own calm
        // rung is the chrome tone rather than SGR-2 — it is unreachable (the two calm conditions are
        // the same threshold) and this file emits no second gray.
        let wCol, tCol, amtBright;
        if (ttlSec >= 3600) {
          wCol = coldRemain > 2400 ? '2' : '38;5;33';
          tCol = coldRemain > 2400 ? '38;5;240' : coldRemain > 1200 ? '38;5;33'
            : coldRemain > 600 ? '97' : coldRemain > 300 ? '38;5;220'
              : coldRemain > 120 ? '38;5;208' : '1;31';
          amtBright = (coldRemain <= 600);
        } else {
          wCol = coldRemain > 240 ? '2' : '38;5;33';
          tCol = coldRemain > 240 ? '38;5;240' : coldRemain > 180 ? '97'
            : coldRemain > 120 ? '38;5;220' : coldRemain > 60 ? '38;5;208' : '1;31';
          amtBright = (coldRemain <= 180);
        }
        coldBand = ttlSec >= 3600
          ? (coldRemain > 2400 ? 'calm' : coldRemain > 600 ? 'heads-up' : coldRemain > 300 ? 'act-soon' : 'urgent')
          : (coldRemain > 240 ? 'calm' : coldRemain > 120 ? 'heads-up' : coldRemain > 60 ? 'act-soon' : 'urgent');
        const amt = amtBright ? ColorLegCell(coldStakes, stakesStr) : DarkGray(stakesStr);
        if (wCol !== '2') {
          // Keep-warm alternative (display-only): a `max_tokens: 0` API ping refreshes the still-warm
          // cache at cache-READ price — base × ctx × the main model's read multiplier,
          // TTL-independent — vs the full rebuild stake shown next to it. Only meaningful while
          // cooling (nothing left to refresh once expired).
          const keepWarmUsd = coldBase * Number(ctxTok) * mainReadMult;
          coldValue = DarkGray('in ') + `${ESC}[${tCol}m${FmtDuration(psRound(coldRemain))}${ESC}[0m`
            + ' ' + amt + DarkGray(' · keep-warm $' + fmtN(keepWarmUsd, 2));
        }
      } else {
        const ttlLabel = ttlSec >= 3600 ? '>1h' : '>5m';
        coldBand = 'expired';
        coldValue = ColdBlue('?') + ' ' + RedBold(ttlLabel) + ' ' + ColorLegCell(coldStakes, stakesStr);
      }
    } else {
      coldBand = 'expired';
      coldValue = DarkGray('risk ') + ColorLegCell(coldStakes, stakesStr);
    }
  }
}

// === Full-turn TPS (sidecar-only fact) =====================================
const tailBytes = 2097152;
let tps = null;
if (tpath && existsSync(tpath)) {
  try {
    const fileBuf = readFileSync(tpath);
    const len = fileBuf.length;
    const tailSize = Math.min(tailBytes, len);
    const tail = fileBuf.subarray(len - tailSize).toString('utf8');
    const lines = tail.split('\n');
    const startIdx = len > tailSize ? 1 : 0;
    let latestUserMs = null, latestUserIdx = -1;
    for (let i = lines.length - 1; i >= startIdx; i--) {
      const line = lines[i].trim();
      if (!line) continue;
      if (!/"type"\s*:\s*"user"/.test(line)) continue;
      if (!/"timestamp"/.test(line)) continue;
      if (/"tool_result"/.test(line)) continue;
      if (/"isMeta"\s*:\s*true/.test(line)) continue;
      // Since ~CC 2.1.209 every user line carries "origin":{"kind":...}: typed prompts are
      // "human"; system-injected entries (task-notification etc.) are anything else — skip those only.
      if (/"origin"\s*:\s*\{/.test(line) && !/"origin"\s*:\s*\{[^}]*"kind"\s*:\s*"human"/.test(line)) continue;
      const lastTsIdx = line.lastIndexOf('"timestamp"');
      if (lastTsIdx < 0) continue;
      const tsSection = line.substring(lastTsIdx, lastTsIdx + Math.min(120, line.length - lastTsIdx));
      const m = tsSection.match(/"timestamp"\s*:\s*"([^"]+)"/);
      if (m) {
        const ms = parseUtcMs(m[1]);
        if (ms != null) { latestUserMs = ms; latestUserIdx = i; break; }
      }
    }
    if (latestUserMs != null) {
      let outputSum = 0;
      // The Bun-era writer (≥ ~2.1.215) emits one assistant line PER CONTENT BLOCK, each repeating
      // the same message.id + full usage — dedup on message.id so a K-block reply counts once.
      // Id-less usage lines keep counting individually (cannot be deduped). HAZARD: first-wins is
      // exact for MAIN transcripts only (identical usage per dup line); agent transcripts carry
      // PROGRESSIVE output_tokens — see the max-wins branch in UpdateAgentRollups.
      const seenTpsIds = new Set();
      for (let i = latestUserIdx + 1; i < lines.length; i++) {
        const line = lines[i].trim();
        if (!line) continue;
        try {
          const parsed = JSON.parse(line);
          if (parsed.type === 'assistant' && parsed.message && parsed.message.usage && parsed.message.usage.output_tokens) {
            const msgId = parsed.message.id;
            if (msgId) {
              if (seenTpsIds.has(msgId)) continue;
              seenTpsIds.add(msgId);
            }
            outputSum += Number(parsed.message.usage.output_tokens);
          }
        } catch {}
      }
      let latestMs = statSync(tpath).mtimeMs;
      if (latestMs < latestUserMs) latestMs = latestUserMs;
      if (outputSum > 0) {
        let duration = (latestMs - latestUserMs) / 1000;
        if (duration < 0.001) duration = 0.001;
        tps = outputSum / duration;
      }
    }
  } catch {}
}


// === Row 2 right: per-leg cost trend =======================================
// Bucketing is today's algorithm verbatim: N <= 8 is one leg per cell with LEFT padding, so
// position 8 stays the newest-leg anchor; above 8 the rightmost N mod 8 buckets take ceil(N/8) legs
// and the rest floor(N/8). Zero legs is not a special case — it is the N <= 8 path with an empty
// array, so the widget shows its shape instead of an unexplained gap.
const TREND_SLOT_W = 6;
let trendValue = '';
let trendBuckets = [];   // the strip's cells, oldest to newest, null = placeholder (the table reads it)
{
  const maxBuckets = 8;
  const costs = perLegCostArr.slice();
  const n = costs.length;
  let bucketAvgs = [];
  if (n <= maxBuckets) {
    for (const c of costs) bucketAvgs.push(c);
  } else {
    const rem = n % maxBuckets;
    const bigSize = Math.ceil(n / maxBuckets);
    const smallSize = Math.floor(n / maxBuckets);
    let idx = 0;
    for (let b = 0; b < maxBuckets; b++) {
      const size = (b >= (maxBuckets - rem)) ? bigSize : smallSize;
      let sum = 0;
      for (let i = 0; i < size; i++) { sum += costs[idx]; idx++; }
      bucketAvgs.push(sum / size);
    }
  }
  const missing = maxBuckets - bucketAvgs.length;
  if (missing > 0) { const pad = new Array(missing).fill(null); bucketAvgs = pad.concat(bucketAvgs); }
  trendBuckets = bucketAvgs;
  // The value is left-aligned so the $ signs line up across the strip, and the tint covers the
  // WHOLE slot — pad included — so adjacent chips form one continuous band. A value needing 6 or
  // more cells (a leg >= $10) keeps its one tinted pad space and pushes the row's tail right by one.
  // An absent cell is untinted placeholder dots in the same 6 cells.
  const cells = bucketAvgs.map((c) => {
    if (isNil(c)) return DarkGray('··') + ' '.repeat(TREND_SLOT_W - 2);
    const v = '$' + fmtN(c, 2);
    return BgTint(LegRGB(c), v + ' '.repeat(Math.max(1, TREND_SLOT_W - visLen(v))));
  });
  trendValue = cells.join('') + ' ' + DarkGray(String(n));
}

// === Row 5 left: sub-agent fleet ===========================================
// The median-and-max parenthetical is gone (agentCtxMax survives in the sidecar; per-agent detail
// lives in /handover-check's agent panel).
let agentsValue = '';
if (agentAgg && Number(agentAgg.nAgents) > 0) {
  const aParts = [];
  aParts.push(String(Number(agentAgg.nAgents)) + DarkGray(' ag'));
  aParts.push(DarkGray('Σ ') + FmtNum(Number(agentAgg.sumMaxCtx)));
  if (!isNil(agentsUsd)) {
    let costChip = ColorCost(agentsUsd, '$' + fmtN(agentsUsd, 2));
    if (runSpend > 0) costChip += ' ' + DarkGray(psRound(100.0 * Number(agentsUsd) / Number(runSpend)).toString() + '%');
    aParts.push(costChip);
  }
  const avgLegs = Number(agentAgg.nAgents) > 0 ? Number(agentAgg.sumLegs) / Number(agentAgg.nAgents) : 0;
  aParts.push(fmtN(avgLegs, 1) + DarkGray(' l/ag'));
  agentsValue = aParts.join(DarkGray(' · '));
  // No tier-mix chip. The main-vs-agents $ split is price-weighted above and stays honest when
  // tiers mix, so the chip named a condition without naming a consequence — and with fable
  // sub-agents the condition is every working session, which made it a permanent fixture rather
  // than a warning. Retired 2026-09-06 by Florian's ruling; the tier WEIGHTING is untouched.
}

// === Rows 3 and 4: quota gauge + runway ====================================
// THE LADDER ITSELF LIVES IN home/quota-ladder.mjs — QuotaCells (gauge, rung, verdict, runway) and
// QuotaWindow (the eleven-key reading the quota file carries), both pure and both taking their
// moments as arguments. It was extracted so the quota probe, which has no session and no render,
// can produce the same reading from its own request's rate-limit headers. What stays here is the
// rendering of those cells and the resolution of the two moments this render observes.
//
// An absent window says WHY it is absent, in chrome, rather than leaving a half-empty row that reads
// as a rendering bug. `absence` is QuotaAbsence's answer (home/quota-file.mjs): 'none' — the home's
// quota file holds a 7-day reading and no 5-hour reading, so this plan has no 5-hour window; 'reset'
// — the window reset and no newer reading has reached this session, so the next message measures it;
// null — nothing is known, the plain `n/a`. Row 4 stays blank in all three: an absent window has no
// runway.
const QUOTA_ABSENT_TEXT = { none: 'none on this plan', reset: 'reset · next message measures it' };
function QuotaGaugeValue(c, absence) {
  if (!c) return DarkGray(QUOTA_ABSENT_TEXT[absence] ?? 'n/a');
  let s = (c.col ? `${ESC}[${c.col}m${c.mid}${ESC}[0m` : c.mid) + DarkGray(' time');
  if (c.verdict) s += '  ' + (c.col ? `${ESC}[${c.col}m${c.verdict}${ESC}[0m` : DarkGray(c.verdict));
  return s;
}
// The detail renders as ONE string in the row's WARNING rung colour (detailCol), its connectives
// included: it is a sentence, not chrome, and splitting it into coloured and grey fragments would
// fight the alarm. At rung 0 and below the floor detailCol is null and the sentence is chrome.
// When the assembled half would overflow its value field, `resets` is the field that drops — the
// least load-bearing figure on the row (the gauge's elapsed bar already says where in the window you
// are), and the last one, so dropping it leaves no hole. If the detail STILL overflows on its own, a
// yellow/orange detail drops its projected end and draws the bare runway (`c.runway`) — so the row
// never clips, and its worst case is the wording those rungs carried before they gained the projection.
function QuotaDetailValue(c, valueW) {
  if (!c) return '';
  const paint = (s) => (c.detailCol ? `${ESC}[${c.detailCol}m${s}${ESC}[0m` : DarkGray(s));
  let detail = c.detail ? paint(c.detail) : null;
  if (detail && c.runway && visLen(detail) > valueW) detail = paint(c.runway);
  const parts = [];
  if (detail) parts.push(detail);
  if (c.resets) parts.push(DarkGray(c.resets));
  if (parts.length === 0) return '';
  const full = parts.join(DarkGray(' · '));
  if (visLen(full) > valueW && detail && c.resets) return detail;
  return full;
}
const q5 = QuotaCells(d?.rate_limits?.five_hour, 18000, NOW);
const q7 = QuotaCells(d?.rate_limits?.seven_day, 604800, NOW);
// THIS RENDER'S OBSERVATION MOMENT IS THE SESSION'S OWN LAST BANKED LEG. Claude Code hands each
// process the `rate_limits` its OWN last API call returned, and a banked leg IS that API call — so
// the leg's timestamp (epoch SECONDS, same unit as `resets_at` and NOW; see parseUtcEpoch) is when
// this payload was observed. A session with no leg — no transcript, or a transcript with nothing
// banked yet — falls back to the render clock, which is the closest thing to an observation moment
// a render with no evidence of one has. A render-clock stamp is never drop evidence: the quota
// file's drop rule (quota-file.mjs, FiveHourGone) acts only on a write whose stamp is a banked leg.
//
// TWO LIMITS OF THE LEG AS A PROXY, BOTH IN THE SAFE DIRECTION. A payload refreshed by an API call
// that banks no leg is dated by the previous leg; a turn still streaming is not yet banked. In both
// cases the row claims the picture is OLDER than it is, never newer.
//
// QuotaWindow clamps whatever arrives here at NOW and at the window's end — see quota-ladder.mjs
// for why both halves of that clamp are load-bearing.
const legTs = (rollup && !isNil(rollup.lastLegTs)) ? Number(rollup.lastLegTs) : null;
const quotaFromLeg = legTs !== null && Number.isFinite(legTs) && legTs > 0;
const quotaObservedAt = quotaFromLeg ? legTs : NOW;
// This render's write is evidence for the drop rule only when its stamp is a banked leg (a real API
// observation) AND that API call's payload carried no 5-hour window at all. The flag reads the
// payload's shape, never the window's age.
const fiveHourAbsent = quotaFromLeg && (d?.rate_limits?.five_hour === undefined || d?.rate_limits?.five_hour === null);
// The windows this render observed, for the quota file (home/quota-file.mjs). A window appears only
// when QuotaCells returned one AND the payload carried a `resets_at` — so a payload with no reading
// yields {} and the writer leaves the file exactly as it found it.
//
// THESE DO NOT GO IN THE SIDECAR. The sidecar is one session's snapshot, while a quota reading
// belongs to the whole subscription: a per-session copy would leave the tray choosing between
// sessions rather than taking the freshest reading. The quota file is merged instead (see
// quota-file.mjs), and it is the only
// place this reading is persisted — a second copy in a file nothing reads it from would be a key
// with no consumer.
const quotaWindows = (() => {
  const fiveHour = QuotaWindow(q5, d?.rate_limits?.five_hour, quotaObservedAt, NOW);
  const sevenDay = QuotaWindow(q7, d?.rate_limits?.seven_day, quotaObservedAt, NOW);
  return { ...(fiveHour ? { fiveHour } : {}), ...(sevenDay ? { sevenDay } : {}) };
})();

// === Rows 7+: big-leg spotlight ============================================
// Selection is today's code, untouched. A cell shows the glyph, the leg index, the dollars and what
// the leg DID — the multiple-of-median and the age in legs are gone, as is the word `Leg` before the
// index (the glyph plus a number in the label field is unambiguous, and the label field is where it
// aligns with the fixed rows above).
const BIG_LEG_FLOOR_USD = 3.00;
const BIG_LEG_MULT = 3.0;
const BIG_LEG_MIN_USD = 0.50;
const BIG_LEG_WINDOW = 8;
// Colour is spent only on what happened: the leading verb of the driver, and — on a leg that went
// cold — the words saying the cache had expired. The verb list is exported by leg-driver.mjs, the
// file that owns the driver strings, so the two cannot drift.
function ColorDriver(drv) {
  const verb = DRIVER_VERBS.find((v) => drv.startsWith(v));
  const rest = verb ? drv.slice(verb.length) : drv;
  const head = verb ? `${ESC}[38;5;180m${verb}${ESC}[0m` : '';
  const COLD = 'cache expired';
  const i = rest.indexOf(COLD);
  if (i < 0) return head + (rest ? DarkGray(rest) : '');
  const before = rest.slice(0, i), after = rest.slice(i + COLD.length);
  return head + (before ? DarkGray(before) : '') + ColdBlue(COLD) + (after ? DarkGray(after) : '');
}
// A LEFT cell's driver truncates to fit: the left column's 53 cells position the divider, so a left
// cell that overran would bend the grid. A RIGHT cell's driver is never truncated — nothing renders
// to its right, so running long costs nothing. The same leg can therefore read in full on the right
// and clipped on the left; that is the decision, not an accident.
function SpotlightValue(cell, valueW, truncate) {
  const usd = ColorLegCell(cell.usd, '$' + fmtN(cell.usd, 2));
  const drv = truncate ? truncTo(cell.drv, valueW - visLen(usd) - 2) : cell.drv;
  return usd + '  ' + ColorDriver(drv);
}
let bigLegCells = [];
if (rollup && ('recentLegs' in rollup) && !isNil(baseTrue) && baseTrue > 0
  && !isNil(rollup.perLegUnits) && rollup.perLegUnits.length >= 1) {
  // Effective (model-priced, price-weighted) units throughout, like the trend strip.
  const medTail = perLegEff.length > 20 ? perLegEff.slice(perLegEff.length - 20) : perLegEff;
  const medUsd = Number(baseTrue) * Median(medTail);
  const nL = Number(rollup.nLegs);
  const blRows = [];
  for (const rec of rollup.recentLegs) {
    const legsAgo = nL - Number(rec.idx);
    if (legsAgo < 0 || legsAgo >= BIG_LEG_WINDOW) continue;
    const usd = Number(baseTrue) * pricedRecentUnits(rec) * priceWeight(rec.model, mainModelKey);
    const isBig = (usd >= BIG_LEG_FLOOR_USD) || (medUsd > 0 && usd >= (BIG_LEG_MULT * medUsd) && usd >= BIG_LEG_MIN_USD);
    if (!isBig) continue;
    const glyph = testColdLeg(rec) ? ColdBlue('❆') : `${ESC}[38;5;179m◆${ESC}[0m`;
    const idx = String(Number(rec.idx));
    // An index of 5 or more digits drops the separating space rather than pushing the value column.
    const label = glyph + (idx.length >= 5 ? '' : ' ') + DarkGray(idx);
    blRows.push({ legsAgo, label, usd, drv: getDriver(rec), idx, cold: testColdLeg(rec) });
  }
  blRows.sort((a, b) => a.legsAgo - b.legsAgo);
  bigLegCells = blRows;
}

// Session START — the timestamp of the transcript's first stamped entry, read from the file head.
// Returns epoch seconds, or null when the head carries no parseable timestamp. A truncated last
// line in the buffer fails its own JSON.parse and is skipped; the first success wins.
function transcriptStartEpoch(fp) {
  try {
    const fd = openSync(fp, 'r');
    const buf = Buffer.alloc(65536);
    const n = readSync(fd, buf, 0, buf.length, 0);
    closeSync(fd);
    for (const line of buf.subarray(0, n).toString('utf8').split('\n')) {
      const t = line.trim();
      if (!t || !t.includes('"timestamp"')) continue;
      try {
        const p = JSON.parse(t);
        if (p && p.timestamp) { const e = parseUtcEpoch(p.timestamp); if (e != null) return e; }
      } catch {}
    }
  } catch {}
  return null;
}

// === Session facts (sidecar-only) ==========================================
// aliveSec / apiSec feed activityPct, which the fact sheet reads for ACTIVITY. None of these renders.
// The session's span is anchored on the TRANSCRIPT's first entry, not on the transcript FILE's
// birthtime: a transcript that was copied — an `/xresume` into the sibling config home, a machine
// migration, a backup restore — carries the birthtime of the copy while the API-time total stays
// cumulative for the whole session, so the ratio of the two read as a share of wall-clock is not a
// share of anything. Birthtime stays the fallback for a head that carries no timestamp.
let aliveSec = null;
if (tpath && existsSync(tpath)) {
  const startTs = transcriptStartEpoch(tpath);
  if (startTs != null && startTs <= NOW) aliveSec = psRound(NOW - startTs);
  else { try { aliveSec = psRound(NOW - statSync(tpath).birthtimeMs / 1000); } catch {} }
}
const apiSec = d?.cost?.total_api_duration_ms ? psRound(Number(d.cost.total_api_duration_ms) / 1000) : null;

// === Sidecar snapshot ======================================================
// Two-phase write. Phase 1 (here) runs BEFORE the git subprocess cluster below, so a slow or
// hung git can never delay the snapshot that /handover-check and the render-* panels consume:
// it carries the full cost/context state plus the PREVIOUS render's gitRepo, and a cancellation
// mid-git still leaves this fresh snapshot behind. Phase 2 (after the git cluster) re-writes the
// SAME snapshot with only gitRepo refreshed off the live git read — live when git resolves a
// repo, the last-known value when it doesn't (the identity never decays on a git failure).
// Both phases go through the same atomic writer and the same skip test.
//
// ONE FILE PER SESSION: <state dir>/statusline-stats/<sessionId>.sidecar.json, beside the rollup
// (<state dir> = <cwd>/.claude, or the config home when the payload has no cwd). No session_id → no
// snapshot. Readers find it through home/sidecar-path.mjs (resolveSidecarPath), keyed by the
// CLAUDE_CODE_SESSION_ID Claude Code sets in its tool processes. Nothing is written at the config
// home's root or at <cwd>/.claude/ itself any more: Claude Code watches both folders one level deep,
// and every write there woke every session watching them (each of N sessions waking all N).
//
// SKIP UNCHANGED. A write happens only when (a) the file is missing or unparseable, (b) the snapshot
// differs on a key other than the four that move with the clock alone (SIDECAR_CLOCK_KEYS), or (c)
// the file's renderedAt is SIDECAR_HEARTBEAT_SEC old or more, not a number, or in the future. An idle
// session therefore writes one heartbeat per 120 s, so its snapshot is at most 130 s old (120 s plus
// one refresh) — under the readers' 180 s STALE threshold. Phase 2 writes only when gitRepo changed.
const SIDECAR_HEARTBEAT_SEC = 120;
const SIDECAR_CLOCK_KEYS = new Set(['renderedAt', 'aliveSec', 'activityPct', 'coldCoolRemainSec']);
const sidecarPath = sessionId ? join(claudeStateDir(cwd), 'statusline-stats', sessionId + '.sidecar.json') : null;
function sidecarNeedsWrite(snap, prev) {
  if (!prev || typeof prev !== 'object' || Array.isArray(prev)) return true;
  const at = prev.renderedAt;
  if (typeof at !== 'number' || !Number.isFinite(at) || at > NOW || NOW - at >= SIDECAR_HEARTBEAT_SEC) return true;
  const nonClock = (o) => JSON.stringify(Object.entries(o).filter(([k]) => !SIDECAR_CLOCK_KEYS.has(k)));
  return nonClock(snap) !== nonClock(prev);
}
let sidecarSnapshot = null;
function writeSidecar(snap) {
  if (!sidecarPath || TABLE) return;
  if (!sidecarNeedsWrite(snap, readJson(sidecarPath))) return;
  const dir = dirname(sidecarPath);
  if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
  atomicWriteFile(sidecarPath, JSON.stringify(snap));
}
try {
  const absState = isNil(ctxUsed) ? null
    : ctxUsed < 32000 ? 'pristine' : ctxUsed < 128000 ? 'green' : ctxUsed < 256000 ? 'yellow' : ctxUsed < 500000 ? 'orange' : 'red';
  const fillStateV = isNil(ctxPct) ? null
    : ctxPct < 50 ? 'green' : ctxPct < 70 ? 'yellow' : ctxPct < 85 ? 'orange' : 'red';
  // Auto-compact off → toCompact is null (there is no compaction point) + the always-present
  // autoCompactOff flag, so handover-facts can phrase headroom honestly instead of "N to compact".
  const toCompactTok = (!AC_OFF && !isNil(ctxUsed) && !isNil(ctxSize)) ? CompactAt(ctxSize) - ctxUsed : null;
  // True exactly when the render marks the wall `~`: the window is the `auto` estimate and the wall
  // is within 200k (or past). The fact sheet qualifies its distance from it.
  const compactEstimate = toCompactTok !== null && toCompactTok < 200000 && CompactWindow(ctxSize).estimate;
  const activityPct = (aliveSec && Number(aliveSec) > 0 && !isNil(apiSec)) ? mathRoundD(100.0 * apiSec / aliveSec, 1) : null;
  let coldStakeUsd = null, coldState = null, coldCoolRemainSec = null;
  if (!isNil(coldStakes) && coldStakes >= COLD_PREMIUM_MIN_USD) {
    coldStakeUsd = mathRoundD(Number(coldStakes), 2);
    if (rollup && !isNil(rollup.lastLegTs)) {
      if (!isNil(coldRemain) && coldRemain > 0) { coldState = 'cooling'; coldCoolRemainSec = psRound(coldRemain); }
      else coldState = 'cold';
    } else coldState = 'idle-cold';
  }
  // gitRepo carry-forward: the session's own snapshot (null without a session_id).
  const prevSnap = (sidecarPath && !TABLE) ? readJson(sidecarPath) : null;
  const prevGitRepo = (prevSnap && !isNil(prevSnap.gitRepo)) ? prevSnap.gitRepo : null;
  const snapshot = {
    schema: 6,
    sessionId: sessionId ?? null,
    renderedAt: NOW,
    transcriptPath: tpath ?? null,
    model,
    // Present ONLY when the payload carries `model.id`: the raw id, which the fact sheet and the
    // spikes panel key the main model's prices on (falling back to `model`). Additive + conditional,
    // so no schema bump (the fastMode / sessionName precedent).
    ...(d?.model?.id ? { modelId: String(d.model.id) } : {}),
    // Present ONLY when the banked legs' price tiers changed between two legs of the transcript —
    // derived from the banked per-leg models each render (modelSwitchReport; a label change alone
    // neither adds nor removes it). Same conditional shape as ever; consumers handle absent keys.
    ...(modelSwitch ? { modelSwitch } : {}),
    // Present ONLY when the display tier is mapped and has NEVER served in this run (see
    // servingTierReport): { display, serving }. Provenance for the fact sheet's COST_TIER_NOTE — it
    // gates no number. Additive + conditional, so no schema bump (the fastMode / sessionName
    // precedent).
    ...(tierMismatch ? { tierMismatch } : {}),
    windowSize: ctxSize ?? null,
    effort,
    ctxTokens: ctxUsed ?? null,
    fillPct: ctxPct ?? null,
    ctxAbsState: absState,
    fillState: fillStateV,
    toCompact: toCompactTok,
    // Present ONLY when toCompact is an estimate the line marks `~` (1M `auto`, within 200k of the
    // wall). Additive + conditional, so no schema bump (the fastMode precedent).
    ...(compactEstimate ? { compactEstimate: true } : {}),
    autoCompactOff: AC_OFF,
    costUsd: costUsd ?? null,
    nextLegUsd: forecast,
    lastLegUsd: rollup ? (rollup.lastLegCost ?? null) : null,
    nLegs: rollup ? Number(rollup.nLegs) : null,
    // First leg of the CURRENT run (0 = the session's first run); legs before it predate this
    // run and are priced at this run's rate. Present whenever a rollup exists.
    runStartLeg: rollup ? Number(rollup.runStartLeg) : null,
    // Present ONLY when the current run started above $0 (a resume that restored an earlier total):
    // the amount of costUsd carried from earlier runs. Every derived $ here is priced from
    // costUsd − runStartCostUsd, the run's spend. Additive + conditional, so no schema bump (the
    // fastMode / legPricingSuspect precedent).
    ...(runStartCost > 0 ? { runStartCostUsd: runStartCost } : {}),
    // Present ONLY when the base sits far below the main model's list price (a resume the
    // detection could not see — no local history); the $ are flagged, never recomputed.
    ...(legPricingSuspect ? { legPricingSuspect: true } : {}),
    // Present ONLY when fast mode is on: every $ in this sidecar excludes the fast premium.
    ...(fastMode ? { fastMode: true } : {}),
    // Present ONLY when the session takes part in at least one open dialogue: `open` is the chip's
    // total (unreadable and missing included), the other two are its parts. Additive + conditional,
    // so no schema bump (the fastMode precedent).
    ...(openDialogues ? { openDialogues } : {}),
    // Present ONLY when the payload carries a session_name: the snapshot owner's name, persisted at
    // write time so the fact sheet's FOREIGN guard can name that side in words.
    ...(sessionName ? { sessionName } : {}),
    nColdLegs: rollup ? nColdCounted : null,
    coldWastedUsd: (rollup && totalUnits > 0 && runSpend > 0) ? mathRoundD(baseTrue * coldUnitsEff, 2) : null,
    lastColdTaxUsd: (rollup && totalUnits > 0 && runSpend > 0 && ('lastColdWastedUnits' in rollup)) ? mathRoundD(baseTrue * lastColdUnitsEff, 2) : null,
    lastColdLegsAgo: (rollup && ('lastColdLegIdx' in rollup) && Number(rollup.lastColdLegIdx) > 0) ? Number(rollup.nLegs) - Number(rollup.lastColdLegIdx) : null,
    coldStakeUsd,
    coldState,
    coldBand,
    coldCoolRemainSec,
    coldTtlSec: (rollup && ('lastLegTtlSec' in rollup) && Number(rollup.lastLegTtlSec) > 0) ? Number(rollup.lastLegTtlSec) : null,
    legCosts: perLegCostArr.map((x) => mathRoundD(Number(x), 4)),
    aliveSec,
    apiSec,
    activityPct,
    linesAdded: d?.cost?.total_lines_added ?? null,
    linesRemoved: d?.cost?.total_lines_removed ?? null,
    tps: !isNil(tps) ? psRound(tps) : null,
    base: baseTrue,
    nAgents: agentAgg ? Number(agentAgg.nAgents) : null,
    agentsUsd: !isNil(agentsUsd) ? mathRoundD(Number(agentsUsd), 2) : null,
    mainSessionUsd: !isNil(mainSessionUsd) ? mathRoundD(Number(mainSessionUsd), 2) : null,
    agentLegs: agentAgg ? Number(agentAgg.sumLegs) : null,
    agentCtxMax: agentAgg ? Number(agentAgg.maxCtx) : null,
    agentsCachePath: agentAgg ? (agentAgg.cachePath ?? null) : null,
    gitRepo: prevGitRepo,
  };
  sidecarSnapshot = snapshot;
  writeSidecar(snapshot);
} catch {}

// === The quota file (phase 1 too, and independent of the sidecar) ==========
// Written here, before the git subprocess cluster, so a hung git can never delay it — and NOT
// rewritten in phase 2, which refreshes only gitRepo and would otherwise double the merge's race
// window for no gain. It carries its own try/catch inside WriteQuotaFile, so a sidecar failure above
// does not cost the home its quota update and vice versa.
//
// Read back directly after the write, so this render's own observation (and any drop it caused) is
// already in what names an absent window. ReadQuotaFile never throws; a missing or foreign file is
// null and every absent window then reads `n/a`.
//
// `clockStamp`: a render with no banked leg stamped its reading with the render clock, which is no
// observation, so its reading never wins a tie (quota-file.mjs, MergeQuotaWindow rule 4). An idle
// no-turn session's renders are then total ties and the file's bytes do not move.
// Table mode writes no file: /f-stats stores its own reading before it runs the table.
if (!TABLE) WriteQuotaFile(ConfigHome, quotaWindows, { fiveHourAbsent, clockStamp: !quotaFromLeg });
const quotaFile = ReadQuotaFile(ConfigHome);
const q5Absence = q5 ? null : QuotaAbsence('fiveHour', q7 !== null, quotaFile, NOW);
const q7Absence = q7 ? null : QuotaAbsence('sevenDay', q5 !== null, quotaFile, NOW);

// === Cluster 6: git ========================================================
// The sync glyph is hoisted out of the porcelain parse so the repo cluster can render it during
// row assembly at the end of the file — the two-phase sidecar write must not wait on git.
let gitSync = null, gitSyncText = '';
let repo = null;
let gitOwner = '', gitName = '', gitBranch = '';
if (cwd) {
  let porcelain = null;
  try {
    porcelain = execFileSync('git', ['-C', cwd, '--no-optional-locks', 'status', '--porcelain=v2', '--branch'],
      { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).split('\n').filter((x) => x.length);
  } catch { porcelain = null; }
  if (porcelain && porcelain.length) {
    let branch = '?', ahead = 0, behind = 0, dirty = false, hasUpstream = false, detached = false;
    for (const pl of porcelain) {
      let m;
      if ((m = pl.match(/^# branch\.head (.+)$/))) { branch = m[1]; if (branch === '(detached)') detached = true; }
      else if (/^# branch\.upstream /.test(pl)) hasUpstream = true;
      else if ((m = pl.match(/^# branch\.ab \+(\d+) -(\d+)$/))) { ahead = Number(m[1]); behind = Number(m[2]); }
      else if (/^[12?u!]/.test(pl)) dirty = true;
    }
    let sync;
    if (detached) sync = Red('…');
    else if (!hasUpstream) sync = Yellow('!');
    else if (ahead > 0 && behind > 0) sync = RedBold(`⇅↑${ahead}↓${behind}`);
    else if (ahead > 0) sync = Yellow(`↑${ahead}`);
    else if (behind > 0) sync = Yellow(`↓${behind}`);
    else sync = Green('✓');
    if (dirty) sync = Yellow('*') + sync;
    gitSyncText = sync.replace(ANSI_RE, '');
    let remote = '';
    let remoteUrl = null;
    try { remoteUrl = execFileSync('git', ['-C', cwd, '--no-optional-locks', 'remote', 'get-url', 'origin'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim(); } catch {}
    if (remoteUrl) {
      const u = remoteUrl.replace(/\.git$/, '');
      const m = u.match(/[:/]([^:/]+)\/([^:/]+)$/);
      if (m) { remote = `${m[1]}/${m[2]}`; gitOwner = m[1]; gitName = m[2]; }
    }
    repo = remote ? `${remote}@${branch}` : branch;
    gitBranch = branch;
    gitSync = sync;
  }
}

// === Sidecar gitRepo refresh (phase 2 of the sidecar write) ================
// Seeds/updates the identity chain the phase-1 write reuses: fresh slug when git resolved one,
// carry the last-known value when it didn't. No other snapshot field changes between the phases.
try {
  if (sidecarSnapshot) {
    sidecarSnapshot.gitRepo = repo ?? sidecarSnapshot.gitRepo;
    writeSidecar(sidecarSnapshot);
  }
} catch {}

// The session facts — aliveSec, apiSec, activityPct, tps, linesAdded, linesRemoved — are sidecar-only
// by design: nothing above builds a rendering string for them and no assembler row reads them. The
// fact sheet (handover-facts.mjs) is their reader.

// === Row assembly — the dossier grid =======================================
// Up to six fixed rows in a frozen order, then a variable block of spotlight rows, two legs to a
// row. A cluster with nothing to say contributes NOTHING — no label, no glyph — and a fixed row
// whose two halves are both silent drops out (gridRow returns null, filtered below). So the grid
// keeps its column geometry on every session but not its height.
const costValue = [costTotalPart, costLastPart, costNextPart, costMedPart, costColdPart]
  .filter(Boolean).join('  ');

// The flags cluster, in the frozen order: the dialogue badge, the two mode chips, the style chip, then the five
// conditional caveats ordered by how much each changes the way a number must be read. Every chip
// keeps its text verbatim — this row is allowed to run long, so width is never a reason to
// abbreviate a caveat into ambiguity. Each mode chip fires on ONE state only — fast mode is named
// when it is on, thinking when it is off — so the reassuring half of either pair never renders.
const flagChips = [];
// Order 0: the open dialogues, the one chip on this row that asks for an action (a dialogue this
// session takes part in is orphaned when the session ends). The only FILLED badge on the status line
// besides the trend strip's tints: bold white (231) on plum (96), one pad space inside the fill on
// each side. Both are fixed 256-colour indexes, which themes do not remap, so it reads the same on a
// dark and a light theme; plum appears nowhere else, so the fill means "dialogue". The unreadable /
// missing parts follow outside the badge, in chrome.
if (openDialogues) {
  const n = openDialogues.open;
  const badge = `${ESC}[1;38;5;231;48;5;96m ${n} ${n === 1 ? 'dialogue' : 'dialogues'} open ${ESC}[0m`;
  const parts = [];
  if (openDialogues.unreadable > 0) parts.push(`${openDialogues.unreadable} unreadable`);
  if (openDialogues.missing > 0) parts.push(`${openDialogues.missing} missing`);
  flagChips.push(badge + (parts.length ? ' ' + DarkGray('(' + parts.join(', ') + ')') : ''));
}
if (fastMode) flagChips.push(DarkGray('fast ') + Magenta('on'));
if (thinking === false) flagChips.push(DarkGray('think ') + BrightCyan('off'));
// The style name is the chip's VALUE and carries the colour, exactly as `fast on` and `think off`
// do — the whole chip in chrome gray made the one flag most likely to be on the hardest to see.
if (style && style !== 'default') flagChips.push(DarkGray('style ') + White(style));
if (legPricingSuspect && perLegCostArr.length > 0) {
  flagChips.push(DarkGray('⚠ leg $ suspect: base far below list (resumed without history?)'));
}
// Fast mode: CC's total_cost_usd omits the fast premium, so every $ shown is low. Warn, don't
// recompute — no factor is quoted here by design (it lives in watch/dependency-surface.md).
if (fastMode && !isNil(costUsd)) flagChips.push(DarkGray('⚠ $ excludes fast premium (understated)'));
// temporary — removed by Stage B (dollar-gate re-anchor): the $ color bands / verdict floors are
// calibrated on Fable/Opus headline pricing, so on a sonnet/haiku main the dollars gate too hot.
// Hidden 2026-10-08 at Florian's request ("I don't need that warning"); flip to show it again.
const SHOW_DOLLAR_GATE_CALIBRATION_CHIP = false;
if (SHOW_DOLLAR_GATE_CALIBRATION_CHIP && !isNil(costUsd) && (mainTier === 'sonnet' || mainTier === 'haiku')) {
  flagChips.push(DarkGray('⚠ $-gates Fable/Opus-calibrated'));
}
if (tierMismatch) flagChips.push(DarkGray('⚠ serving:' + tierMismatch.serving));
// `bsl<SL_VERSION>` (our build) closes the flags row, right-aligned at the end of the column; when
// the chips run long it follows them after the usual two-space gap instead. It is always present, so
// the flags row always renders; with no chips the row carries no `flags` label, since a bare label
// is noise.
const slVersionBadge = DarkGray('bsl' + SL_VERSION);
const flagsHead = flagChips.join('  ');
const flagsValue = flagsHead
  + ' '.repeat(Math.max(flagsHead ? 2 : 0, RIGHT_VALUE_W - visLen(flagsHead) - visLen(slVersionBadge)))
  + slVersionBadge;

// `no repo` is two words, not the label alone: a bare `repo` label reads as a cluster that forgot
// its value.
// The right column never truncates its own driver (see the note on SpotlightValue above), but a
// long owner/repo name can still overrun the terminal — and an external cut lands wherever the
// line happens to end, which is the sync glyph (dirty/ahead-behind), the most actionable bit. So
// the repo identity is clipped in-code, most-interesting-first: the sync glyph is reserved and
// never touched; within what's left, the org is the first thing dropped (usually the same across
// every session), then the branch is truncated (which line of work), and the project name goes
// last (which project).
function clipRepoIdentity(owner, name, branch, budget) {
  if (!name) return truncTo(branch, budget);
  const full = owner ? `${owner}/${name}@${branch}` : `${name}@${branch}`;
  if (visLen(full) <= budget) return full;
  const noOwner = `${name}@${branch}`;
  if (visLen(noOwner) <= budget) return noOwner;
  const branchBudget = budget - visLen(name) - 1;
  if (branchBudget >= 4) return `${name}@${truncTo(branch, branchBudget)}`;
  return truncTo(noOwner, budget);
}
const repoReserved = 1 + visLen(gitSync || '');
const repoBudget = Math.max(8, RIGHT_VALUE_W - repoReserved);
const repoIdentity = repo ? clipRepoIdentity(gitOwner, gitName, gitBranch, repoBudget) : null;
const repoValue = repoIdentity ? rtrim(repoIdentity + ' ' + gitSync) : DarkGray('no repo');

const rows = [];
rows.push(gridRow(DarkGray('model'), modelValue, DarkGray('cost'), costValue));
rows.push(gridRow(DarkGray('ctx'), ctxValue, DarkGray('trend'), trendValue));
rows.push(gridRow(DarkGray('5h'), QuotaGaugeValue(q5, q5Absence), DarkGray('7d'), QuotaGaugeValue(q7, q7Absence)));
rows.push(gridRow('', QuotaDetailValue(q5, LEFT_VALUE_W), '', QuotaDetailValue(q7, RIGHT_VALUE_W)));
rows.push(gridRow(DarkGray('⁂'), agentsValue, DarkGray('repo'), repoValue));
rows.push(gridRow(DarkGray('cold'), coldValue, flagsHead ? DarkGray('flags') : '', flagsValue));
// Newest leg first, left before right. On an odd count the last row's right half stays empty — the
// block never borrows the free half beside a fixed row and never promotes a leg into it.
for (let i = 0; i < bigLegCells.length; i += 2) {
  const a = bigLegCells[i], b = bigLegCells[i + 1];
  rows.push(gridRow(a.label, SpotlightValue(a, LEFT_VALUE_W, true),
    b ? b.label : '', b ? SpotlightValue(b, RIGHT_VALUE_W, false) : ''));
}

// === Table mode: the same figures as a plain markdown table (/f-stats) ====================
// Two columns, `| Item | Value |`, rows in a fixed order, a row with nothing to say left out. No ANSI
// anywhere; a `|` inside a value is escaped. Every number goes through the formatter the grid uses
// for that figure, so a reading prints the same digits here as on the line. The prospective cold row
// is never printed: /f-stats runs on a command, so the cache is warm by definition. The Verdict row
// is the shared verdict (session-verdict.mjs) read off the snapshot this render built in memory — the
// same keys /handover-check reads off the saved one.
// The quota balls follow the gauge's color as the ladder sets it, so they cannot disagree with the
// line: no color (below the verdict floor) → no ball. The word after the gauge is `time elapsed`: the
// terminal line draws `time` in dark gray as a legend, and a table has no gray to mark it so.
const QUOTA_BALLS = { '32': '🟢', '38;5;220': '🟡', '38;5;208': '🟠', '1;31': '🔴' };
function tableQuotaRows(label, c, absence) {
  if (!c) return [[`${label} quota`, QUOTA_ABSENT_TEXT[absence] ?? 'n/a']];
  const ball = c.col ? QUOTA_BALLS[c.col] ?? '' : '';
  const gauge = (ball ? ball + ' ' : '') + '`' + c.mid + '` time elapsed' + (c.verdict ? ' · ' + c.verdict : '');
  const out = [[`${label} quota`, gauge]];
  const runway = [c.detail, c.resets].filter(Boolean).join(' · ');
  if (runway) out.push([`${label} runway`, runway]);
  return out;
}
function buildTable() {
  const rows = [];
  const add = (item, value) => { if (value) rows.push([item, value]); };
  add('Verdict', sidecarSnapshot ? sessionVerdict(sidecarSnapshot).text : '');
  if (d?.model?.display_name) {
    add('Model', [String(d.model.display_name), d?.effort?.level ? 'effort ' + d.effort.level : '',
      version ? 'Claude Code ' + version : ''].filter(Boolean).join(' · '));
  }
  const money = (v) => '$' + fmtN(v, 2);
  if (!isNil(costUsd)) {
    const lastLegUsd = perLegCostArr.length > 0 ? perLegCostArr[perLegCostArr.length - 1] : null;
    add('Cost', [money(costUsd) + ' total',
      !isNil(lastLegUsd) && lastLegUsd > 0 ? 'last leg ' + money(lastLegUsd) : '',
      !isNil(forecast) ? 'next leg ' + money(forecast) : '',
      !isNil(recentUsd) ? `median of last ${recentN} legs ` + money(recentUsd) : '',
      !isNil(coldTaxUsd) ? 'cold-cache tax ' + money(coldTaxUsd) : ''].filter(Boolean).join(' · '));
  } else if (mainModelKey) {
    add('Cost', 'no list price for ' + mainModelKey);
  }
  if (!isNil(ctxUsed)) {
    if (isNil(ctxSize)) add('Context', FmtNum(ctxUsed) + ' tokens · window size unknown');
    else {
      let wallText;
      if (AC_OFF) wallText = 'auto-compact off';
      else {
        const cw = CompactWindow(ctxSize);
        const remaining = CompactPoint(cw.win) - ctxUsed;
        const est = (cw.estimate && remaining < 200000) ? '~' : '';
        wallText = remaining > 0 ? 'auto-compact in ' + est + FmtNum(remaining) : 'auto-compact ' + est + 'NOW';
      }
      add('Context', FmtNum(ctxUsed) + ' of ' + FmtNum(ctxSize) + ' tokens · ' + wallText);
    }
  }
  const cells = trendBuckets.filter((c) => !isNil(c)).map(money);
  if (cells.length > 0) {
    const n = perLegCostArr.length;
    add('Leg trend', cells.join(' ') + ` · ${n} ${n === 1 ? 'leg' : 'legs'}`);
  }
  if (d?.rate_limits) {
    for (const r of tableQuotaRows('5-hour', q5, q5Absence)) add(r[0], r[1]);
    for (const r of tableQuotaRows('7-day', q7, q7Absence)) add(r[0], r[1]);
  }
  if (agentAgg && Number(agentAgg.nAgents) > 0) {
    const nA = Number(agentAgg.nAgents);
    const parts = [`${nA} ${nA === 1 ? 'agent' : 'agents'}`, 'peak contexts ' + FmtNum(Number(agentAgg.sumMaxCtx)) + ' combined'];
    if (!isNil(agentsUsd)) {
      parts.push(money(agentsUsd) + (runSpend > 0 ? ` (${psRound(100.0 * Number(agentsUsd) / Number(runSpend))}% of spend)` : ''));
    }
    parts.push(fmtN(Number(agentAgg.sumLegs) / nA, 1) + ' legs per agent');
    add('Sub-agents', parts.join(' · '));
  }
  add('Repo', repo ? rtrim(repo + ' ' + gitSyncText) : 'no repo');
  add('Flags', flagChips.map((c) => c.replace(ANSI_RE, '').trim().replace(/\s+/g, ' ')).join(' · '));
  for (const b of bigLegCells) add(`Big leg ${b.idx}`, `${b.cold ? '❆' : '◆'} ${money(b.usd)} ${b.drv}`);
  add('Status line build', 'bsl' + SL_VERSION);
  const esc = (s) => String(s).replace(ANSI_RE, '').replace(/\|/g, '\\|');
  return ['| Item | Value |', '|---|---|', ...rows.map(([k, v]) => `| ${esc(k)} | ${esc(v)} |`)].join('\n') + '\n';
}

process.stdout.write(TABLE ? buildTable() : rows.filter(Boolean).join('\n'));

// === The dialogue probe start (after the render is written) ================
// A probe is due when a dialogue that is not closed has no state entry or one older than the probe
// interval. At most one probe per session runs at a time, through the guard file
// `<sessionId>.dialogue-probe.json`:
//  - only the render whose EXCLUSIVE CREATE of the guard succeeds spawns the probe, then rewrites the
//    guard with the child's pid; a spawn that fails deletes the guard at once;
//  - the probe never deletes the guard. A render whose create fails reads it: LIVE (start nothing)
//    when its pid is alive and younger than the pid-reuse window, or when its pid is still null and
//    younger than one probe interval (the claiming render has not written it yet); STALE otherwise —
//    that render deletes it and tries the exclusive create once more.
// So a probe that outlives its own deadline (a process blocked in a network open) still holds the
// guard until the operating system lets it go, or until the pid-reuse window passes.
// CLAUDE_SL_DIALOGUE_PROBE=off: never start one. An absolute path to an existing .mjs: spawn that
// script (a test stub) with the same two arguments instead.
function pidAlive(pid) {
  try { process.kill(pid, 0); return true; } catch (e) { return e?.code === 'EPERM'; }
}
function claimDialogueGuard(guardPath, limits) {
  const create = () => {
    try {
      const fd = openSync(guardPath, 'wx');
      try { writeSync(fd, JSON.stringify({ pid: null, startedAt: NOW })); } finally { closeSync(fd); }
      return true;
    } catch { return false; }
  };
  if (create()) return true;
  if (!existsSync(guardPath)) return false;
  let g = readJson(guardPath);
  // Unparseable: the claiming render is between its create and its write — read it as a null pid
  // stamped at the file's mtime.
  if (!g || typeof g !== 'object') {
    let mt = NOW;
    try { mt = Math.floor(statSync(guardPath).mtimeMs / 1000); } catch {}
    g = { pid: null, startedAt: mt };
  }
  const age = NOW - Number(g.startedAt);
  const ageKnown = Number.isFinite(age);
  const pid = Number.isInteger(g.pid) && g.pid > 0 ? g.pid : null;
  const live = pid !== null
    ? (ageKnown && age <= limits.reuseSec && pidAlive(pid))
    : (g.pid === null && ageKnown && age <= limits.intervalSec);
  if (live) return false;
  try { unlinkSync(guardPath); } catch {}
  return create();
}
// The probe's libuv pool gets one thread per dialogue plus headroom (poolSizeFor, open-dialogues.mjs).
// A file open blocked on a share that does not answer holds its pool thread until the share gives
// up; with the default pool of four, four hanging shares would leave a local dialogue's read queued
// behind them until the deadline, misreported as unreadable. The size is read once when the pool
// first starts, which in an ES module is already during module loading, so it is set at spawn.
function startDialogueProbe(statsPath, statePath, guardPath, limits, nDialogues) {
  if (!claimDialogueGuard(guardPath, limits)) return;
  const stub = process.env.CLAUDE_SL_DIALOGUE_PROBE;
  const useStub = !!stub && isAbsolute(stub) && /\.mjs$/i.test(stub) && existsSync(stub);
  const args = useStub ? [stub, statsPath, statePath]
    : [join(dirname(fileURLToPath(import.meta.url)), 'open-dialogues.mjs'), '--probe', statsPath, statePath];
  // `detached: true` is load-bearing on Windows (build check B0, 2026-11-05): libuv puts every
  // non-detached child in a kill-on-close job object, so a plain child dies the moment this render
  // exits, before it writes anything. A detached node.exe needs no console, so it runs to the end.
  // `stdio: 'ignore'` keeps the host's pipe out of the child: the host's wait for this render's
  // stdout to close never waits on the probe.
  const pool = poolSizeFor(nDialogues);
  let child = null;
  try {
    child = spawn(process.execPath, args, {
      detached: true, stdio: 'ignore', windowsHide: true,
      env: { ...process.env, UV_THREADPOOL_SIZE: String(pool) },
    });
    child.on('error', () => {});
  } catch { child = null; }
  if (!child || !child.pid) { try { unlinkSync(guardPath); } catch {} return; }
  child.unref();
  const body = JSON.stringify({ pid: child.pid, startedAt: NOW });
  try { atomicWriteFile(guardPath, body); } catch { try { writeFileSync(guardPath, body, 'utf8'); } catch {} }
}
if (!TABLE && dlgStatus && dlgStatus.due && sessionId && process.env.CLAUDE_SL_DIALOGUE_PROBE !== 'off') {
  try {
    startDialogueProbe(join(dlgStatsDir, sessionId + '.json'), dlgStatePath,
      join(dlgStatsDir, sessionId + '.dialogue-probe.json'), DLG_LIMITS, dlgList.length);
  } catch {}
}
