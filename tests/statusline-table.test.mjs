// statusline-table — `statusline.mjs --table`, the status line printed as a labeled markdown table for
// /f-stats (sprint 261203-f-stats, spec S3, §2.3, §3.1, §3.2, §4 F7/F8; acceptance examples E1–E13,
// E20, E21, E25, E26).
//
// Every row drives the REAL renderer in a child process, the way the parity harness does: a sandbox
// config home and project folder under os.tmpdir(), a frozen clock (CLAUDE_SL_NOW_EPOCH), TZ=UTC,
// the dialogue probe off, and a synthetic transcript from tests/fixtures/f-stats/session-builder.mjs.
// No row reads or writes a real config home.
//
// THE EXPECTED DOLLARS ARE LIST PRICES, AND THEY ARE THE TERMINAL'S OWN FIGURES. The synthetic
// session is built so that every leg is a round number of units on Opus 4.8 ($5 per million input):
// a terminal render given `cost.total_cost_usd` equal to that list total draws exactly the figures
// below (checked against the terminal render when these rows were written), so the table's
// list-priced Cost row must read the same digits.
//
// THE QUOTA EXPECTATIONS COME FROM THE LADDER ITSELF. Each gauge row is compared with what
// `QuotaCells` (home/quota-ladder.mjs, the module the terminal line renders from) returns for the same
// reading, byte for byte; the acceptance examples' literal strings are asserted beside it, so a change
// to the ladder cannot make both sides move together unnoticed.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { QuotaCells, QuotaWindow } from '../home/quota-ladder.mjs';
import { WriteQuotaFile } from '../home/quota-file.mjs';
import {
  SID, NOW, PLAIN_LEG, mkSandbox, writeSession, mainTranscriptLines, fullSessionSpec,
} from './fixtures/f-stats/session-builder.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO = resolve(HERE, '..');
const SL = join(REPO, 'home', 'statusline.mjs');
const HF = join(REPO, 'home', 'handover-facts.mjs');
const SL_VERSION = /export const SL_VERSION = '([\d.]+)'/.exec(readFileSync(SL, 'utf8'))?.[1];

const W5 = 18000, W7 = 604800;
const BALL = { '32': '\u{1F7E2}', '38;5;220': '\u{1F7E1}', '38;5;208': '\u{1F7E0}', '1;31': '\u{1F534}' };
const GREEN = '\u{1F7E2}', YELLOW = '\u{1F7E1}', ORANGE = '\u{1F7E0}', RED = '\u{1F534}';
const ANY_BALL = /[\u{1F7E0}\u{1F7E1}\u{1F7E2}\u{1F534}]/u;
const ORDER = ['Verdict', 'Model', 'Cost', 'Context', 'Leg trend', '5-hour quota', '5-hour runway', '7-day quota',
  '7-day runway', 'Sub-agents', 'Repo', 'Flags', 'Big leg', 'Status line build'];
const QUOTA_LABELS = ['5-hour quota', '5-hour runway', '7-day quota', '7-day runway'];

// ── running the renderer ─────────────────────────────────────────────────────────────────────────
const SCRUB = ['CLAUDE_CODE_AUTO_COMPACT_WINDOW', 'DISABLE_COMPACT', 'DISABLE_AUTO_COMPACT', 'CLAUDE_STATUSLINE_DEBUG',
  'CLAUDE_PROJECT_DIR', 'CLAUDE_CODE_SESSION_ID', 'CLAUDE_SL_TRANSCRIPT_MAXBYTES', 'CLAUDE_AUTOCOMPACT_PCT_OVERRIDE',
  'NODE_TEST_CONTEXT', 'NODE_TEST_WORKER_ID', 'NODE_OPTIONS', 'CC_QUOTA_PROBE_BASE_URL'];
