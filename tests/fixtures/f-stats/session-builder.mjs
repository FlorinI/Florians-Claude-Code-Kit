// session-builder.mjs — synthetic Claude Code sessions for the /f-stats suites (sprint 261203-f-stats).
//
// NOT a test file: `node --test` picks up `*.test.mjs` only. Imported by tests/f-stats.test.mjs and
// tests/statusline-table.test.mjs.
//
// SYNTHETIC BY CONSTRUCTION. No line here was reduced from a real transcript: every id, prompt, path
// and token count is invented, and the shapes are the ones the readers actually parse (a user line
// carries `cwd` / `version` / `timestamp`; an assistant line carries `message.{id, model, usage}` and
// repeats once per content block with identical usage, as a main transcript does; a sub-agent line
// repeats with PROGRESSIVE output_tokens, as an agent transcript does; a `custom-title` record names
// the session). So the suites exercise the real parsing rules with no private content to leak.
//
// THE PRICE ARITHMETIC IS CHOSEN TO BE EXACT. The default main model is `claude-opus-4-8` (list
// input $5 per million, cache read 0.10x, output 5x): a leg with 100,000 cache-read tokens and 2,000
// output tokens is 10,000 + 10,000 = 20,000 units, which is $0.10 at list price.

import { mkdirSync, writeFileSync, mkdtempSync, rmSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { tmpdir, homedir } from 'node:os';

// A fixed, valid, synthetic session id (session-title.mjs's id rule: [A-Za-z0-9._-]+).
export const SID = '5e55a0f1-7a11-4b1e-9c0d-00000000f5a7';
// The project folder name under <config home>/projects/. Any name works: findTranscript scans every
// folder for `<sid>.jsonl` and never re-derives Claude Code's munging.
export const PROJECT_FOLDER = '-sandbox-project';
// The frozen clock every row uses (CLAUDE_SL_NOW_EPOCH). 2026-11-30T12:00:00Z.
export const NOW = 1796040000;

export const iso = (epochSec) => new Date(epochSec * 1000).toISOString();

// ── one main-transcript leg ──────────────────────────────────────────────────────────────────────
// `blocks` content blocks → that many lines with the same message.id and byte-identical usage (the
// main transcript's dedup is first-wins on message.id).
function assistantLines({ id, model, inT = 0, cw = 0, cr = 0, out = 0, speed = 'standard', ts, blocks = 2, cwd, version, sid }) {
  const usage = {
    input_tokens: inT,
    cache_creation_input_tokens: cw,
    cache_read_input_tokens: cr,
    output_tokens: out,
    service_tier: 'standard',
    speed,
  };
  if (cw > 0) usage.cache_creation = { ephemeral_5m_input_tokens: cw, ephemeral_1h_input_tokens: 0 };
  const lines = [];
  for (let b = 0; b < blocks; b++) {
    const line = {
      type: 'assistant',
      sessionId: sid,
      uuid: `${id}-b${b}`,
      timestamp: iso(ts),
      message: {
        id,
        type: 'message',
        role: 'assistant',
        model,
        content: [{ type: 'text', text: `synthetic reply block ${b}` }],
        usage,
      },
    };
    if (cwd !== undefined) line.cwd = cwd;
    if (version !== undefined) line.version = version;
    lines.push(line);
  }
  return lines;
}

function userLine({ ts, text, cwd, version, sid, n }) {
  const line = {
    type: 'user',
    sessionId: sid,
    uuid: `u-${n}`,
    timestamp: iso(ts),
    origin: { kind: 'human' },
    message: { role: 'user', content: text },
  };
  if (cwd !== undefined) line.cwd = cwd;
  if (version !== undefined) line.version = version;
  return line;
}

// ── the main transcript ──────────────────────────────────────────────────────────────────────────
// spec:
//   sid, legs: [{ model?, inT?, cw?, cr?, out?, speed? }], model (default per leg),
//   cwdFor(i) / versionFor(i): what the i-th turn's lines carry (undefined = the key is absent),
//   titles: custom-title strings appended in order (the LAST is the session name),
//   tail: raw extra line objects appended at the very end (e.g. a <synthetic> placeholder leg),
//   endEpoch: the newest leg's timestamp (default NOW - 60), gapSec between legs (default 30).
export function mainTranscriptLines(spec) {
  const {
    sid = SID, legs, model = 'claude-opus-4-8', cwdFor = () => undefined, versionFor = () => undefined,
    titles = [], tail = [], endEpoch = NOW - 60, gapSec = 30,
  } = spec;
  const out = [];
  const n = legs.length;
  legs.forEach((leg, i) => {
    const ts = endEpoch - (n - 1 - i) * gapSec;
    const cwd = cwdFor(i);
    const version = versionFor(i);
    out.push(userLine({ ts: ts - 5, text: `synthetic prompt ${i + 1}`, cwd, version, sid, n: i + 1 }));
    out.push(...assistantLines({
      id: `msg_synthetic_${String(i + 1).padStart(3, '0')}`,
      model: leg.model ?? model,
      inT: leg.inT ?? 0, cw: leg.cw ?? 0, cr: leg.cr ?? 0, out: leg.out ?? 0,
      speed: leg.speed ?? 'standard',
      ts, cwd, version, sid,
    }));
  });
  for (const t of titles) out.push({ type: 'custom-title', customTitle: t, sessionId: sid });
  out.push(...tail);
  return out;
}

// A zero-usage `<synthetic>` placeholder line: never a leg (isSyntheticLeg), so it must never be the
// "newest leg" the payload reads its model, context or speed from.
export function syntheticPlaceholder(ts = NOW - 30, sid = SID) {
  return {
    type: 'assistant', sessionId: sid, uuid: 'synthetic-placeholder', timestamp: iso(ts),
    message: {
      id: 'msg_synthetic_placeholder', type: 'message', role: 'assistant', model: '<synthetic>',
      content: [{ type: 'text', text: 'No response requested.' }],
      usage: { input_tokens: 0, cache_creation_input_tokens: 0, cache_read_input_tokens: 0, output_tokens: 0 },
    },
  };
}

// ── one sub-agent transcript ─────────────────────────────────────────────────────────────────────
// Each leg is written as TWO lines with the same id: a partial (output_tokens 1) then the final
// figure — the progressive shape the agent scan folds max-wins.
export function agentTranscriptLines({ prompt, model = 'claude-opus-4-8', legs, endEpoch = NOW - 90, gapSec = 10, tag }) {
  const out = [{
    type: 'user', isSidechain: true, timestamp: iso(endEpoch - legs.length * gapSec - 5),
    message: { role: 'user', content: prompt },
  }];
  legs.forEach((leg, i) => {
    const ts = endEpoch - (legs.length - 1 - i) * gapSec;
    const id = `msg_agent_${tag}_${i + 1}`;
    const base = {
      input_tokens: leg.inT ?? 0,
      cache_creation_input_tokens: leg.cw ?? 0,
      cache_read_input_tokens: leg.cr ?? 0,
      service_tier: 'standard',
    };
    for (const o of [1, leg.out ?? 0]) {
      out.push({
        type: 'assistant', isSidechain: true, timestamp: iso(ts),
        message: { id, type: 'message', role: 'assistant', model, content: [{ type: 'text', text: 'agent step' }], usage: { ...base, output_tokens: o } },
      });
    }
  });
  return out;
}

export const toJsonl = (lines) => lines.map((l) => JSON.stringify(l)).join('\n') + '\n';

// ── writing a session into a config home ─────────────────────────────────────────────────────────
// <configHome>/projects/<folder>/<sid>.jsonl, and each agent at
// <configHome>/projects/<folder>/<sid>/subagents/agent-<tag>.jsonl (where the status line looks).
export function writeSession(configHome, { sid = SID, folder = PROJECT_FOLDER, lines, agents = [] }) {
  const dir = join(configHome, 'projects', folder);
  mkdirSync(dir, { recursive: true });
  const transcriptPath = join(dir, `${sid}.jsonl`);
  writeFileSync(transcriptPath, toJsonl(lines), 'utf8');
  if (agents.length) {
    const sub = join(dir, sid, 'subagents');
    mkdirSync(sub, { recursive: true });
    for (const a of agents) writeFileSync(join(sub, `agent-${a.tag}.jsonl`), toJsonl(agentTranscriptLines(a)), 'utf8');
  }
  return transcriptPath;
}

// ── named session shapes ─────────────────────────────────────────────────────────────────────────
// A plain $0.10 leg (100,000 read + 2,000 output on Opus 4.8).
export const PLAIN_LEG = { cr: 100000, out: 2000 };

// The "everything known" session (E1, E12): 12 legs on Opus 4.8; leg 10 generated 42k output
// ($1.10, more than three times the median); leg 12 is $0.12; context on the newest leg 100,000.
// No figure sits on a rounding tie: leg 10 and leg 9 share a trend bucket whose average is $0.60, so
// the table and the terminal line round it the same way whatever the last bit of the price.
// `agents` sub-agents of 4 legs each (10,000 input + 1,000 output = 15,000 units = $0.075 a leg).
export function fullSessionSpec({ cwd, version = '2.1.209', agents = 2, title = 'Synthetic session title' } = {}) {
  const legs = [];
  for (let i = 1; i <= 12; i++) {
    if (i === 10) legs.push({ cr: 100000, out: 42000 });
    else if (i === 12) legs.push({ cr: 100000, out: 2800 });
    else legs.push({ ...PLAIN_LEG });
  }
  const agentSpecs = [];
  for (let a = 1; a <= agents; a++) {
    agentSpecs.push({
      tag: `a${a}synthetic`,
      prompt: `Synthetic sub-agent task number ${a}: count the widgets in the sample folder.`,
      legs: [1, 2, 3, 4].map(() => ({ inT: 10000, out: 1000 })),
    });
  }
  return {
    lines: mainTranscriptLines({
      legs,
      cwdFor: () => cwd,
      versionFor: () => version,
      titles: [title],
    }),
    agents: agentSpecs,
  };
}

// ── sandbox guard ────────────────────────────────────────────────────────────────────────────────
// Every directory these suites write to is created under os.tmpdir() and is never the user's own
// config home. A row that resolved to the real home would read a real login and write a real quota
// file, which no test may do.
export function assertSandbox(dir) {
  const abs = resolve(dir).toLowerCase();
  if (!abs.startsWith(resolve(tmpdir()).toLowerCase())) throw new Error(`sandbox ${dir} is not under os.tmpdir()`);
  if (abs === resolve(join(homedir(), '.claude')).toLowerCase()) throw new Error(`sandbox ${dir} IS the live config home`);
  return dir;
}

// A sandbox root: <tmp>/fstats-XXXX/{ profile/, profile/.claude/ (the config home), proj/ (the
// session's cwd), elsewhere/ (the script's own working directory) }.
export function mkSandbox(prefix = 'fstats-') {
  const root = assertSandbox(mkdtempSync(join(tmpdir(), prefix)));
  const profile = join(root, 'profile');
  const home = join(profile, '.claude');
  const proj = join(root, 'proj');
  const elsewhere = join(root, 'elsewhere');
  for (const d of [home, proj, elsewhere]) mkdirSync(d, { recursive: true });
  return { root, profile, home, proj, elsewhere, cleanup: () => rmSync(root, { recursive: true, force: true }) };
}

// Fake credentials. The token literal is distinctive so a search for it is a real search; it is NOT
// shaped like a real key (no real-key prefix), so no secret scanner mistakes it for one.
let tokenSeq = 0;
export function fakeToken(label = 'row') {
  tokenSeq += 1;
  return `fake-oauth-token-${label}-${tokenSeq}-ZZQX9`;
}
export function credentialsBody(token) {
  return `${JSON.stringify({
    claudeAiOauth: { accessToken: token, refreshToken: 'fake-refresh-never-used', expiresAt: 1999999999000 },
  }, null, 2)}\n`;
}
