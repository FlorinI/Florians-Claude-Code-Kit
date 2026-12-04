// session-verdict — the ONE headline rule, moved out of handover-facts.mjs into a pure module that
// both /handover-check's fact sheet and /f-stats's Verdict row read (sprint 261203-f-stats, spec S5,
// acceptance examples E2 and E28).
//
// THE ORACLE IS THE PRE-MOVE BUILD'S OWN OUTPUT. Every committed parity fixture carries the snapshot
// handover-facts.mjs read (golden-sidecar.json) and the fact sheet it wrote from it
// (golden-facts.txt), whose HEADLINE_DIFF / HEADLINE_BASIS lines state the headline text, its
// polarity, the driver and the three component levels. The shared rule must reproduce those exactly
// for every fixture — so the move is checked against what the rule DID, not against a restatement of
// it. The synthetic rows below then pin the boundaries no fixture happens to sit on.
//
// NAMES THIS FILE ASSUMES (the spec leaves them open; reconcile with the build):
//   • the module exports one rule function, `SessionVerdict(snapshot)` (also accepted: `sessionVerdict`
//     or the default export), and the constants `COST_FLOOR_FINE`, `COST_FLOOR_STEEP`, `NEAR_WALL_LEAD`;
//   • its result carries `level` (0–3), `text` (the headline, sub-agent tail included), `polarity`
//     ('+' / '-'), `driver` ('quality' | 'cost' | 'both' | 'wall'), `qLevel`, `cLevel`, `wLevel` and
//     `wallState` (null | 'clear' | 'near' | 'at' | 'past'). The aliases in FIELD below are accepted
//     too, so a naming difference fails one lookup rather than the whole file.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import * as SV from '../home/session-verdict.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO = resolve(HERE, '..');
const FIX = join(REPO, 'tools', 'parity', 'fixtures');

const verdictFn = SV.SessionVerdict ?? SV.sessionVerdict ?? SV.default;
const FIELD = {
  level: ['level', 'hLevel'],
  text: ['text', 'headline', 'hText'],
  polarity: ['polarity', 'hPol', 'pol'],
  driver: ['driver', 'hDriver'],
  qLevel: ['qLevel', 'qualityLevel'],
  cLevel: ['cLevel', 'costLevel'],
  wLevel: ['wLevel', 'wallLevel'],
  wallState: ['wallState'],
};
function field(v, name) {
  for (const k of FIELD[name]) if (v && k in v) return v[k];
  throw new Error(`session-verdict result has no ${name} (looked for ${FIELD[name].join(' / ')}): keys ${JSON.stringify(Object.keys(v ?? {}))}`);
}
const V = (snap) => {
  const v = verdictFn(snap);
  return Object.fromEntries(Object.keys(FIELD).map((k) => [k, field(v, k)]));
};

// A calm snapshot with every key the rule reads; each row changes only what it tests.
const base = (over = {}) => ({
  schema: 6,
  ctxAbsState: 'green',
  fillPct: 10,
  nextLegUsd: 0.10,
  toCompact: 500000,
  windowSize: 1000000,
  autoCompactOff: false,
  nAgents: 0,
  agentsUsd: null,
  costUsd: 10,
  ...over,
});

test('SV0 — the module exports the rule and the three tunables, unchanged by the move', () => {
  assert.equal(typeof verdictFn, 'function', 'session-verdict.mjs exports the rule (SessionVerdict)');
  assert.equal(SV.COST_FLOOR_FINE, 0.28);
  assert.equal(SV.COST_FLOOR_STEEP, 0.45);
  assert.equal(SV.NEAR_WALL_LEAD, 0.10);
});

// ── the oracle: every committed fact sheet's headline ─────────────────────────────────────────────
const BASIS = /^HEADLINE_BASIS: driver=(\w+); quality=(\S+) \(lvl (\d)\); cost=next (\S+) \(lvl (\d)\)(?:; wall=(\w+) \(lvl (\d)\))?$/;
const DIFF = /^HEADLINE_DIFF: ([+-]) (.+)$/;