function envFor(sb, extra = {}) {
  const env = {
    ...process.env, USERPROFILE: sb.profile, HOME: sb.profile, CLAUDE_CONFIG_DIR: sb.home,
    TZ: 'UTC', CLAUDE_SL_NOW_EPOCH: String(NOW), CLAUDE_SL_DIALOGUE_PROBE: 'off',
  };
  for (const k of SCRUB) delete env[k];
  return Object.assign(env, extra);
}
function render(sb, payload, { table = true, env = {} } = {}) {
  const r = spawnSync(process.execPath, table ? [SL, '--table'] : [SL], {
    input: JSON.stringify(payload), env: envFor(sb, env), cwd: sb.elsewhere, encoding: 'utf8', maxBuffer: 16 * 1024 * 1024,
  });
  assert.equal(r.status, 0, `statusline exited ${r.status}: ${r.stderr}`);
  return r.stdout;
}
const strip = (s) => s.replace(/\x1b\[[0-9;]*m/g, '');

// ── reading the table ────────────────────────────────────────────────────────────────────────────
function cells(line) {
  assert.ok(line.startsWith('|') && line.endsWith('|'), `not a table line: ${JSON.stringify(line)}`);
  return line.slice(1, -1).split(/(?<!\\)\|/).map((c) => c.trim().replace(/\\\|/g, '|'));
}
function parseTable(out) {
  const lines = out.replace(/\r\n/g, '\n').split('\n');
  while (lines.length && lines[lines.length - 1] === '') lines.pop();
  assert.ok(lines.length >= 3, `a table has a header, a separator and rows:\n${out}`);
  assert.equal(lines[0], '| Item | Value |', 'the header row');
  assert.match(lines[1], /^\|\s*:?-{3,}:?\s*\|\s*:?-{3,}:?\s*\|$/, 'the separator row');
  const rows = lines.slice(2).map((l) => {
    const c = cells(l);
    assert.equal(c.length, 2, `two columns: ${JSON.stringify(l)}`);
    return { label: c[0], value: c[1], raw: l };
  });
  const get = (label) => rows.find((r) => r.label === label)?.value;
  return { lines, rows, labels: rows.map((r) => r.label), get };
}
function assertOrder(labels) {
  assert.equal(labels[0], 'Verdict', 'Verdict is the first row');
  assert.equal(labels[labels.length - 1], 'Status line build', 'Status line build is the last row');
  let prev = -1;
  let prevBig = Infinity;
  for (const l of labels) {
    const big = /^Big leg (\d+)$/.exec(l);
    const i = big ? ORDER.indexOf('Big leg') : ORDER.indexOf(l);
    assert.ok(i >= 0, `unknown row label: ${l}`);
    assert.ok(i >= prev, `row ${l} is out of order in ${JSON.stringify(labels)}`);
    if (big) {
      assert.ok(Number(big[1]) < prevBig, `big legs newest first: ${JSON.stringify(labels)}`);
      prevBig = Number(big[1]);
    } else {
      assert.ok(i !== prev, `row ${l} appears twice`);
    }
    prev = i;
  }
}

// ── payloads ─────────────────────────────────────────────────────────────────────────────────────
const rlAt = (consumed, elapsedPct, winSec) => ({ used_percentage: consumed, resets_at: NOW + Math.round(winSec * (1 - elapsedPct / 100)) });
function payloadFor(sb, transcriptPath, over = {}) {
  return {
    session_id: SID,
    transcript_path: transcriptPath,
    cwd: sb.proj,
    workspace: { current_dir: sb.proj },
    version: '2.1.209',
    model: { id: 'claude-opus-4-8', display_name: 'Opus 4.8' },
    context_window: { total_input_tokens: 100000, context_window_size: 1000000, used_percentage: 10 },
    ...over,
  };
}
// The 12-leg Opus 4.8 session with `agents` sub-agents, written into a fresh sandbox.
function fullSession(sb, agents) {
  return writeSession(sb.home, fullSessionSpec({ cwd: sb.proj, agents }));
}
// A small session: `n` plain legs, the newest optionally replaced.
function smallSession(sb, { n = 3, newest, model } = {}) {
  const legs = Array.from({ length: n }, () => ({ ...PLAIN_LEG }));
  if (newest) legs[n - 1] = newest;
  return writeSession(sb.home, { lines: mainTranscriptLines({ legs, model, cwdFor: () => sb.proj, versionFor: () => '2.1.209' }) });
}

// ── the file-system snapshot ─────────────────────────────────────────────────────────────────────
function snapshotTree(root) {
  const out = {};
  const walk = (dir) => {
    for (const e of readdirSync(dir, { withFileTypes: true })) {
      const p = join(dir, e.name);
      const rel = relative(root, p).replace(/\\/g, '/');
      if (e.isDirectory()) { out[rel + '/'] = 'dir'; walk(p); continue; }
      const st = statSync(p);
      out[rel] = { size: st.size, mtimeMs: st.mtimeMs, sha: createHash('sha256').update(readFileSync(p)).digest('hex') };
    }
  };
  walk(root);
  return out;
}

// A window as the quota file stores it, built by the ladder (observed ten seconds before the render).
const stored = (rl, win) => QuotaWindow(QuotaCells(rl, win, NOW - 10), rl, NOW - 10, NOW - 10);
const expGauge = (c) => (c.col ? `${BALL[c.col]} ` : '') + '`' + c.mid + '` time elapsed' + (c.verdict ? ` · ${c.verdict}` : '');
const expRunway = (c) => [c.detail, c.resets].filter(Boolean).join(' · ') || undefined;

// ─────────────────────────────────────────────────────────────────────────────────────────────────

test('ST0 — the fixture premise: the build carries a version', () => {
  assert.ok(SL_VERSION, 'statusline.mjs exports SL_VERSION');
});

test('ST1 — E1: the whole table, every row in order, nothing but the table, no color codes, no cold-risk row', () => {
  const sb = mkSandbox();
  try {
    const tp = fullSession(sb, 2);
    const r5 = rlAt(72, 61, W5), r7 = rlAt(34, 60, W7);
    const out = render(sb, payloadFor(sb, tp, { rate_limits: { five_hour: r5, seven_day: r7 } }));
    assert.ok(!/\x1b/.test(out), 'no escape character anywhere');
    assert.ok(!/[\x00-\x09\x0b-\x1f\x7f]/.test(out.replace(/\r\n/g, '\n')), 'no control character other than newlines');
    const t = parseTable(out);
    assert.deepEqual(t.labels, [
      'Verdict', 'Model', 'Cost', 'Context', 'Leg trend', '5-hour quota', '5-hour runway', '7-day quota', '7-day runway',
      'Sub-agents', 'Repo', 'Big leg 10', 'Status line build',
    ]);
    assertOrder(t.labels);
    for (const r of t.rows) {
      assert.ok(!/cold/i.test(r.label), `no cold row: ${r.label}`);
      assert.ok(!/keep-warm|\brisk\b/.test(r.value), `no prospective cold-cache risk anywhere: ${r.raw}`);
    }
    assert.equal(t.get('Verdict'), 'Plenty of room');
    assert.equal(t.get('Model'), 'Opus 4.8 · Claude Code 2.1.209', 'no effort (not in the payload), and never `effort ?`');
    assert.equal(t.get('Cost'), '$2.82 total · last leg $0.12 · next leg $0.10 · median of last 8 legs $0.10');
    assert.equal(t.get('Context'), '100.0k of 1.00M tokens · auto-compact in 867.0k');
    const trend = t.get('Leg trend');
    assert.deepEqual(trend.match(/\$\d+\.\d\d/g), ['$0.10', '$0.10', '$0.10', '$0.10', '$0.10', '$0.10', '$0.60', '$0.11'],
      `the trend cells oldest to newest, placeholders dropped: ${trend}`);
    assert.ok(trend.endsWith(' · 12 legs'), `ends with the leg count: ${trend}`);
    assert.ok(!trend.includes('··'), 'no placeholder dots');
    const c5 = QuotaCells(r5, W5, NOW), c7 = QuotaCells(r7, W7, NOW);
    assert.equal(t.get('5-hour quota'), expGauge(c5));
    assert.equal(t.get('5-hour runway'), expRunway(c5));
    assert.equal(t.get('7-day quota'), expGauge(c7));
    assert.equal(t.get('7-day runway'), expRunway(c7));
    assert.equal(t.get('Sub-agents'), '2 agents · peak contexts 20.0k combined · $0.60 (21% of spend) · 4.0 legs per agent');
    assert.equal(t.get('Repo'), 'no repo');
    assert.equal(t.get('Flags'), undefined, 'no chip → no Flags row');
    assert.equal(t.get('Big leg 10'), '◆ $1.10 generated ~42k output');
    assert.equal(t.get('Status line build'), `bsl${SL_VERSION}`);
  } finally { sb.cleanup(); }
});

test('ST2 — E2: the Verdict row reads what /handover-check reads from the same session', () => {
  // 11 plain legs and a newest leg at 300,000 tokens of context: quality orange → "Wind down soon".
  const legs = Array.from({ length: 11 }, () => ({ ...PLAIN_LEG }));
  legs.push({ cr: 300000, out: 2000 });
  const mk = (sb) => writeSession(sb.home, { lines: mainTranscriptLines({ legs, cwdFor: () => sb.proj, versionFor: () => '2.1.209' }) });
  const ctx = { total_input_tokens: 300000, context_window_size: 1000000, used_percentage: 30 };
  const sbT = mkSandbox(), sbH = mkSandbox(), sbL = mkSandbox();
  try {
    // The terminal render and its fact sheet.
    const tpH = mk(sbH);
    render(sbH, payloadFor(sbH, tpH, { context_window: ctx, cost: { total_cost_usd: 1.30 } }), { table: false });
    const hf = spawnSync(process.execPath, [HF], {
      env: envFor(sbH, { CLAUDE_CODE_SESSION_ID: SID, CLAUDE_PROJECT_DIR: sbH.proj }), cwd: sbH.proj, encoding: 'utf8',
    });
    assert.equal(hf.status, 0, hf.stderr);
    const headline = /^HEADLINE_DIFF: [+-] (.+)$/m.exec(hf.stdout)?.[1];
    assert.equal(headline, 'Wind down soon', `fixture premise: the fact sheet's headline\n${hf.stdout.slice(0, 400)}`);
    // The same payload in table mode.
    const tpT = mk(sbT);
    const t = parseTable(render(sbT, payloadFor(sbT, tpT, { context_window: ctx, cost: { total_cost_usd: 1.30 } })));
    assert.equal(t.get('Verdict'), headline);
    // And list-priced, as /f-stats sends it (no cost in the payload).
    const tpL = mk(sbL);
    const tl = parseTable(render(sbL, payloadFor(sbL, tpL, { context_window: ctx })));
    assert.equal(tl.get('Verdict'), 'Wind down soon');
  } finally { sbT.cleanup(); sbH.cleanup(); sbL.cleanup(); }
});

test('ST3 — E3–E9: the quota rows, ball by ladder state, the gauge byte-identical to the ladder\'s `mid`', () => {
  const sb = mkSandbox();
  try {
    const tp = smallSession(sb);
    const show = (r5, r7) => parseTable(render(sb, payloadFor(sb, tp, { rate_limits: { five_hour: r5, seven_day: r7 } })));

    // E3 + E6 (5-hour, 72% consumed, 61% elapsed) and E5 (7-day on "slow down just a bit").
    let t = show(rlAt(72, 61, W5), rlAt(60, 58, W7));
    assert.ok(t.get('5-hour quota').includes('`→72%▆▅61%←`'), `E3 gauge bytes: ${t.get('5-hour quota')}`);
    assert.equal(QuotaCells(rlAt(72, 61, W5), W5, NOW).mid, '→72%▆▅61%←', 'and they are the ladder\'s own mid');
    assert.ok(t.get('5-hour quota').startsWith(ORANGE + ' '), 'E6: orange ball');
    assert.ok(t.get('5-hour quota').endsWith(' time elapsed · slow down'), 'E6: verdict');
    const run5 = t.get('5-hour runway');
    assert.match(run5, / to act → /, `E6: the runway shows the time to act: ${run5}`);
    assert.match(run5, /ends ~\d+%/, `E6: and the projected end: ${run5}`);
    assert.match(run5, / · resets \S+$/, `E6: then the reset: ${run5}`);
    assert.ok(t.get('7-day quota').startsWith(YELLOW + ' '), 'E5: yellow ball');
    assert.ok(t.get('7-day quota').endsWith('slow down just a bit'), 'E5: verdict');

    // E4 (green) and E9 (7-day below 50%: no ball, no verdict).
    t = show(rlAt(55, 80, W5), rlAt(34, 60, W7));
    assert.equal(t.get('5-hour quota'), `${GREEN} \`→55%▄▆80%←\` time elapsed · you can keep this pace`, 'E4 exactly');
    assert.equal(t.get('7-day quota'), '`→34%▃▅60%←` time elapsed', 'E9 exactly (ruling D wording): no ball in front, no verdict after `time elapsed`');

    // E7 (red) and E8 (cap reached).
    t = show(rlAt(90, 50, W5), rlAt(100, 70, W7));
    assert.ok(t.get('5-hour quota').startsWith(RED + ' ') && t.get('5-hour quota').endsWith('slow down hard'), `E7: ${t.get('5-hour quota')}`);
    assert.ok(t.get('7-day quota').startsWith(ORANGE + ' ') && t.get('7-day quota').endsWith('cap reached'), `E8: ${t.get('7-day quota')}`);
    assert.match(t.get('7-day runway'), /^on credits, or blocked til reset · resets \S+$/, 'E8 runway');

    // Over cap.
    t = show(rlAt(104, 70, W5), rlAt(34, 60, W7));
    assert.ok(t.get('5-hour quota').startsWith(ORANGE + ' ') && t.get('5-hour quota').endsWith('over cap'), `over cap: ${t.get('5-hour quota')}`);
    assert.match(t.get('5-hour runway'), /^on usage credits · paying overage · resets \S+$/);
  } finally { sb.cleanup(); }
});

test('ST4 — the ball follows the ladder\'s color in every state, both windows; none below the 50% floor', () => {
  const sb = mkSandbox();
  try {
    const tp = smallSession(sb);
    // (consumed, elapsed) pairs spanning every regime: below the floor (with and without a
    // projection), exactly at the floor, each rung, the 7-day ≥8h bump, at cap and over it.
    const cases = [
      [10, 50], [10, 5], [49.99, 90], [50, 50], [55, 80], [60, 58], [65, 62], [70, 65], [72, 61],
      [80, 60], [90, 50], [95, 20], [100, 70], [104, 70], [99, 99],
    ];
    const cols = new Set();
    for (const [q, e] of cases) {
      const r5 = rlAt(q, e, W5), r7 = rlAt(q, e, W7);
      const t = parseTable(render(sb, payloadFor(sb, tp, { rate_limits: { five_hour: r5, seven_day: r7 } })));
      for (const [label, rl, win] of [['5-hour', r5, W5], ['7-day', r7, W7]]) {
        const c = QuotaCells(rl, win, NOW);
        cols.add(c.col);
        const v = t.get(`${label} quota`);
        assert.equal(v, expGauge(c), `${label} at ${q}% consumed, ${e}% elapsed`);
        assert.equal(t.get(`${label} runway`), expRunway(c), `${label} runway at ${q}%/${e}%: never clipped`);
        if (q < 50) assert.ok(!ANY_BALL.test(v), `${label} ${q}%: no ball below the floor`);
        else assert.ok(ANY_BALL.test(v), `${label} ${q}%: a ball at or above the floor`);
      }
    }
    for (const col of [null, '32', '38;5;220', '38;5;208', '1;31']) assert.ok(cols.has(col), `vacuity: the sweep reaches color ${col}`);
  } finally { sb.cleanup(); }
});

test('ST5 — E3: the table\'s gauge is the characters the terminal line draws for the same reading', () => {
  const sbT = mkSandbox(), sbG = mkSandbox();
  try {
    const r5 = rlAt(72, 61, W5), r7 = rlAt(34, 60, W7);
    const tpT = smallSession(sbT), tpG = smallSession(sbG);
    const table = parseTable(render(sbT, payloadFor(sbT, tpT, { rate_limits: { five_hour: r5, seven_day: r7 } })));
    const grid = strip(render(sbG, payloadFor(sbG, tpG, { rate_limits: { five_hour: r5, seven_day: r7 } }), { table: false }));
    for (const [label, rl, win] of [['5-hour', r5, W5], ['7-day', r7, W7]]) {
      const mid = QuotaCells(rl, win, NOW).mid;
      assert.ok(grid.includes(mid), `the terminal draws ${mid}`);
      assert.ok(table.get(`${label} quota`).includes('`' + mid + '`'), `the table shows ${mid} in a code span`);
    }
  } finally { sbT.cleanup(); sbG.cleanup(); }
});

test('ST5b — ruling D: for the same payload the table says `time elapsed` after the gauge, the terminal grid keeps `time`', () => {
  // Spec §12 ruling D (Florian, 2026-12-03): the table loses the gray that marks the terminal's `time`
  // as a legend, so the table spells it out; the gauge bytes and the terminal line are unchanged.
  const sbT = mkSandbox(), sbG = mkSandbox();
  try {
    const r5 = rlAt(72, 61, W5), r7 = rlAt(34, 60, W7);
    const tpT = smallSession(sbT), tpG = smallSession(sbG);
    const payload = (sb, tp) => payloadFor(sb, tp, { rate_limits: { five_hour: r5, seven_day: r7 } });
    const table = parseTable(render(sbT, payload(sbT, tpT)));
    const grid = strip(render(sbG, payload(sbG, tpG), { table: false }));
    for (const [label, rl, win] of [['5-hour', r5, W5], ['7-day', r7, W7]]) {
      const mid = QuotaCells(rl, win, NOW).mid;
      const v = table.get(`${label} quota`);
      assert.ok(v.includes('`' + mid + '` time elapsed'), `the table's ${label} row reads \`<gauge>\` time elapsed: ${v}`);
      assert.ok(grid.includes(mid + ' time'), `the terminal grid keeps \`time\` after the ${label} gauge`);
      assert.ok(!grid.includes(mid + ' time elapsed'), `the terminal grid does not say \`time elapsed\` after the ${label} gauge`);
    }
    assert.ok(!/time elapsed/.test(grid), `no \`time elapsed\` anywhere on the terminal grid:\n${grid}`);
  } finally { sbT.cleanup(); sbG.cleanup(); }
});

test('ST6 — E10: absent windows read as the terminal line reads them; no runway row for an absent window', () => {
  const sb = mkSandbox();
  try {
    const tp = smallSession(sb);
    const r7 = rlAt(34, 60, W7);
    // The home's quota file holds a 7-day reading and no 5-hour one (what /f-stats writes when the
    // reply carried no 5-hour header) → `none on this plan`.
    WriteQuotaFile(sb.home, { sevenDay: stored(r7, W7) }, { fiveHourAbsent: true });
    let t = parseTable(render(sb, payloadFor(sb, tp, { rate_limits: { seven_day: r7 } })));
    assert.equal(t.get('5-hour quota'), 'none on this plan');
    assert.equal(t.get('5-hour runway'), undefined, 'no 5-hour runway row');
    assert.equal(t.get('7-day quota'), expGauge(QuotaCells(r7, W7, NOW)));
    assert.ok(t.get('7-day runway'), 'the 7-day rows show normally');
    assertOrder(t.labels);

    // A stored 5-hour window and a payload without one → `reset · next message measures it`.
    const r5 = rlAt(40, 50, W5);
    WriteQuotaFile(sb.home, { fiveHour: stored(r5, W5) });
    t = parseTable(render(sb, payloadFor(sb, tp, { rate_limits: { seven_day: r7 } })));
    assert.equal(t.get('5-hour quota'), 'reset · next message measures it');

    // Nothing known about a window → `n/a`.
    const sb2 = mkSandbox();
    try {
      const tp2 = smallSession(sb2);
      t = parseTable(render(sb2, payloadFor(sb2, tp2, { rate_limits: { seven_day: r7 } })));
      assert.equal(t.get('5-hour quota'), 'n/a');
      t = parseTable(render(sb2, payloadFor(sb2, tp2, { rate_limits: { five_hour: rlAt(30, 50, W5) } })));
      assert.equal(t.get('7-day quota'), 'n/a');
      assert.equal(t.get('7-day runway'), undefined);
    } finally { sb2.cleanup(); }
  } finally { sb.cleanup(); }
});

test('ST7 — no `rate_limits` in the payload → no quota rows at all, even with a quota file on disk', () => {
  const sb = mkSandbox();
  try {
    const tp = smallSession(sb);
    const r7 = rlAt(34, 60, W7);
    WriteQuotaFile(sb.home, { sevenDay: stored(r7, W7) }, { fiveHourAbsent: true });
    const t = parseTable(render(sb, payloadFor(sb, tp)));
    for (const l of QUOTA_LABELS) assert.equal(t.get(l), undefined, `no ${l} row`);
    assertOrder(t.labels);
  } finally { sb.cleanup(); }
});

test('ST8 — E11 and the Context row\'s forms: window proven, the estimate marker, NOW, auto-compact off, 200k, unknown (E20)', () => {
  const sb = mkSandbox();
  try {
    const tp = smallSession(sb);
    const ctxRow = (cw, env = {}) => parseTable(render(sb, payloadFor(sb, tp, { context_window: cw }), { env })).get('Context');
    assert.equal(ctxRow({ total_input_tokens: 312400, context_window_size: 1000000, used_percentage: 31.24 }),
      '312.4k of 1.00M tokens · auto-compact in 654.6k', 'E11');
    assert.equal(ctxRow({ total_input_tokens: 900000, context_window_size: 1000000, used_percentage: 90 }),
      '900.0k of 1.00M tokens · auto-compact in ~67.0k', 'the estimate marker, kept as the line keeps it');
    assert.equal(ctxRow({ total_input_tokens: 980000, context_window_size: 1000000, used_percentage: 98 }, { CLAUDE_CODE_AUTO_COMPACT_WINDOW: '1000000' }),
      '980.0k of 1.00M tokens · auto-compact NOW', 'past the point (authoritative window, no estimate marker)');
    assert.equal(ctxRow({ total_input_tokens: 312400, context_window_size: 1000000, used_percentage: 31.24 }, { DISABLE_AUTO_COMPACT: '1' }),
      '312.4k of 1.00M tokens · auto-compact off');
    assert.equal(ctxRow({ total_input_tokens: 150000, context_window_size: 200000, used_percentage: 75 }),
      '150.0k of 200.0k tokens · auto-compact in 17.0k');
    // F7 / E20: no window size.
    const t = parseTable(render(sb, payloadFor(sb, tp, { context_window: { total_input_tokens: 140605 } })));
    assert.equal(t.get('Context'), '140.6k tokens · window size unknown');
    assert.match(t.get('Verdict') ?? '', /^(Plenty of room|Getting deeper|Wind down soon|Time to hand over)/, 'E20: the Verdict row still prints');
  } finally { sb.cleanup(); }
});

test('ST9 — E12: three sub-agents and a big leg', () => {
  const sb = mkSandbox();
  try {
    const tp = fullSession(sb, 3);
    const t = parseTable(render(sb, payloadFor(sb, tp)));
    assert.equal(t.get('Sub-agents'), '3 agents · peak contexts 30.0k combined · $0.90 (29% of spend) · 4.0 legs per agent');
    assert.equal(t.get('Cost'), '$3.12 total · last leg $0.12 · next leg $0.10 · median of last 8 legs $0.10');
    const big = t.rows.filter((r) => /^Big leg \d+$/.test(r.label));
    assert.deepEqual(big.map((r) => r.label), ['Big leg 10'], 'one reply cost more than three times the median');
    assert.match(big[0].value, /^[◆❆] \$1\.10 generated ~42k output$/, 'its dollars and what it did, driver unclipped');
  } finally { sb.cleanup(); }
});

test('ST10 — E13 and the Flags row: fast mode, think off, style, then the caveat', () => {
  const sb = mkSandbox();
  try {
    const tp = smallSession(sb, { newest: { cr: 100000, out: 2000, speed: 'fast' } });
    let t = parseTable(render(sb, payloadFor(sb, tp, { fast_mode: true })));
    assert.equal(t.get('Flags'), 'fast on · ⚠ $ excludes fast premium (understated)', 'E13');
    assertOrder(t.labels);
    t = parseTable(render(sb, payloadFor(sb, tp, { fast_mode: true, thinking: { enabled: false }, output_style: { name: 'Explanatory' } })));
    assert.equal(t.get('Flags'), 'fast on · think off · style Explanatory · ⚠ $ excludes fast premium (understated)');
  } finally { sb.cleanup(); }
});

test('ST11 — E21 / F8: a model with no list price → the Cost row says so; no trend, sub-agent dollars or big legs', () => {
  const sb = mkSandbox();
  try {
    const spec = fullSessionSpec({ cwd: sb.proj, agents: 2 });
    const lines = spec.lines.map((l) => (l.type === 'assistant' ? { ...l, message: { ...l.message, model: 'claude-nova-7' } } : l));
    const tp = writeSession(sb.home, { lines, agents: spec.agents });
    const t = parseTable(render(sb, payloadFor(sb, tp, { model: { id: 'claude-nova-7', display_name: 'claude-nova-7' } })));
    assert.equal(t.get('Cost'), 'no list price for claude-nova-7');
    assert.equal(t.get('Leg trend'), undefined, 'no Leg trend row');
    assert.ok(!t.labels.some((l) => /^Big leg/.test(l)), 'no Big leg rows');
    const agents = t.get('Sub-agents');
    if (agents !== undefined) assert.ok(!agents.includes('$'), `no sub-agent dollars: ${agents}`);
    assert.ok(t.get('Verdict'), 'the Verdict row still prints');
    assertOrder(t.labels);
  } finally { sb.cleanup(); }
});

test('ST12 — a payload that carries `cost.total_cost_usd` is used as given (§2.3)', () => {
  const sb = mkSandbox();
  try {
    const tp = fullSession(sb, 2);
    const t = parseTable(render(sb, payloadFor(sb, tp, { cost: { total_cost_usd: 5.64 } })));
    // Twice the list total: every derived dollar doubles.
    assert.equal(t.get('Cost'), '$5.64 total · last leg $0.24 · next leg $0.20 · median of last 8 legs $0.20');
  } finally { sb.cleanup(); }
});

test('ST13 — a `|` inside a value is written `\\|`', () => {
  const sb = mkSandbox();
  try {
    const tp = smallSession(sb);
    const t = parseTable(render(sb, payloadFor(sb, tp, { model: { id: 'claude-opus-4-8', display_name: 'Opus 4.8 | edge' } })));
    const row = t.rows.find((r) => r.label === 'Model');
    assert.equal(row.value, 'Opus 4.8 | edge · Claude Code 2.1.209');
    assert.ok(row.raw.includes('Opus 4.8 \\| edge'), `escaped on the wire: ${row.raw}`);
  } finally { sb.cleanup(); }
});

test('ST14 — the Repo row: owner/name@branch and the sync glyph text, unclipped', { skip: spawnSync('git', ['--version']).status !== 0 && 'git is not available' }, () => {
  const sb = mkSandbox();
  try {
    const branch = 'feature/' + 'a-very-long-branch-name-that-the-terminal-line-would-clip-'.repeat(2) + 'end';
    const git = (...a) => { const r = spawnSync('git', ['-C', sb.proj, ...a], { encoding: 'utf8' }); assert.equal(r.status, 0, r.stderr); };
    git('init', '-q');
    git('symbolic-ref', 'HEAD', `refs/heads/${branch}`);
    git('remote', 'add', 'origin', 'https://example.com/acme/widget.git');
    writeFileSync(join(sb.proj, 'untracked.txt'), 'x');
    const tp = smallSession(sb);
    const v = parseTable(render(sb, payloadFor(sb, tp))).get('Repo');
    assert.ok(v.startsWith(`acme/widget@${branch}`), `the whole identity, unclipped: ${v}`);
    assert.ok(v.endsWith('*!'), `dirty, no upstream: ${v}`);
  } finally { sb.cleanup(); }
});

test('ST15 — table mode writes nothing: a fresh sandbox stays empty (debug sample, rollup, agents cache, snapshot, quota file)', () => {
  const sb = mkSandbox();
  try {
    const tp = fullSession(sb, 2);
    const before = snapshotTree(sb.root);
    const out = render(sb, payloadFor(sb, tp, { rate_limits: { five_hour: rlAt(72, 61, W5), seven_day: rlAt(34, 60, W7) } }),
      { env: { CLAUDE_STATUSLINE_DEBUG: '1' } });
    parseTable(out);
    assert.deepEqual(snapshotTree(sb.root), before, 'no file or folder created, changed or touched');
    assert.ok(!existsSync(join(sb.proj, '.claude')), 'not even the stats folder');
    assert.ok(!existsSync(join(sb.home, 'statusline-quota.json')), 'no quota file');
    assert.ok(!existsSync(join(sb.home, 'statusline-input-sample.json')), 'no debug input sample');
  } finally { sb.cleanup(); }
});

test('ST16 — E26: table mode leaves a terminal session\'s stats file, agents cache and snapshot byte- and time-identical', () => {
  const sb = mkSandbox();
  try {
    const tp = fullSession(sb, 2);
    const rl = { five_hour: rlAt(72, 61, W5), seven_day: rlAt(34, 60, W7) };
    render(sb, payloadFor(sb, tp, { cost: { total_cost_usd: 2.82 }, rate_limits: rl }), { table: false });
    const stats = join(sb.proj, '.claude', 'statusline-stats');
    for (const f of [`${SID}.json`, `${SID}.sidecar.json`, `${SID}.agents.json`]) {
      assert.ok(existsSync(join(stats, f)), `premise: the terminal render wrote ${f}`);
    }
    assert.ok(existsSync(join(sb.home, 'statusline-quota.json')), 'premise: and the quota file');
    const before = snapshotTree(sb.root);
    for (let i = 0; i < 2; i++) parseTable(render(sb, payloadFor(sb, tp, { rate_limits: rl }), { env: { CLAUDE_STATUSLINE_DEBUG: '1' } }));
    assert.deepEqual(snapshotTree(sb.root), before, 'every byte and every modification time unchanged');
    // The terminal line keeps rendering from its own state.
    const grid = strip(render(sb, payloadFor(sb, tp, { cost: { total_cost_usd: 2.82 }, rate_limits: rl }), { table: false }));
    assert.ok(grid.includes('│'), 'the terminal grid still renders');
  } finally { sb.cleanup(); }
});

test('ST17 — table mode starts from nothing: an existing rollup and agents cache do not move a figure', () => {
  const fresh = mkSandbox(), used = mkSandbox();
  try {
    const rl = { five_hour: rlAt(72, 61, W5), seven_day: rlAt(34, 60, W7) };
    const tpF = fullSession(fresh, 2);
    const a = render(fresh, payloadFor(fresh, tpF, { rate_limits: rl }));
    const tpU = fullSession(used, 2);
    // A terminal render with a very different Claude Code total leaves a rollup whose base and
    // resume state would move every dollar if table mode read it.
    render(used, payloadFor(used, tpU, { cost: { total_cost_usd: 50 }, rate_limits: rl }), { table: false });
    const b = render(used, payloadFor(used, tpU, { rate_limits: rl }));
    assert.equal(b, a, 'the same table from the same transcript, whatever the session\'s files hold');
  } finally { fresh.cleanup(); used.cleanup(); }
});

test('ST18 — E25: without the flag the output is the terminal grid, not a table, and the terminal writes still happen', () => {
  const sb = mkSandbox();
  try {
    const tp = smallSession(sb);
    const out = render(sb, payloadFor(sb, tp, { cost: { total_cost_usd: 0.30 } }), { table: false });
    assert.ok(/\x1b\[/.test(out), 'the grid is colored');
    assert.ok(strip(out).includes('│'), 'the grid has its divider');
    assert.ok(!out.includes('| Item | Value |'), 'no table');
    assert.ok(existsSync(join(sb.proj, '.claude', 'statusline-stats', `${SID}.sidecar.json`)), 'the snapshot is still written');
    assert.ok(strip(out).includes(`bsl${SL_VERSION}`));
  } finally { sb.cleanup(); }
});