test('SV1 — every committed fixture: the shared rule reproduces the fact sheet\'s headline, polarity, driver and levels (E28)', () => {
  const dirs = readdirSync(FIX).filter((n) => statSync(join(FIX, n)).isDirectory())
    .filter((n) => existsSync(join(FIX, n, 'golden-sidecar.json')) && existsSync(join(FIX, n, 'golden-facts.txt')));
  let swept = 0;
  const texts = new Set();
  let tails = 0, walls = 0;
  for (const name of dirs) {
    const facts = readFileSync(join(FIX, name, 'golden-facts.txt'), 'utf8').split('\n');
    const diffLine = facts.find((l) => l.startsWith('HEADLINE_DIFF: '));
    const basisLine = facts.find((l) => l.startsWith('HEADLINE_BASIS: '));
    if (!diffLine || !basisLine) continue; // a MISSING / SCHEMA_MISMATCH sheet has no headline
    const d = DIFF.exec(diffLine);
    const b = BASIS.exec(basisLine);
    assert.ok(d && b, `${name}: unparseable headline lines:\n${diffLine}\n${basisLine}`);
    const snap = JSON.parse(readFileSync(join(FIX, name, 'golden-sidecar.json'), 'utf8'));
    const v = V(snap);
    assert.equal(v.polarity, d[1], `${name}: polarity`);
    assert.equal(v.text, d[2], `${name}: headline text`);
    assert.equal(v.driver, b[1], `${name}: driver`);
    assert.equal(v.qLevel, Number(b[3]), `${name}: quality level`);
    assert.equal(v.cLevel, Number(b[5]), `${name}: cost level`);
    assert.equal(v.wLevel, b[6] ? Number(b[7]) : 0, `${name}: wall level`);
    if (b[6]) assert.equal(v.wallState, b[6], `${name}: wall state`);
    assert.equal(v.level, Math.max(v.qLevel, v.cLevel, v.wLevel), `${name}: level is the max of the three`);
    swept++;
    texts.add(d[2].split(' · ')[0]);
    if (d[2].includes(' · sub-agents are ')) tails++;
    if (b[6]) walls++;
  }
  assert.ok(swept >= 20, `vacuity guard: ${swept} fact sheets swept`);
  for (const t of ['Plenty of room', 'Getting deeper', 'Wind down soon', 'Time to hand over']) {
    assert.ok(texts.has(t), `the sweep covers the headline "${t}"`);
  }
  assert.ok(tails > 0, 'the sweep covers a sub-agent tail');
  assert.ok(walls > 0, 'the sweep covers a wall reading');
});

// ── the boundaries ───────────────────────────────────────────────────────────────────────────────
test('SV2 — the cost ladder: below FINE plenty, FINE to STEEP wind down, at STEEP hand over; a missing forecast is calm', () => {
  const rows = [
    [null, 0, 'Plenty of room', '+'],
    [0.2799, 0, 'Plenty of room', '+'],
    [0.28, 2, 'Wind down soon', '-'],
    [0.4499, 2, 'Wind down soon', '-'],
    [0.45, 3, 'Time to hand over', '-'],
    [5, 3, 'Time to hand over', '-'],
  ];
  for (const [next, cLevel, text, pol] of rows) {
    const v = V(base({ nextLegUsd: next }));
    assert.equal(v.cLevel, cLevel, `next ${next}: cost level`);
    assert.equal(v.text, text, `next ${next}: headline`);
    assert.equal(v.polarity, pol, `next ${next}: polarity`);
    if (cLevel > 0) assert.equal(v.driver, 'cost', `next ${next}: cost alone drives`);
  }
});

test('SV3 — quality: the rot state and the fill band, the higher wins; yellow is "Getting deeper", still positive', () => {
  const rows = [
    [{ ctxAbsState: 'pristine' }, 0], [{ ctxAbsState: 'green' }, 0], [{ ctxAbsState: 'yellow' }, 1],
    [{ ctxAbsState: 'orange' }, 2], [{ ctxAbsState: 'red' }, 3], [{ ctxAbsState: 'something-new' }, 0],
    [{ fillPct: null }, 0], [{ fillPct: 49.9 }, 0], [{ fillPct: 50 }, 2], [{ fillPct: 69.9 }, 2], [{ fillPct: 70 }, 3],
    [{ ctxAbsState: 'yellow', fillPct: 55 }, 2], [{ ctxAbsState: 'red', fillPct: 10 }, 3],
  ];
  for (const [over, q] of rows) {
    const v = V(base(over));
    assert.equal(v.qLevel, q, `${JSON.stringify(over)}: quality level`);
    if (q > 0) assert.equal(v.driver, 'quality', `${JSON.stringify(over)}: quality alone drives`);
  }
  const y = V(base({ ctxAbsState: 'yellow' }));
  assert.equal(y.text, 'Getting deeper');
  assert.equal(y.polarity, '+', 'level 1 is still a positive headline');
  assert.equal(V(base()).driver, 'both', 'a tie at zero reads both');
  assert.equal(V(base({ ctxAbsState: 'orange', nextLegUsd: 0.30 })).driver, 'both', 'a tie at two reads both');
});

test('SV4 — the wall: near within 10% of the window holds the headline at Wind down soon; at or past it is Time to hand over', () => {
  const W = 1000000;
  const rows = [
    [W * 0.10 + 1, 'clear', 0, 'Plenty of room'],
    [W * 0.10, 'near', 2, 'Wind down soon'],
    [1, 'near', 2, 'Wind down soon'],
    [0, 'at', 3, 'Time to hand over'],
    [-5000, 'past', 3, 'Time to hand over'],
  ];
  for (const [toCompact, state, w, text] of rows) {
    const v = V(base({ toCompact, windowSize: W }));
    assert.equal(v.wallState, state, `toCompact ${toCompact}: wall state`);
    assert.equal(v.wLevel, w, `toCompact ${toCompact}: wall level`);
    assert.equal(v.text, text, `toCompact ${toCompact}: headline`);
    if (w > 0) assert.equal(v.driver, 'wall', `toCompact ${toCompact}: the wall alone raised it`);
  }
  // A wall that only ties another axis does not take the driver.
  const tie = V(base({ toCompact: 1, nextLegUsd: 0.30 }));
  assert.equal(tie.wLevel, 2);
  assert.equal(tie.driver, 'cost', 'the wall names itself only when it alone raised the level');
});

test('SV5 — no wall to read: auto-compact off, or the distance or the window unknown (the /f-stats unknown-window case, E20)', () => {
  for (const over of [
    { autoCompactOff: true, toCompact: 0 },
    { toCompact: null },
    { toCompact: undefined },
    { windowSize: null, toCompact: 0 },
    { windowSize: 0, toCompact: 0 },
  ]) {
    const v = V(base(over));
    assert.equal(v.wallState, null, `${JSON.stringify(over)}: no wall state`);
    assert.equal(v.wLevel, 0, `${JSON.stringify(over)}: wall level 0`);
  }
  // The table's unknown-window snapshot: no fill, no distance, no window. The verdict still reads.
  const v = V(base({ fillPct: null, toCompact: null, windowSize: null }));
  assert.equal(v.text, 'Plenty of room');
});

test('SV6 — the sub-agent tail: under a third of the run\'s spend no tail; from a third on, the tail names the share', () => {
  const MID = '·';
  assert.equal(V(base({ nAgents: 2, agentsUsd: 3.3, costUsd: 10 })).text, 'Plenty of room', '33% is under a third');
  assert.equal(V(base({ nAgents: 2, agentsUsd: 3.4, costUsd: 10 })).text, `Plenty of room ${MID} sub-agents are 34% of spend`);
  assert.equal(V(base({ nAgents: 3, agentsUsd: 4.1, costUsd: 10, nextLegUsd: 0.30 })).text, `Wind down soon ${MID} sub-agents are 41% of spend`,
    'the spec\'s own example');
  assert.equal(V(base({ nAgents: 1, agentsUsd: 6, costUsd: 10 })).text, `Plenty of room ${MID} sub-agents are 60% of spend`, 'at or above half: tail too');
  assert.equal(V(base({ nAgents: 0, agentsUsd: 6, costUsd: 10 })).text, 'Plenty of room', 'no agents → no tail');
  assert.equal(V(base({ nAgents: 2, agentsUsd: null, costUsd: 10 })).text, 'Plenty of room', 'no agent dollars → no tail');
  assert.equal(V(base({ nAgents: 2, agentsUsd: 3, costUsd: 0 })).text, 'Plenty of room', 'no spend → no share');
  // The run's spend excludes an amount carried from earlier runs.
  assert.equal(V(base({ nAgents: 2, agentsUsd: 3, costUsd: 10, runStartCostUsd: 4 })).text,
    `Plenty of room ${MID} sub-agents are 50% of spend`, 'share of the run (10 − 4), not of the whole total');
  // The tail never changes the level.
  assert.equal(V(base({ nAgents: 2, agentsUsd: 9, costUsd: 10 })).level, 0);
});

test('SV7 — pure: no file system, no process, no environment, no clock', () => {
  const src = readFileSync(join(REPO, 'home', 'session-verdict.mjs'), 'utf8')
    .split('\n').filter((l) => !/^\s*\/\//.test(l)).join('\n');
  for (const re of [/node:fs/, /node:child_process/, /process\.env/, /Date\.now/, /nowEpoch/, /readFileSync|writeFileSync/]) {
    assert.ok(!re.test(src), `session-verdict.mjs must be pure: found ${re}`);
  }
  // The same input → the same output, and the input is not mutated.
  const snap = base({ ctxAbsState: 'orange', nAgents: 2, agentsUsd: 4, costUsd: 10 });
  const copy = structuredClone(snap);
  assert.deepEqual(V(snap), V(snap));
  assert.deepEqual(snap, copy, 'the snapshot is not mutated');
});

test('SV8 — one rule: handover-facts.mjs and statusline.mjs import it, and the floors live only in session-verdict.mjs', () => {
  const hf = readFileSync(join(REPO, 'home', 'handover-facts.mjs'), 'utf8');
  const sl = readFileSync(join(REPO, 'home', 'statusline.mjs'), 'utf8');
  assert.match(hf, /from\s+['"]\.\/session-verdict\.mjs['"]/, 'handover-facts.mjs imports the shared rule');
  assert.match(sl, /from\s+['"]\.\/session-verdict\.mjs['"]/, 'statusline.mjs imports the shared rule (Verdict row)');
  for (const [name, src] of [['handover-facts.mjs', hf], ['statusline.mjs', sl]]) {
    assert.ok(!/\bconst\s+COST_FLOOR_(FINE|STEEP)\s*=/.test(src), `${name} must not keep its own copy of a cost floor`);
    assert.ok(!/\bconst\s+NEAR_WALL_LEAD\s*=/.test(src), `${name} must not keep its own copy of NEAR_WALL_LEAD`);
    assert.ok(!/\['Plenty of room', 'Getting deeper', 'Wind down soon', 'Time to hand over'\]/.test(src),
      `${name} must not keep its own copy of the headline wording`);
  }
});
