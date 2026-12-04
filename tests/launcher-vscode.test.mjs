import { test } from 'node:test';
import assert from 'node:assert/strict';
import { writeFileSync, readFileSync, mkdirSync, mkdtempSync, rmSync, chmodSync, existsSync, realpathSync, readdirSync } from 'node:fs';
import { join, dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { tmpdir } from 'node:os';
import { spawnSync, spawn as spawnChild } from 'node:child_process';

// launcher-vscode (rows H1–H6) — the cc launcher's VS Code co-launch, exercised through the
// CC_LAUNCH_DRYRUN seam: the launcher prints its full plan (VS Code action/target/spawnOpts +
// the claude argv) as one JSON line and spawns NOTHING. The dry-run shares the REAL spawnOpts
// and argv objects with the live path, so asserting the plan asserts the launch. PATH is pinned
// to a shim dir so neither a real `code` nor a real `claude` can leak in; the shims are inert
// files that only need to exist for the launcher's PATH resolver.

const here = dirname(fileURLToPath(import.meta.url));
const launcher = join(here, '..', 'home', 'claude-launch.mjs');

// Shim dir with a fake `claude` (default) and optionally a fake `code` — both POSIX and .cmd forms.
// `withClaude: false` builds a `code`-only PATH (P9: pair mode must not need `claude`).
function makeShims({ withCode, withClaude = true }) {
  const d = mkdtempSync(join(tmpdir(), 'ccl-shim-'));
  const names = [...(withClaude ? ['claude'] : []), ...(withCode ? ['code'] : [])];
  for (const n of names) {
    writeFileSync(join(d, n + '.cmd'), '@echo off\r\nexit /b 0\r\n', 'utf8');
    writeFileSync(join(d, n), '#!/bin/sh\nexit 0\n', 'utf8');
    try { chmodSync(join(d, n), 0o755); } catch {}
  }
  return d;
}

// ccVscode: a string sets CC_VSCODE to that value; null leaves it UNSET in the child env.
// ccVscodeTile: same convention for CC_VSCODE_TILE (the default-on tiling switch).
// args:     extra argv handed to the launcher (the launcher-owned flags, a user prompt, …).
// identity: written to <proj>/.desk/session-identity.json so name/color are deterministic.
// dryRun:   false runs WITHOUT the dry-run seam — for the --print-title / --print-tabcolor
//           early exits, which return raw text (not JSON) and must fire before any side effect.
// wtSession: sets WT_SESSION so the Windows-Terminal tab-color escape is non-empty.
// env:      extra vars added to the child environment — the ONLY way anything reaches the launcher's
//           env, since the child env below is built from scratch rather than inherited. Every case
//           that cares about an ambient var (a poisoned CC_TITLE_* pair, say) states it here, so no
//           result depends on the shell the suite happens to run in.
// USERPROFILE/HOME are pinned to the throwaway project dir so `~` expansion is deterministic and
// the launcher can never resolve a path in the real home.
function runLauncher({
  workspaces = [], withCode = true, withClaude = true, ccVscode = '1', ccVscodeTile = null,
  args = [], identity = null, dryRun = true, wtSession = null, env: extraEnv = {},
}) {
  const proj = mkdtempSync(join(tmpdir(), 'ccl-proj-'));
  const shims = makeShims({ withCode, withClaude });
  try {
    for (const w of workspaces) writeFileSync(join(proj, w), '{}', 'utf8');
    if (identity) {
      mkdirSync(join(proj, '.desk'), { recursive: true });
      writeFileSync(join(proj, '.desk', 'session-identity.json'), JSON.stringify(identity), 'utf8');
    }
    const env = {
      PATH: shims,
      PATHEXT: '.COM;.EXE;.BAT;.CMD',
      USERPROFILE: proj, HOME: proj,
      ...(dryRun ? { CC_LAUNCH_DRYRUN: '1' } : {}),
      ...(wtSession === null ? {} : { WT_SESSION: wtSession }),
      ...(ccVscode === null ? {} : { CC_VSCODE: ccVscode }),
      ...(ccVscodeTile === null ? {} : { CC_VSCODE_TILE: ccVscodeTile }),
      ...(process.platform === 'win32' ? { SystemRoot: process.env.SystemRoot, ComSpec: process.env.ComSpec } : {}),
      TEMP: process.env.TEMP, TMP: process.env.TMP,
      ...extraEnv,
    };
    const res = spawnSync(process.execPath, [launcher, ...args], { cwd: proj, env, encoding: 'utf8' });
    const plan = (dryRun && res.stdout.trim()) ? JSON.parse(res.stdout.trim().split('\n').pop()) : null;
    return { res, plan, proj };
  } finally {
    rmTree(proj);
    rmTree(shims);
  }
}

// A cleanup that survives a detached shim still holding the directory. On a LIVE (non-dry-run) pair
// run the launcher spawns the `code` shim DETACHED and unrefs it, and that shim's own cmd.exe keeps
// the project directory as its cwd for a moment after the launcher has exited — so a bare rmSync
// throws EBUSY and fails a row over a Windows file-locking artifact of the harness rather than over
// anything asserted. `rmSync`'s own maxRetries does not cover this case on Windows; a spin does.
// It never masks a real failure: after the budget the last error is thrown.
function rmTree(dir) {
  const deadline = Date.now() + 5000;
  for (;;) {
    try { rmSync(dir, { recursive: true, force: true }); return; } catch (e) {
      if (Date.now() > deadline) throw e;
      const until = Date.now() + 50;
      while (Date.now() < until) { /* the harness has no async seam here — a short spin */ }
    }
  }
}

test('H1 — exactly one .code-workspace: VS Code opens the workspace file, detached', () => {
  const { res, plan } = runLauncher({ workspaces: ['proj.code-workspace'] });
  assert.equal(res.status, 0);
  assert.equal(plan.vscode.action, 'workspace');
  assert.equal(plan.vscode.target, 'proj.code-workspace');
  assert.equal(plan.vscode.spawnOpts.detached, true);
  assert.equal(plan.vscode.spawnOpts.stdio, 'ignore');
  assert.equal(plan.vscode.spawnOpts.unref, true);
  assert.ok(Array.isArray(plan.claude.argv) && plan.claude.argv.length > 0, 'claude still launches');
});

test('H2 — no .code-workspace: falls back to opening the folder', () => {
  const { plan } = runLauncher({ workspaces: [] });
  assert.equal(plan.vscode.action, 'folder');
  assert.equal(plan.vscode.target, '.');
});

test('H3 — two .code-workspace files: never guesses, opens the folder', () => {
  const { plan } = runLauncher({ workspaces: ['a.code-workspace', 'b.code-workspace'] });
  assert.equal(plan.vscode.action, 'folder');
  assert.equal(plan.vscode.target, '.');
});

test('H4 — `code` missing from PATH: silent skip, claude launch untouched', () => {
  const { res, plan } = runLauncher({ workspaces: ['proj.code-workspace'], withCode: false });
  assert.equal(res.status, 0);
  assert.equal(plan.vscode.action, 'skip-no-cli');
  assert.equal(res.stderr, '', 'no error output');
  assert.ok(plan.claude.argv.length > 0, 'claude still launches');
});

test('H5 — CC_VSCODE unset (public-kit default): no VS Code launch at all', () => {
  const { plan } = runLauncher({ workspaces: ['proj.code-workspace'], ccVscode: null });
  assert.equal(plan.vscode.action, 'off');
  assert.equal(plan.vscode.target, null);
});

test('H5 — CC_VSCODE=0 is falsy under CC’s env-truthiness parse', () => {
  const { plan } = runLauncher({ workspaces: [], ccVscode: '0' });
  assert.equal(plan.vscode.action, 'off');
});

test('H6 — never blocking: single fire-and-forget spawn site (detached + unref, no wait)', () => {
  // Behavioural half: the plan's spawnOpts (shared with the live path) are fire-and-forget.
  const { plan } = runLauncher({ workspaces: [] });
  assert.equal(plan.vscode.spawnOpts.detached, true);
  assert.equal(plan.vscode.spawnOpts.unref, true);
  // Structural half: exactly one VS Code spawn site, async spawn + immediate unref — the claude
  // launch can never wait on it, even when `code` hangs.
  const src = readFileSync(launcher, 'utf8');
  assert.match(src, /spawn\(vsExe, vsArgs, VS_SPAWN_OPTS\)\.unref\(\);/);
  assert.equal((src.match(/VS_SPAWN_OPTS\)/g) || []).length, 1, 'one spawn site shares the asserted opts');
});

// --- window tiling (Windows side-by-side), asserted through the same dry-run seam ----------------
// tile.enabled is computed purely from platform + env + vsPlan, so it is deterministic and spawns
// nothing. The enabled/reason split is platform-dependent, so enabled-true assertions are win32-only
// while the reason/field checks that don't depend on win32 run on every OS.
const IS_WIN = process.platform === 'win32';

test('T1 — win32 + CC_VSCODE=1 + a workspace: tiling on, terminal-left/50-50, workspace projectMatch', () => {
  const { plan } = runLauncher({ workspaces: ['proj.code-workspace'] });
  assert.ok(plan.tile, 'tile block always present in the plan');
  assert.equal(plan.tile.side, 'terminal-left');
  assert.equal(plan.tile.ratio, 0.5);
  assert.equal(plan.tile.captureMethod, 'foreground-sync');
  assert.equal(plan.tile.snapGroup, true, 'tiler forms a real snap group, not a bare reposition');
  assert.equal(plan.tile.projectMatch, 'proj', 'workspace base without the .code-workspace extension');
  assert.equal(typeof plan.tile.titleMatch, 'string');
  if (IS_WIN) { assert.equal(plan.tile.enabled, true); assert.equal(plan.tile.reason, 'on'); }
  else { assert.equal(plan.tile.enabled, false); assert.equal(plan.tile.reason, 'not-win32'); }
});

test('T2 — CC_VSCODE unset: tiling off with reason vscode-off (any OS)', () => {
  const { plan } = runLauncher({ workspaces: ['proj.code-workspace'], ccVscode: null });
  assert.equal(plan.tile.enabled, false);
  assert.equal(plan.tile.reason, 'vscode-off');
});

test('T3 — win32 + CC_VSCODE_TILE=off: VS Code still opens, tiling disabled by flag', () => {
  const { plan } = runLauncher({ workspaces: [], ccVscodeTile: 'off' });
  assert.equal(plan.vscode.action, 'folder', 'VS Code co-launch is unaffected by the tile flag');
  assert.equal(plan.tile.enabled, false);
  assert.equal(plan.tile.reason, IS_WIN ? 'disabled-flag' : 'not-win32');
});

test('T4 — win32 + `code` missing: tiling gated off (vscode-no-cli)', () => {
  const { plan } = runLauncher({ workspaces: ['proj.code-workspace'], withCode: false });
  assert.equal(plan.tile.enabled, false);
  assert.equal(plan.tile.reason, IS_WIN ? 'vscode-no-cli' : 'not-win32');
});

test('T5 — CC_VSCODE_TILE truthy/falsy variants parse as a default-on flag (win32)', { skip: !IS_WIN }, () => {
  for (const v of ['1', 'on', 'true', 'yes']) {
    assert.equal(runLauncher({ workspaces: [], ccVscodeTile: v }).plan.tile.enabled, true, `${v} → on`);
  }
  for (const v of ['0', 'off', 'false', 'no']) {
    assert.equal(runLauncher({ workspaces: [], ccVscodeTile: v }).plan.tile.enabled, false, `${v} → off`);
  }
});

// --- snap-group gesture + exit re-title (structural, OS-independent) ------------------------------
// These assert the launcher SOURCE, not runtime behaviour: the snap gesture and the exit re-title
// only fire on a live win32 launch (no dry-run seam), so they're verified by shape, like H6.

test('T6 — the tiler forms a snap group VS-Code-right-first then terminal-left (focus ends on terminal)', () => {
  const src = readFileSync(launcher, 'utf8');
  // The gesture is driven by simulated Win+arrow (keybd_event) — no snap-group API exists.
  assert.match(src, /keybd_event/, 'drives the snap gesture via keybd_event');
  // Order matters: VS Code (Win+Right, 0x27) must be snapped BEFORE the terminal (Win+Left, 0x25),
  // so the last-snapped window (terminal) keeps focus.
  const right = src.indexOf('SnapKey 0x27');
  const left = src.indexOf('SnapKey 0x25');
  assert.ok(right > 0 && left > 0, 'both snap directions present');
  assert.ok(right < left, 'VS Code snaps right first, terminal snaps left second');
  // ONE SITE EACH, counted — added 2026-09-09. Order alone is not enough: the pair-mode work inserts
  // a guarded Esc between and after the two snaps, and the obvious wrong way to make a snap "take"
  // is to send the gesture twice. A second `SnapKey 0x27` after the terminal's snap re-raises the
  // picker over the half that was just filled and leaves focus on VS Code, which is the arrangement
  // acceptance example A1 forbids — and the old index comparison was still green against it.
  assert.equal((src.match(/SnapKey 0x27/g) || []).length, 1,
    'exactly one SnapKey 0x27 site — the gesture is driven once per window, and a pair-only second one is a different arrangement, not a retry');
  assert.equal((src.match(/SnapKey 0x25/g) || []).length, 1,
    'exactly one SnapKey 0x25 site, for the same reason');
  // Foreground lock must be lifted for a background process to focus each window before snapping.
  assert.match(src, /SPI_SETFOREGROUNDLOCKTIMEOUT|0x2001/, 'zeroes the foreground lock timeout');
  assert.match(src, /AttachThreadInput/, 'attaches to the foreground input queue to steal focus');
});

test('T7 — the launcher re-asserts the tab title after Claude Code exits (name persists on the prompt)', () => {
  const src = readFileSync(launcher, 'utf8');
  // The OSC 2 re-emit must live AFTER the claude spawn, not only before it. Re-pinned 2026-10-08
  // (title/log/Chrome sprint, item 1, spec steps 1 and 4): the launch is an asynchronous `spawn`, and
  // the exit write sits in the exit handler and carries the exit title (the session's final name when
  // it was renamed, else the launch title).
  const spawnAt = src.indexOf('spawn(claudeArgv[0]');
  const lastOsc = src.lastIndexOf('ESC}]2;${exitTitle}');
  assert.ok(spawnAt > 0 && lastOsc > spawnAt, 'an OSC 2 write of the exit title follows the claude spawn');
});

// --- launcher-owned flags (rows L1–L18) -----------------------------------------------------------
// The four self-consumed flags — --config-dir / --title-prefix / --title-suffix / --no-vscode —
// asserted through the same dry-run seam. Two properties carry the whole feature and each has a
// dedicated row: a self-consumed flag NEVER reaches the claude argv (L3/L5/L10), and the marker
// reaches EVERY title consumer from one computation (L2). Values here are deliberately generic —
// this file ships in the public kit, so it carries no caller's naming policy.

const IDENT = { name: 'projx', color: 'purple' };

// The unmarked title for a given fixture, taken from the launcher itself: the repo/branch part is
// environment-dependent, so every marker assertion is expressed relative to this baseline rather
// than against a hardcoded string that would be wrong on someone else's checkout.
function coreTitle(extra = {}) {
  return runLauncher({ workspaces: [], identity: IDENT, ...extra }).plan.launch.title;
}

test('L1 — no launcher flags: the launch block is inert and the child env gains nothing but cleared markers and the launch name', () => {
  const { res, plan } = runLauncher({ workspaces: [], identity: IDENT });
  assert.equal(res.status, 0);
  assert.equal(plan.launch.configDir, null);
  assert.equal(plan.launch.titlePrefix, '');
  assert.equal(plan.launch.titleSuffix, '');
  assert.equal(plan.launch.noVsCode, false);
  assert.deepEqual(plan.claude.envDelta, { CC_TITLE_PREFIX: '', CC_TITLE_SUFFIX: '', CC_LAUNCH_NAME: plan.launch.title },
    'the markers are cleared (every launch owns them), the launch name is recorded; no CLAUDE_CONFIG_DIR, nothing else added');
  assert.equal(plan.launch.title, plan.tile.titleMatch);
});

test('L2 — prefix/suffix compose ONE title that reaches --name and the tiler alike', () => {
  const core = coreTitle();
  const { plan } = runLauncher({ workspaces: [], identity: IDENT, args: ['--title-prefix', 'P', '--title-suffix', '·s'] });
  const marked = `P ${core} ·s`;
  assert.equal(plan.launch.title, marked);
  assert.equal(plan.launch.titlePrefix, 'P');
  assert.equal(plan.launch.titleSuffix, '·s');
  const nameAt = plan.claude.argv.indexOf('--name');
  assert.ok(nameAt > 0, '--name is passed to claude');
  assert.equal(plan.claude.argv[nameAt + 1], marked, 'the MARKED title is what claude is named');
  assert.equal(plan.tile.titleMatch, marked, 'the tiler matches the marked window title');
});

test('L3 — --config-dir sets the child env delta and never leaks into the claude argv', () => {
  const dir = mkdtempSync(join(tmpdir(), 'ccl-cfg-'));
  try {
    const { plan } = runLauncher({ workspaces: [], identity: IDENT, args: ['--config-dir', dir] });
    assert.equal(plan.launch.configDir, resolve(dir));
    assert.deepEqual(plan.claude.envDelta,
      { CLAUDE_CONFIG_DIR: resolve(dir), CC_TITLE_PREFIX: '', CC_TITLE_SUFFIX: '', CC_LAUNCH_NAME: plan.launch.title },
      'the config home plus the always-cleared markers — delta only, never the whole env');
    assert.ok(!plan.claude.argv.includes('--config-dir'), 'flag stripped from the claude argv');
    assert.ok(!plan.claude.argv.includes(dir), 'its VALUE is stripped too (never a stray positional)');
    assert.ok(!plan.claude.argv.includes(resolve(dir)), 'nor the resolved form');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('L4 — --config-dir expands a leading ~ and resolves to an absolute path', () => {
  // Both separators expand the tilde on every platform, but they do NOT converge on the same path.
  // Only Windows treats `\` as a separator; on POSIX it is an ordinary filename character, so `~\alt`
  // legitimately means a file called `\alt` under the home dir. Asserting `~\alt === ~/alt` everywhere
  // is a Windows-centric reading, so the expectation is computed per platform rather than skipped —
  // the tilde expansion itself stays covered on all three CI legs.
  const win = process.platform === 'win32';
  for (const [spec, leaf] of [['~/alt', 'alt'], ['~\\alt', win ? 'alt' : '\\alt']]) {
    const { plan, proj } = runLauncher({ workspaces: [], identity: IDENT, args: ['--config-dir', spec] });
    assert.equal(plan.launch.configDir, resolve(join(proj, leaf)), `${spec} expands against the home dir`);
  }
});

test('L5 — all four flags at once: every effect holds simultaneously', () => {
  const core = coreTitle();
  const dir = mkdtempSync(join(tmpdir(), 'ccl-cfg-'));
  try {
    const { plan } = runLauncher({
      workspaces: ['proj.code-workspace'], identity: IDENT,
      args: ['--config-dir', dir, '--title-prefix', 'P', '--title-suffix', '·s', '--no-vscode'],
    });
    assert.equal(plan.launch.title, `P ${core} ·s`);
    assert.deepEqual(plan.claude.envDelta, {
      CLAUDE_CONFIG_DIR: resolve(dir), CC_TITLE_PREFIX: 'P', CC_TITLE_SUFFIX: '·s', CC_LAUNCH_NAME: plan.launch.title,
    }, 'config-dir + markers + the launch name → all four keys, delta only');
    assert.equal(plan.launch.noVsCode, true);
    assert.equal(plan.vscode.action, 'off');
    assert.equal(plan.tile.enabled, false);
    for (const f of ['--config-dir', '--title-prefix', '--title-suffix', '--no-vscode', 'P', '·s', dir]) {
      assert.ok(!plan.claude.argv.includes(f), `${f} never reaches claude`);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('L6 — --print-title prints the MARKED title and exits before any side effect', () => {
  const core = coreTitle();
  const { res } = runLauncher({
    workspaces: [], identity: IDENT, dryRun: false, wtSession: 'x',
    args: ['--title-prefix', 'P', '--title-suffix', '·s', '--print-title'],
  });
  assert.equal(res.status, 0);
  assert.equal(res.stdout, `P ${core} ·s`, 'exactly the marked title, nothing else');
  assert.ok(!res.stdout.includes('\x1b'), 'the early exit precedes every OSC write');
  assert.equal(res.stderr, '');
});

test('L7 — --print-tabcolor is byte-identical with and without the new flags', () => {
  const bare = runLauncher({ workspaces: [], identity: IDENT, dryRun: false, wtSession: 'x', args: ['--print-tabcolor'] });
  const flagged = runLauncher({
    workspaces: [], identity: IDENT, dryRun: false, wtSession: 'x',
    args: ['--config-dir', tmpdir(), '--title-prefix', 'P', '--title-suffix', '·s', '--no-vscode', '--print-tabcolor'],
  });
  assert.ok(bare.res.stdout.includes('\x1b]4;264;'), 'the WT tab-color escape is actually being produced');
  assert.equal(flagged.res.stdout, bare.res.stdout, 'the tab-color seam is untouched by the new flags');
});

test('L8 — a user prompt is still detected THROUGH the launcher flags (no /color clobber)', () => {
  const dir = tmpdir();
  const { plan } = runLauncher({
    workspaces: [], identity: IDENT,
    args: ['--config-dir', dir, '--title-prefix', 'P', 'do X'],
  });
  assert.ok(plan.claude.argv.includes('do X'), 'the real prompt is forwarded');
  assert.ok(!plan.claude.argv.some((a) => String(a).startsWith('/color')), 'no /color injected over a real prompt');
});

test('L9 — the same flags with NO prompt still self-color', () => {
  const { plan } = runLauncher({
    workspaces: [], identity: IDENT,
    args: ['--config-dir', tmpdir(), '--title-prefix', 'P', '--title-suffix', '·s', '--no-vscode'],
  });
  assert.ok(plan.claude.argv.includes('/color purple'), 'the launcher flags are invisible to the prompt scan');
});

test('L10 — malformed input is inert: a dangling value-flag is stripped, never fatal', () => {
  const { res, plan } = runLauncher({ workspaces: [], identity: IDENT, args: ['--config-dir'] });
  assert.equal(res.status, 0);
  assert.equal(plan.launch.configDir, null);
  assert.deepEqual(plan.claude.envDelta, { CC_TITLE_PREFIX: '', CC_TITLE_SUFFIX: '', CC_LAUNCH_NAME: plan.launch.title },
    'no CLAUDE_CONFIG_DIR from a valueless flag — only the markers every launch clears');
  assert.ok(!plan.claude.argv.includes('--config-dir'), 'still stripped from the claude argv');
  assert.ok(plan.claude.argv.length > 0, 'claude still launches');
});

test('L11 — a non-ASCII title prefix survives the round-trip unchanged', () => {
  const core = coreTitle();
  const glyph = '🧪';
  const { plan } = runLauncher({ workspaces: [], identity: IDENT, args: ['--title-prefix', glyph] });
  assert.equal(plan.launch.titlePrefix, glyph);
  assert.equal(plan.launch.title, `${glyph} ${core}`);
  assert.equal(plan.claude.argv[plan.claude.argv.indexOf('--name') + 1], `${glyph} ${core}`);
});

test('L12 — --no-vscode overrides CC_VSCODE=1: no co-launch, no tiling, claude unaffected', () => {
  const { res, plan } = runLauncher({
    workspaces: ['proj.code-workspace'], identity: IDENT, ccVscode: '1', args: ['--no-vscode'],
  });
  assert.equal(res.status, 0);
  assert.equal(plan.launch.noVsCode, true);
  assert.equal(plan.vscode.action, 'off');
  assert.equal(plan.vscode.target, null);
  assert.equal(plan.tile.enabled, false);
  assert.equal(plan.tile.reason, 'vscode-off', 'gates off through the EXISTING reason, no new taxonomy');
  assert.ok(plan.claude.argv.length > 0, 'claude still launches');
});

test('L13 — the tile reason taxonomy is unchanged by the new flags', () => {
  const KNOWN = new Set(['on', 'vscode-off', 'not-win32', 'vscode-no-cli', 'disabled-flag', 'off']);
  const reasons = [
    runLauncher({ workspaces: [], identity: IDENT, args: ['--no-vscode'] }).plan.tile.reason,
    runLauncher({ workspaces: [], identity: IDENT, args: ['--config-dir', tmpdir()] }).plan.tile.reason,
    runLauncher({ workspaces: [], identity: IDENT, withCode: false }).plan.tile.reason,
    runLauncher({ workspaces: [], identity: IDENT, ccVscodeTile: 'off' }).plan.tile.reason,
    // P12 — pair mode (rows P1–P11 below) reuses the chain: `code` missing and tiling off, paired.
    runLauncher({ workspaces: [], identity: IDENT, withCode: false, args: ['--pair-vscode'] }).plan.tile.reason,
    runLauncher({ workspaces: [], identity: IDENT, ccVscodeTile: 'off', args: ['--pair-vscode'] }).plan.tile.reason,
  ];
  for (const r of reasons) assert.ok(KNOWN.has(r), `unknown tile reason introduced: ${r}`);
  // …and the source itself grew no new reason literal. Only the RESULT positions of the ternary
  // chain are reasons (`? 'x'` / `: 'x'`); a quoted operand like `!== 'win32'` is a condition.
  const src = readFileSync(launcher, 'utf8');
  const block = src.slice(src.indexOf('const tileReason'), src.indexOf('const projectMatch'));
  const produced = [...block.matchAll(/[?:]\s*'([a-z0-9-]+)'/g)].map((m) => m[1]);
  assert.ok(produced.length >= 5, 'the reason chain was found and parsed');
  for (const lit of produced) assert.ok(KNOWN.has(lit), `new reason literal in source: '${lit}'`);
});

// Rows L14–L20: the title markers reach the claude child env as CC_TITLE_PREFIX / CC_TITLE_SUFFIX —
// delta-only alongside CLAUDE_CONFIG_DIR (L5 asserts the three-key shape) — so an in-session
// consumer (/identity's rename lines) can re-compose the marked title.
//
// BOTH keys are always present: the flag's value when it was given, '' otherwise. A launch is
// authoritative over the markers, so a plain `cc` in a shell that inherited a marker (a tab spawned
// from a marked session — L19) clears it rather than adopting it. The keys are unconditional by
// design, never keyed off the ambient env, so the delta a launch reports is the same in every shell;
// L19/L20 pin that by launching with a deliberately poisoned parent env.
//
// The delta stays the DELTA ONLY — a key with an empty value names something this launch sets and
// leaks nothing of the inherited environment.

test('L14 — markers without --config-dir: the env delta is exactly the two marker keys and the launch name', () => {
  const { plan } = runLauncher({ workspaces: [], identity: IDENT, args: ['--title-prefix', 'P', '--title-suffix', '·s'] });
  assert.deepEqual(plan.claude.envDelta, { CC_TITLE_PREFIX: 'P', CC_TITLE_SUFFIX: '·s', CC_LAUNCH_NAME: plan.launch.title },
    'the two markers and CC_LAUNCH_NAME, no CLAUDE_CONFIG_DIR — delta only, never the whole env');
});

test('L15 — a one-sided marker: its own key carries the value, the other is cleared', () => {
  const pre = runLauncher({ workspaces: [], identity: IDENT, args: ['--title-prefix', 'P'] });
  assert.deepEqual(pre.plan.claude.envDelta, { CC_TITLE_PREFIX: 'P', CC_TITLE_SUFFIX: '', CC_LAUNCH_NAME: pre.plan.launch.title },
    'prefix alone → prefix set, suffix cleared');
  const suf = runLauncher({ workspaces: [], identity: IDENT, args: ['--title-suffix', '·s'] });
  assert.deepEqual(suf.plan.claude.envDelta, { CC_TITLE_PREFIX: '', CC_TITLE_SUFFIX: '·s', CC_LAUNCH_NAME: suf.plan.launch.title },
    'suffix alone → suffix set, prefix cleared');
});

test('L16 — an empty-string marker value is a cleared marker, indistinguishable from an absent flag', () => {
  const { res, plan } = runLauncher({ workspaces: [], identity: IDENT, args: ['--title-prefix', ''] });
  assert.equal(res.status, 0);
  assert.deepEqual(plan.claude.envDelta, { CC_TITLE_PREFIX: '', CC_TITLE_SUFFIX: '', CC_LAUNCH_NAME: plan.launch.title },
    'an explicitly empty marker clears its key, and nothing else applies');
});

test('L17 — a dangling --title-prefix is inert: stripped, marker cleared, never fatal', () => {
  const { res, plan } = runLauncher({ workspaces: [], identity: IDENT, args: ['--title-prefix'] });
  assert.equal(res.status, 0);
  assert.deepEqual(plan.claude.envDelta, { CC_TITLE_PREFIX: '', CC_TITLE_SUFFIX: '', CC_LAUNCH_NAME: plan.launch.title },
    'a valueless flag adds no marker value — the keys are the cleared pair');
  assert.ok(!plan.claude.argv.includes('--title-prefix'), 'still stripped from the claude argv');
  assert.ok(plan.claude.argv.length > 0, 'claude still launches');
});

test('L18 — a non-ASCII marker round-trips into the env delta unchanged', () => {
  const glyph = '🧪';
  const { plan } = runLauncher({ workspaces: [], identity: IDENT, args: ['--title-prefix', glyph] });
  assert.deepEqual(plan.claude.envDelta, { CC_TITLE_PREFIX: glyph, CC_TITLE_SUFFIX: '', CC_LAUNCH_NAME: plan.launch.title });
});

// L19/L20 are the regression pair for the inherited-marker bug: CC_TITLE_PREFIX / CC_TITLE_SUFFIX are
// ordinary environment variables, so a shell descended from a marked session hands them to whatever
// runs next. The launcher therefore writes both keys on EVERY launch — empty when no flag was given.
// Both launch into the SAME pre-marked parent env and differ only in whether title flags were given.
// The values are the file's generic P / ·s — this file ships in the public kit, so it carries no
// caller's naming policy; the mechanism is what is under test, not the marker text.
const INHERITED = { CC_TITLE_PREFIX: 'P', CC_TITLE_SUFFIX: '·s' };

test('L19 — a plain launch in a shell carrying inherited markers clears them (never adopts them)', () => {
  const { res, plan } = runLauncher({ workspaces: [], identity: IDENT, env: INHERITED });
  assert.equal(res.status, 0);
  assert.deepEqual(plan.claude.envDelta, { CC_TITLE_PREFIX: '', CC_TITLE_SUFFIX: '', CC_LAUNCH_NAME: plan.launch.title },
    'both markers overwritten with empty — the child cannot read the ambient pair');
  // The same clearing shows in the title this launch composes: unmarked, exactly as in a clean shell.
  assert.equal(plan.launch.titlePrefix, '');
  assert.equal(plan.launch.titleSuffix, '');
  assert.equal(plan.launch.title, coreTitle(), 'no prefix, no suffix — the inherited pair is not read');
  for (const m of [INHERITED.CC_TITLE_PREFIX, INHERITED.CC_TITLE_SUFFIX]) {
    assert.ok(!plan.claude.argv.includes(m), `the inherited marker ${m} never reaches the claude argv`);
  }
});

test('L20 — a marked launch in that same shell still marks its session, from its FLAGS', () => {
  const core = coreTitle();
  // Deliberately different from the inherited pair, so the assertion tells "the flags were used"
  // apart from "the ambient value happened to survive".
  const { plan } = runLauncher({
    workspaces: [], identity: IDENT, env: INHERITED,
    args: ['--title-prefix', 'Q', '--title-suffix', '·q'],
  });
  assert.deepEqual(plan.claude.envDelta, { CC_TITLE_PREFIX: 'Q', CC_TITLE_SUFFIX: '·q', CC_LAUNCH_NAME: 'Q ' + core + ' ·q' },
    'the flags win over the inherited pair — exported for the in-session title consumer');
  assert.equal(plan.launch.title, `Q ${core} ·q`, 'and the composed title carries both');
});

// --- /color injection vs optional-value flags (rows C1–C12) --------------------------------------
// Spec: .claude/plans/2026-08-16-launcher-and-settings-hygiene-spec.md §1 (A1–A4). Claude Code's
// commander gives an OPTIONAL-value flag (`--resume [value]`, …) the next argv token as its value
// iff one follows and does not start with '-'. So a bare `cc --resume` must NOT get "/color …"
// appended — claude would read the colour as a session id. Asserted through the same dry-run seam:
// `plan.claude.argv` IS the argv the live path spawns.

const argvFor = (args) => runLauncher({ workspaces: [], identity: IDENT, args }).plan.claude.argv;
const COLOR = `/color ${IDENT.color}`;
const hasColor = (argv) => argv.some((a) => String(a).startsWith('/color'));

test('C1 — bare `cc`: the last token is `/color <colour>` (A2)', () => {
  const argv = argvFor([]);
  assert.equal(argv.at(-1), COLOR);
});

test('C2 — `cc --resume` (bare = picker): argv ends with --resume, no /color anywhere (A1)', () => {
  const argv = argvFor(['--resume']);
  assert.equal(argv.at(-1), '--resume');
  assert.ok(!hasColor(argv), `no /color: ${argv.join(' ')}`);
});

test('C3 — `cc -r` (short bare form): no /color', () => {
  const argv = argvFor(['-r']);
  assert.equal(argv.at(-1), '-r');
  assert.ok(!hasColor(argv));
});

test('C4 — `cc -r <id>`: the id stays the flag\'s value and /color follows as the prompt (A3)', () => {
  const argv = argvFor(['-r', '0f3a']);
  assert.deepEqual(argv.slice(-3), ['-r', '0f3a', COLOR]);
});

test('C5 — `cc --resume=<id>` (value glued with `=` is not bare): /color injected', () => {
  const argv = argvFor(['--resume=0f3a']);
  assert.deepEqual(argv.slice(-2), ['--resume=0f3a', COLOR]);
});

test('C6 — `cc "do X"`: the user prompt is the last token, no /color (A4)', () => {
  const argv = argvFor(['do X']);
  assert.equal(argv.at(-1), 'do X');
  assert.ok(!hasColor(argv));
});

test('C7 — `cc --chrome` (boolean flag): still self-colours', () => {
  const argv = argvFor(['--chrome']);
  assert.deepEqual(argv.slice(-2), ['--chrome', COLOR]);
});

test('C8 — bare `--debug` / `--teleport` / `--cloud`: no /color (each is an optional-value flag)', () => {
  for (const f of ['--debug', '--teleport', '--cloud', '-d']) {
    const argv = argvFor([f]);
    assert.equal(argv.at(-1), f, `${f} stays last`);
    assert.ok(!hasColor(argv), `${f}: no /color injected`);
  }
});

test('C9 — `cc -w feat` (optional flag WITH a value): /color injected as the prompt', () => {
  const argv = argvFor(['-w', 'feat']);
  assert.deepEqual(argv.slice(-3), ['-w', 'feat', COLOR]);
});

test('C10 — a bare optional flag followed by another flag: the flag is not its value; injection follows the LAST arg', () => {
  // `--resume --chrome`: --resume is bare (next token starts with '-'), but the last arg is a boolean
  // flag, so the picker is not the prompt slot — /color is injected. Mirrors commander exactly.
  assert.deepEqual(argvFor(['--resume', '--chrome']).slice(-3), ['--resume', '--chrome', COLOR]);
  // `--chrome --resume`: last arg is bare optional → nothing injected.
  const argv = argvFor(['--chrome', '--resume']);
  assert.equal(argv.at(-1), '--resume');
  assert.ok(!hasColor(argv));
});

test('C11 — a real prompt after an optional flag is never clobbered', () => {
  const argv = argvFor(['-r', '0f3a', 'do X']);
  assert.equal(argv.at(-1), 'do X');
  assert.ok(!hasColor(argv));
});

test('C12 — OPTIONAL_VALUE_FLAGS carries exactly the optional-value flags of `claude --help` (2.1.294; set unchanged since 2.1.233)', () => {
  const src = readFileSync(launcher, 'utf8');
  const m = src.match(/const OPTIONAL_VALUE_FLAGS = new Set\(\[([\s\S]*?)\]\);/);
  assert.ok(m, 'OPTIONAL_VALUE_FLAGS literal found');
  const flags = [...m[1].matchAll(/'([^']+)'/g)].map((x) => x[1]).sort();
  assert.deepEqual(flags, ['--cloud', '--debug', '--from-pr', '--prompt-suggestions', '--remote-control',
    '--resume', '--teleport', '--worktree', '-d', '-r', '-w'].sort());
  // Public file: zero third-party deps, zero private references (the launcher ships in the kit).
  // Re-pinned 2026-10-04 (backlog sprint B8): the one sibling import is the shared title module,
  // which ships beside it; anything else is a dependency the kit does not carry.
  const specs = [...src.matchAll(/from\s+['"]([^'"]+)['"]/g)].map((x) => x[1]);
  for (const s of specs) assert.ok(s.startsWith('node:') || s === './session-title.mjs', `non-builtin import: ${s}`);
});

// --- pair mode (rows P1–P14) ---------------------------------------------------------------------
// Test plan: docs/260908-vscode-pair-test-plan.md Part 3. `--pair-vscode` runs the EXISTING VS Code
// co-launch + tiler against process.cwd() and exits 0 without launching claude — the machinery a
// running session uses to get its editor back (the /vscode command). Asserted through the same
// dry-run seam: `plan.launch.mode` says 'pair' or 'launch', `plan.claude.argv` is empty in pair
// mode, and the tile block gains `captureMethod: 'parent-walk'` (fallback 'foreground-sync'),
// `terminalPid`, and `wait` (pair mode waits for the tiler instead of unref'ing it).

const PAIR = ['--pair-vscode'];
const oneLine = (s) => s.trim().length > 0 && s.trim().split('\n').length === 1;

test('P1 — pair mode with CC_VSCODE unset: VS Code on, plan says pair, claude not launched', () => {
  const { res, plan } = runLauncher({ workspaces: [], identity: IDENT, ccVscode: null, args: PAIR });
  assert.equal(res.status, 0);
  assert.equal(plan.launch.mode, 'pair');
  assert.equal(plan.vscode.action, 'folder');
  assert.equal(plan.vscode.target, '.', 'cwd, exactly as at launch');
  assert.deepEqual(plan.claude.argv, [], 'nothing is launched');
  assert.ok(oneLine(res.stdout), 'stdout is exactly one line of JSON');
  assert.equal(res.stderr, '');
});

test('P2 — pair mode with CC_VSCODE=0: the flag wins over the env', () => {
  const { plan } = runLauncher({ workspaces: [], identity: IDENT, ccVscode: '0', args: PAIR });
  assert.equal(plan.launch.mode, 'pair');
  assert.equal(plan.vscode.action, 'folder');
});

test('P3 — a normal launch reports mode launch, still launches claude, still captures by foreground (T1 unchanged)', () => {
  const { plan } = runLauncher({ workspaces: [], identity: IDENT });
  assert.equal(plan.launch.mode, 'launch');
  assert.ok(plan.claude.argv.length > 0);
  assert.equal(plan.tile.captureMethod, 'foreground-sync');
});

test('P4 — `--pair-vscode --no-vscode` is a usage error: non-zero, one stderr line naming both, no plan', () => {
  let ref = null;
  for (const dryRun of [true, false]) {
    for (const args of [['--pair-vscode', '--no-vscode'], ['--no-vscode', '--pair-vscode']]) {
      const { res } = runLauncher({ workspaces: [], identity: IDENT, dryRun, args });
      const label = `${args.join(' ')} dryRun=${dryRun}`;
      assert.notEqual(res.status, 0, `${label}: exits non-zero`);
      assert.equal(res.stdout, '', `${label}: no plan, even under dry-run`);
      assert.ok(oneLine(res.stderr), `${label}: exactly one stderr line, got ${JSON.stringify(res.stderr)}`);
      assert.ok(res.stderr.includes('--pair-vscode') && res.stderr.includes('--no-vscode'), `${label}: names both flags`);
      if (ref === null) ref = res.stderr; else assert.equal(res.stderr, ref, `${label}: byte-identical across orderings`);
    }
  }
});

test('P5 — `code` missing in pair mode: vscode-no-cli in the plan; live path exits non-zero with one line', () => {
  const dry = runLauncher({ workspaces: [], identity: IDENT, withCode: false, args: PAIR });
  assert.equal(dry.plan.vscode.action, 'skip-no-cli');
  assert.equal(dry.plan.tile.reason, IS_WIN ? 'vscode-no-cli' : 'not-win32');
  // Live half is safe: with no `code` nothing can spawn (tiling is gated on vsPlan.exe).
  const live = runLauncher({ workspaces: [], identity: IDENT, withCode: false, dryRun: false, args: PAIR });
  assert.notEqual(live.res.status, 0);
  assert.equal(live.res.stdout, '');
  assert.ok(oneLine(live.res.stderr), `one stderr line, got ${JSON.stringify(live.res.stderr)}`);
  assert.ok(live.res.stderr.includes('vscode-no-cli'), 'the existing reason names the failure');
});

test('P6 — exactly one .code-workspace in the cwd: pair mode opens the workspace (H1 reused)', () => {
  const { plan } = runLauncher({ workspaces: ['proj.code-workspace'], identity: IDENT, args: PAIR });
  assert.equal(plan.launch.mode, 'pair');
  assert.equal(plan.vscode.action, 'workspace');
  assert.equal(plan.vscode.target, 'proj.code-workspace');
  assert.equal(plan.tile.projectMatch, 'proj');
});

test('P7 — CC_VSCODE_TILE=off in pair mode: VS Code on, tiling off by flag', () => {
  const { plan } = runLauncher({ workspaces: [], identity: IDENT, ccVscodeTile: 'off', args: PAIR });
  assert.equal(plan.launch.mode, 'pair');
  assert.equal(plan.vscode.action, 'folder');
  assert.equal(plan.tile.enabled, false);
  assert.equal(plan.tile.reason, IS_WIN ? 'disabled-flag' : 'not-win32');
});

// --- the terminal-window resolver (the parent-process walk), rows P8a–P8f -----------------------
// The walk cannot run against a real process tree from a test (our ancestry is node → node --test,
// never WindowsTerminal.exe), so it is a pure function over a process table, reached through the
// dry-run seam: CC_LAUNCH_PROCTABLE names a JSON file of [{pid, ppid, name}] and CC_LAUNCH_PROCPID
// is the start pid. Both are honoured only under CC_LAUNCH_DRYRUN. The tables live here rather than
// as checked-in files: the exporter copies fixtures one by one, and an inline table travels with
// this public suite by construction. Synthetic pids (1000–9999) can never be mistaken for real ones.
const P = (pid, ppid, name) => ({ pid, ppid, name });
const CHAIN_TAIL = [P(4100, 1200, 'WindowsTerminal.exe'), P(1200, 0, 'explorer.exe')];
const PROCTABLES = {
  'chain-found': [P(9001, 8002, 'node.exe'), P(8002, 7003, 'pwsh.exe'), P(7003, 6004, 'claude.exe'), P(6004, 4100, 'pwsh.exe'), ...CHAIN_TAIL],
  'chain-no-wt': [P(9001, 8002, 'node.exe'), P(8002, 7003, 'pwsh.exe'), P(7003, 6004, 'claude.exe'), P(6004, 4100, 'pwsh.exe'), P(4100, 1200, 'conhost.exe'), P(1200, 0, 'explorer.exe')],
  'chain-broken': [P(9001, 8002, 'node.exe'), P(8002, 7003, 'pwsh.exe'), P(7003, 5555, 'claude.exe'), ...CHAIN_TAIL],   // 5555 is absent
  'chain-cycle': [P(9001, 8002, 'node.exe'), P(8002, 9001, 'pwsh.exe'), ...CHAIN_TAIL],
  'chain-lower': [P(9001, 8002, 'node.exe'), P(8002, 4100, 'pwsh.exe'), P(4100, 1200, 'windowsterminal.exe'), P(1200, 0, 'explorer.exe')],
  'chain-near-miss': [P(9001, 8002, 'node.exe'), P(8002, 4100, 'pwsh.exe'), P(4100, 1200, 'notWindowsTerminal.exe'), P(1200, 0, 'explorer.exe')],
};

// Writes the named table to a temp file and runs the launcher with the seam pointed at it.
function runWalk(name, { pair = true, startPid = 9001 } = {}) {
  const d = mkdtempSync(join(tmpdir(), 'ccl-proc-'));
  try {
    const file = join(d, `${name}.json`);
    writeFileSync(file, JSON.stringify(PROCTABLES[name]), 'utf8');
    return runLauncher({
      workspaces: [], identity: IDENT, args: pair ? PAIR : [],
      env: { CC_LAUNCH_PROCTABLE: file, CC_LAUNCH_PROCPID: String(startPid) },
    });
  } finally {
    rmSync(d, { recursive: true, force: true });
  }
}

test('P8a — the chain reaches Windows Terminal: parent-walk, the tab shell\'s pid reported, never the host\'s', () => {
  const { res, plan } = runWalk('chain-found');
  assert.equal(res.status, 0);
  assert.equal(plan.tile.captureMethod, 'parent-walk');
  assert.equal(plan.tile.terminalPid, 6004, 'the process just below WindowsTerminal.exe: the tab\'s shell');
});

test('P8b — the chain ends at the root without Windows Terminal: foreground fallback, no pid', () => {
  const { plan } = runWalk('chain-no-wt');
  assert.equal(plan.tile.captureMethod, 'foreground-sync');
  assert.equal(plan.tile.terminalPid, null);
});

test('P8c — a broken link (ppid absent from the table): fallback, no throw', () => {
  const { res, plan } = runWalk('chain-broken');
  assert.equal(res.status, 0);
  assert.equal(plan.tile.captureMethod, 'foreground-sync');
  assert.equal(plan.tile.terminalPid, null);
});

test('P8d — a cycle (a → b → a): the walk terminates and falls back', () => {
  const { res, plan } = runWalk('chain-cycle');
  assert.equal(res.status, 0, 'no hang, no throw');
  assert.equal(plan.tile.captureMethod, 'foreground-sync');
  assert.equal(plan.tile.terminalPid, null);
});

test('P8e — the process name matches case-insensitively and by whole basename only', () => {
  assert.equal(runWalk('chain-found').plan.tile.terminalPid, 6004, 'WindowsTerminal.exe');
  assert.equal(runWalk('chain-lower').plan.tile.terminalPid, 8002, 'windowsterminal.exe');
  const near = runWalk('chain-near-miss').plan.tile;
  assert.equal(near.terminalPid, null, 'notWindowsTerminal.exe is not a match');
  assert.equal(near.captureMethod, 'foreground-sync');
});

test('P8f — a normal launch never reads the table: the seam is inert outside pair mode', () => {
  const { plan } = runWalk('chain-found', { pair: false });
  assert.equal(plan.tile.captureMethod, 'foreground-sync');
  assert.ok(!('terminalPid' in plan.tile), 'no terminalPid key at all — distinct from P8b\'s null');
});

// Sprint 261204-standing-terminal-host. ONE WindowsTerminal.exe hosts every terminal window, so its main
// window is whichever window it calls main — on FAT2 on 4 Dec 2026 that was another session's tab. The
// walk keeps the tab's shell, whatever the processes between it and this one are called (an
// auto-updated claude runs as claude.exe.old.<epoch>), and the window comes from that shell's console.
test('P8g — the walk returns the tab\'s shell whatever claude\'s binary is called, and null when it starts at the host', () => {
  const d = mkdtempSync(join(tmpdir(), 'ccl-proc-'));
  try {
    const run = (table, startPid) => {
      const file = join(d, `t-${startPid}.json`);
      writeFileSync(file, JSON.stringify(table), 'utf8');
      return runLauncher({ workspaces: [], identity: IDENT, args: PAIR, env: { CC_LAUNCH_PROCTABLE: file, CC_LAUNCH_PROCPID: String(startPid) } }).plan.tile;
    };
    const renamed = [P(9001, 8002, 'node.exe'), P(8002, 7003, 'pwsh.exe'), P(7003, 6004, 'claude.exe.old.1787239328'), P(6004, 4100, 'pwsh.exe'), ...CHAIN_TAIL];
    assert.equal(run(renamed, 9001).terminalPid, 6004, 'a renamed claude binary in the chain changes nothing');
    const atHost = run(CHAIN_TAIL, 4100);
    assert.equal(atHost.terminalPid, null, 'a walk that starts at the host has no tab below it');
    assert.equal(atHost.captureMethod, 'foreground-sync');
  } finally {
    rmSync(d, { recursive: true, force: true });
  }
});

test('P8h — the pair-mode window comes from the tab\'s console through the shared interop, never from a main window', () => {
  const src = readFileSync(launcher, 'utf8');
  assert.doesNotMatch(src, /MainWindowHandle/, 'no process\'s main window is ever read: the terminal host\'s is another session\'s as often as not');
  assert.match(src, /\[OpenHere\.W\]::HostWindowOf\(/, 'the window is the owner of a console, through the interop');
  assert.match(src, /join\(dirname\(fileURLToPath\(import\.meta\.url\)\), 'open-here-interop\.ps1'\)/, 'the interop is the one deployed beside the launcher');
});

// --- behaviour the dry-run cannot reach: structural rows (the T6/H6 pattern) ----------------------

test('P9 — pair mode does not require `claude` on PATH; a launch still does', () => {
  const pair = runLauncher({ workspaces: [], identity: IDENT, withClaude: false, args: PAIR });
  assert.equal(pair.res.status, 0, `pair mode without claude: ${pair.res.stderr}`);
  assert.equal(pair.plan.launch.mode, 'pair');
  const launch = runLauncher({ workspaces: [], identity: IDENT, withClaude: false });
  assert.equal(launch.res.status, 1, 'launch mode without claude still exits 1');
  assert.match(launch.res.stderr, /claude executable not found/);
});

test('P10 — pair mode keeps the snap gesture, focus ending on the terminal (one tiler serves both modes)', () => {
  const { plan } = runLauncher({ workspaces: [], identity: IDENT, args: PAIR });
  assert.equal(plan.tile.snapGroup, true);
  // T6's order assertions are the other half of this row and run unchanged above.
  const src = readFileSync(launcher, 'utf8');
  assert.equal((src.match(/SnapKey 0x27/g) || []).length, 1, 'one snap-right site — no pair-only variant of the gesture');
});

test('P11 — pair mode WAITS for the tiler (never unref\'d, never detached); launch mode does not', () => {
  const pair = runLauncher({ workspaces: [], identity: IDENT, args: PAIR }).plan;
  const launch = runLauncher({ workspaces: [], identity: IDENT }).plan;
  assert.equal(pair.tile.wait, true);
  assert.equal(launch.tile.wait, false);
  const src = readFileSync(launcher, 'utf8');
  // A synchronous spawn of the tiler exists, with a timeout bound (its exact value is the developer's;
  // it must be at least the poll deadline plus slack, so a hung tiler cannot hang /vscode forever).
  const sync = src.match(/spawnSync\(\s*'powershell\.exe'\s*,\s*psArgs\(tilerScript\([\s\S]*?\)\s*;/);
  assert.ok(sync, 'a spawnSync of the tiler script exists (the pair-mode wait)');
  assert.match(sync[0], /timeout\s*:/, 'the wait is bounded by a timeout');
  const lit = sync[0].match(/timeout\s*:\s*(\d+)/);
  if (lit) assert.ok(Number(lit[1]) >= pair.tile.pollMs + 2000, `literal timeout ${lit[1]} ≥ pollMs + 2000`);
  else assert.match(sync[0], /pollMs/, 'a non-literal timeout is expressed in terms of the poll deadline');
  // The memory-recorded trap: DETACHED_PROCESS gives powershell.exe no console; the opts stay as they are.
  assert.match(src, /const TILE_SPAWN_OPTS = \{ stdio: 'ignore', windowsHide: true \};/);
});

// The doc is private-repo only. The skip keys on the CHECKOUT, not on the doc: the kit ships neither
// the exporter nor SPEC.md, so the exporter's absence says "this is the public kit", whereas a bare
// existsSync on the doc could not tell the kit from a deletion. In the private repo a missing doc is
// a build gap and fails the row (docs/260908-suite-skip-guards-spec.md §2, §4).
const IN_PUBLIC_KIT = !existsSync(join(here, '..', 'tools', 'export-public.mjs'));
const DOC = join(here, '..', 'docs', 'cc-launcher.md');
test('P14 — the flag and the command are documented in docs/cc-launcher.md, in one section', { skip: IN_PUBLIC_KIT ? 'public kit checkout: the private docs do not ship' : false }, () => {
  assert.ok(existsSync(DOC), 'docs/cc-launcher.md exists in the private repo');
  const doc = readFileSync(DOC, 'utf8');
  assert.ok(doc.includes('--pair-vscode'), 'the flag is documented');
  assert.ok(doc.includes('/vscode'), 'the command is documented');
  const sections = doc.split(/^## /m);
  assert.ok(sections.some((s) => s.includes('--pair-vscode') && s.includes('/vscode')),
    'one ## section mentions both the flag and the command');
});

// The body of a named top-level function in the launcher source, braces included, or null when the
// function is not declared.
function fnBody(src, name) {
  const at = src.indexOf(`function ${name}(`);
  if (at < 0) return null;
  const open = src.indexOf('{', at);
  let depth = 0;
  for (let i = open; i < src.length; i++) {
    if (src[i] === '{') depth++;
    else if (src[i] === '}' && --depth === 0) return src.slice(open, i + 1);
  }
  throw new Error(`${name} body is unbalanced`);
}

// The inline PowerShell the launcher emits: `tilerHelpers`'s body (the Add-Type block and the pure
// helpers, backlog-clear spec §7.4) followed by `tilerScript`'s (the gesture). Several rows below count
// keystrokes inside it, and counting them over the whole module would fold in the launcher's own ANSI
// constants and its prose. A build without the helpers split contributes only tilerScript.
function tilerSource(src) {
  const script = fnBody(src, 'tilerScript');
  assert.ok(script, 'home/claude-launch.mjs must declare tilerScript() — it is the script whose keystrokes these rows count');
  return (fnBody(src, 'tilerHelpers') || '') + script;
}

// ── a small reader for PowerShell `if(<cond>){…}else{…}` blocks, for the source-level rows P15, P20, P21 ──
function blockEnd(text, open) {
  let depth = 0;
  for (let i = open; i < text.length; i++) {
    if (text[i] === '{') depth++;
    else if (text[i] === '}' && --depth === 0) return i;
  }
  return -1;
}

function psIfs(text) {
  const out = [];
  for (const m of text.matchAll(/\bif\s*\(/g)) {
    let depth = 0, close = -1;
    for (let i = m.index + m[0].length - 1; i < text.length; i++) {
      if (text[i] === '(') depth++;
      else if (text[i] === ')' && --depth === 0) { close = i; break; }
    }
    if (close < 0) continue;
    const brace = text.slice(close + 1).match(/^\s*\{/);
    if (!brace) continue;
    const open = close + brace[0].length;
    const end = blockEnd(text, open);
    if (end < 0) continue;
    const els = text.slice(end + 1).match(/^\s*else\s*\{/);
    const elseOpen = els ? end + els[0].length : -1;
    out.push({
      at: m.index,
      cond: text.slice(m.index + m[0].length, close),
      then: [open, end],
      else: els ? [elseOpen, blockEnd(text, elseOpen)] : null,
    });
  }
  return out;
}

const inside = (span, idx) => !!span && span[0] < idx && idx < span[1];

// True when `idx` runs only when `v` (a PowerShell variable name, no `$`) is truthy: inside the then-block
// of `if($v)` / `if([bool]$v)` / `if($v -eq $true)`, or inside the else-block of `if(-not $v)` / `if(!$v)`.
function gatedOnVar(text, idx, v, after = -1) {
  const pos = new RegExp(String.raw`^\s*(\[bool\]\s*)?\$${v}(\s*-eq\s*\$true)?\s*$`, 'i');
  const neg = new RegExp(String.raw`^\s*(-not\s*|!\s*)\$${v}\s*$`, 'i');
  return psIfs(text).some((b) => b.at > after &&
    ((pos.test(b.cond) && inside(b.then, idx)) || (neg.test(b.cond) && inside(b.else, idx))));
}

// --- P15–P18: the guarded Esc, the result readback, and the trace encoding -------------------------
// 2026-09-09 suite-integrity sprint §6. Three findings from the pair-mode G2.5 pass land here:
// the tiler's Snap Assist dismissal must be guarded, the reported `tile` value must be the tiler's
// own account of what happened rather than the fact it was spawned, and the tiler's trace must
// round-trip the session's identity emoji.

test('P15 — the tiler sends exactly ONE Esc, and only inside a branch on MayDismiss\'s answer', () => {
  // WHY THE GUARD IS NOT OPTIONAL, AND WHY THIS IS A ROW RATHER THAN A COMMENT. The left half hosts a
  // LIVE CLAUDE CODE SESSION. An Esc delivered there interrupts whatever the user was typing — so an
  // unguarded second Esc, added later by someone reasoning only about Snap Assist, is a defect that
  // no window-free test can otherwise see. The Esc exists at all because the first snap raises the
  // Snap Assist picker, which then holds the keyboard: without the dismissal the terminal's own snap
  // never lands and the next keystroke goes to a window picker for up to about two minutes.
  const src = readFileSync(launcher, 'utf8');
  const tiler = tilerSource(src);

  // VK_ESCAPE IS COUNTED BY ITS BYTE, ANYWHERE IN THE TILER — not by the variable the current build
  // happens to hold it in, and not by the word "Esc", which appears in prose and in the launcher's
  // own ANSI `ESC` constant. `$esc2 = [byte]0x1B` beside the first one is the shape a second,
  // unguarded dismissal actually takes, and a needle keyed on `$esc` would not see it.
  const escBytes = [...tiler.matchAll(/0x1B\b/gi)];
  assert.equal(escBytes.length, 1,
    `VK_ESCAPE (0x1B) appears ${escBytes.length} times in the tiler script — exactly one Esc site may exist, because a second one is a second chance to interrupt the live Claude session in the left half`);

  // And that one site runs only inside a branch on MayDismiss's answer (backlog-clear spec §7.4, amended
  // from the old `$fgNow … $term … $code … keybd_event($esc` span, which the class and process reads now
  // sit inside). The branch is read structurally: the Esc keystroke must sit in the then-block of an
  // `if` whose condition calls MayDismiss, or tests a variable assigned from it.
  const escAt = tiler.search(/keybd_event\(\s*\$esc\b/);
  assert.ok(escAt > 0, 'the tiler sends its Esc through keybd_event($esc…) — the site this row locates');
  const mayVars = [...tiler.matchAll(/\$(\w+)\s*=\s*\(?\s*MayDismiss\b/g)].map((m) => m[1]);
  const gated = psIfs(tiler).some((b) => inside(b.then, escAt) && /\bMayDismiss\b/.test(b.cond)) ||
    mayVars.some((v) => gatedOnVar(tiler, escAt, v));
  assert.ok(gated, 'the Esc must sit inside a branch on MayDismiss\'s result — an Esc outside it reaches the live Claude session or a stranger\'s window');

  // MayDismiss's "is it ours" input is still built from BOTH handles, inside DismissPicker.
  const dismiss = tiler.match(/function DismissPicker\([^)]*\)\s*\{[\s\S]*?\n\s*\}\s*\n/);
  assert.ok(dismiss, 'the tiler declares DismissPicker');
  const callAt = dismiss[0].search(/(?<!function\s+)MayDismiss\s/);
  assert.ok(callAt > 0, 'DismissPicker asks MayDismiss');
  assert.match(dismiss[0].slice(0, callAt), /\$term/, '…with the foreground compared against the TERMINAL handle');
  assert.match(dismiss[0].slice(0, callAt), /\$code/, '…and against the VS CODE handle');
});

// P19 — the Esc predicate, row by row (backlog-clear spec §7.4; test plan §3 B5). MayDismiss is
// executed, not read: tilerHelpers() is written to a temp .ps1, dot-sourced, and asked each descriptor.
// Today's guard ("neither of our two windows") answers yes to a foreign terminal and to any app.
function hasPwsh() {
  if (process.platform !== 'win32') return false;
  const r = spawnSync('pwsh', ['-NoProfile', '-NonInteractive', '-Command', '$PSVersionTable.PSVersion.Major'], { stdio: 'ignore' });
  return r.status === 0;
}

const MAY_DISMISS_ROWS = [
  // [descriptor, isOurs, class, process, expected]
  ['our terminal', true, 'CASCADIA_HOSTING_WINDOW_CLASS', 'WindowsTerminal', false],
  ['our VS Code', true, 'Chrome_WidgetWin_1', 'Code', false],
  ['one of ours, even when it wears Snap Assist\'s class and process', true, 'XamlExplorerHostIslandWindow', 'explorer', false],
  ...['Windows.UI.Core.CoreWindow', 'XamlExplorerHostIslandWindow', 'MultitaskingViewFrame'].flatMap((cls) =>
    ['explorer', 'ShellExperienceHost'].map((proc) => [`Snap Assist: ${cls} + ${proc}`, false, cls, proc, true])),
  ['a foreign Windows Terminal', false, 'CASCADIA_HOSTING_WINDOW_CLASS', 'WindowsTerminal', false],
  ['an arbitrary app', false, 'Notepad', 'notepad', false],
  ['allowed class, foreign process', false, 'Windows.UI.Core.CoreWindow', 'WindowsTerminal', false],
  ['foreign class, allowed process', false, 'CabinetWClass', 'explorer', false],
  ['allowed class and process in different letter case (added by QA)', false, 'xamlexplorerhostislandwindow', 'EXPLORER', true],
];

test('P19 — MayDismiss answers yes only for a positively identified Snap Assist picker (default-deny)', { skip: hasPwsh() ? false : 'Windows + pwsh only (the predicate is PowerShell)' }, () => {
  const src = readFileSync(launcher, 'utf8');
  const body = fnBody(src, 'tilerHelpers');
  assert.ok(body, 'home/claude-launch.mjs must declare tilerHelpers() — the seam (spec §7.4) that lets a test dot-source MayDismiss with no window on the screen');
  let helpers;
  try { helpers = new Function(body.slice(1, -1))(); } catch (e) {
    assert.fail(`tilerHelpers() must return its PowerShell text without module-scope interpolation, so a test can evaluate it standalone: ${e.message}`);
  }
  assert.equal(typeof helpers, 'string', 'tilerHelpers() returns the PowerShell text');
  assert.match(helpers, /function MayDismiss\(/, 'tilerHelpers() carries MayDismiss');

  const dir = mkdtempSync(join(tmpdir(), 'ccl-maydismiss-'));
  try {
    const ps1 = join(dir, 'helpers.ps1');
    writeFileSync(ps1, '﻿' + helpers, 'utf8');
    const rows = Buffer.from(JSON.stringify(MAY_DISMISS_ROWS.map(([, isOurs, cls, proc]) => ({ isOurs, cls, proc }))), 'utf8').toString('base64');
    const cmd = `$ErrorActionPreference='Stop'; . '${ps1}'; ` +
      `$rows = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('${rows}')) | ConvertFrom-Json; ` +
      `ConvertTo-Json -Compress -InputObject @($rows | ForEach-Object { [bool](MayDismiss ([bool]$_.isOurs) ([string]$_.cls) ([string]$_.proc)) })`;
    const r = spawnSync('pwsh', ['-NoProfile', '-NonInteractive', '-Command', cmd], { encoding: 'utf8' });
    assert.equal(r.status, 0, `dot-sourcing tilerHelpers() and calling MayDismiss failed:\n${r.stderr}\n${r.stdout}`);
    const answers = JSON.parse(r.stdout.trim().split(/\r?\n/).pop());
    assert.equal(answers.length, MAY_DISMISS_ROWS.length, `one answer per row:\n${r.stdout}`);
    MAY_DISMISS_ROWS.forEach(([what, , cls, proc, expected], i) => {
      assert.equal(answers[i], expected, `${what} (class=${cls}, process=${proc}): MayDismiss must answer ${expected ? 'yes' : 'no'}`);
    });
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('P20 — no SnapKey and no DismissPicker fires unless the Focus call just above it succeeded', () => {
  // A Win+arrow sent while a stranger holds the foreground snaps the stranger; an Esc sent then reaches
  // it. The gesture is therefore gated per side on Focus's own return value (spec §7.2 (3)).
  const tiler = tilerSource(readFileSync(launcher, 'utf8'));
  const sites = [...tiler.matchAll(/\b(SnapKey\s+0x[0-9A-Fa-f]+|DismissPicker\s+'[^']*')/g)];
  assert.ok(sites.filter((s) => s[1].startsWith('SnapKey')).length >= 2, 'precondition: both SnapKey call sites located');
  assert.ok(sites.filter((s) => s[1].startsWith('DismissPicker')).length >= 2, 'precondition: both DismissPicker call sites located');
  const focusAssigns = [...tiler.matchAll(/\$(\w+)\s*=\s*Focus\b/g)];
  for (const s of sites) {
    const prior = focusAssigns.filter((f) => f.index < s.index).pop();
    assert.ok(prior, `\`${s[1]}\` has no Focus result assigned above it`);
    assert.ok(gatedOnVar(tiler, s.index, prior[1], prior.index),
      `\`${s[1]}\` must sit inside a branch on $${prior[1]} (the Focus result assigned just above it) — otherwise it fires into whatever window kept the foreground`);
  }
});

test('P21 — every foreground DismissPicker rejects is traced with both its class and its process', () => {
  // The live check (spec §7.5) depends on this trace: an unrecognised picker gets no Esc, and the
  // class and process in the log are what name the missing allow-list value.
  const tiler = tilerSource(readFileSync(launcher, 'utf8'));
  const dismiss = tiler.match(/function DismissPicker\([^)]*\)\s*\{[\s\S]*?\n\s*\}\s*\n/);
  assert.ok(dismiss, 'the tiler declares DismissPicker');
  const body = dismiss[0];
  const call = body.match(/(?<!function\s+)MayDismiss\s+([^;\n{]*)/);
  assert.ok(call, 'DismissPicker asks MayDismiss');
  const vars = [...call[1].matchAll(/\$(\w+)/g)].map((m) => m[1]);
  assert.ok(vars.length >= 2, `MayDismiss is called with class and process variables (saw: ${call[0].trim()})`);
  const [cls, proc] = vars.slice(-2);
  const escAt = body.search(/keybd_event\(\s*\$esc\b/);
  assert.ok(escAt > 0, 'DismissPicker holds the Esc site');
  const mayVars = [...body.matchAll(/\$(\w+)\s*=\s*\(?\s*MayDismiss\b/g)].map((m) => m[1]);
  const branch = psIfs(body).find((b) => inside(b.then, escAt) &&
    (/\bMayDismiss\b/.test(b.cond) || mayVars.some((v) => new RegExp(String.raw`^\s*(\[bool\]\s*)?\$${v}\s*$`).test(b.cond))));
  assert.ok(branch, 'the Esc sits in a branch on MayDismiss\'s answer');
  assert.ok(branch.else, 'the rejection side of that branch exists (an else block)');
  const rejected = body.slice(branch.else[0], branch.else[1]);
  const dbg = [...rejected.matchAll(/\bDbg\s+"([^"]*)"/g)].map((m) => m[1]);
  assert.ok(dbg.some((s) => new RegExp(String.raw`\$${cls}\b`).test(s) && new RegExp(String.raw`\$${proc}\b`).test(s)),
    `the rejection branch must Dbg both $${cls} (class) and $${proc} (process):\n${rejected}`);
});

// The six result fixtures of the test plan, plus the four degradation cases the developer drove
// through the real launcher. The key names are the seam's, read from home/claude-launch.mjs and not
// invented here: `terminal` / `vscode`, each { found, placed, snapped }, plus `foreground`.
const TILE_FIXTURES = [
  ['R-tiled', { v: 1, terminal: { found: true, placed: true, snapped: true }, vscode: { found: true, placed: true, snapped: true }, foreground: 'terminal' }, 'tiled', 'terminal'],
  ['R-nogroup', { v: 1, terminal: { found: true, placed: true, snapped: false }, vscode: { found: true, placed: true, snapped: true }, foreground: 'terminal' }, 'tiled-no-group', 'terminal'],
  ['R-novs', { v: 1, terminal: { found: true, placed: true, snapped: true }, vscode: { found: false, placed: false, snapped: false }, foreground: 'terminal' }, 'no-vscode-window', 'terminal'],
  ['R-noterm', { v: 1, terminal: { found: false, placed: false, snapped: false }, vscode: { found: true, placed: true, snapped: true }, foreground: 'other' }, 'no-terminal-window', 'other'],
  ['R-focus', { v: 1, terminal: { found: true, placed: true, snapped: true }, vscode: { found: true, placed: true, snapped: true }, foreground: 'vscode' }, 'tiled', 'other'],
  ['R-notplaced', { v: 1, terminal: { found: true, placed: false, snapped: false }, vscode: { found: true, placed: true, snapped: true }, foreground: 'terminal' }, 'unknown', 'terminal'],
];

// The degradation set: nothing here is a result, and every one of them must report `unknown` rather
// than the `tiled` the old `tile:"on"` reported for a tiler that timed out or died.
const TILE_DEGRADED = [
  ['R-missing (no file at the named path)', null],
  ['unparsable bytes', '{"terminal":'],
  ['an empty file', ''],
  ['a JSON array', '[]'],
  ['an object with `found` but no per-window objects', '{"v":1,"found":true}'],
  ['a per-window object whose `found` is not a boolean', '{"v":1,"terminal":{"found":"yes"},"vscode":{"found":true}}'],
];

function pairSummary(fakePath) {
  const { res } = runLauncher({
    workspaces: [], identity: IDENT, dryRun: false, args: PAIR,
    env: { CC_TILE_FAKE_RESULT: fakePath },
  });
  assert.equal(res.status, 0, `pair run exited ${res.status}: ${res.stderr}`);
  assert.ok(oneLine(res.stdout), `the pair summary is exactly one line of JSON (got: ${JSON.stringify(res.stdout)})`);
  return JSON.parse(res.stdout.trim());
}

test('P16 — the reported `tile` is the TILER\'S OWN ACCOUNT of what happened, driven through CC_TILE_FAKE_RESULT', () => {
  // WHAT THIS REPLACES. `tile:"on"` meant "the tiler was spawned". The tiler's no-op returns (no VS
  // Code window, no terminal window) and a spawnSync timeout were all invisible in it, and
  // home/commands/vscode.md turned that value into the word "tiled" — so a run whose terminal snap
  // had failed reported a snap group that was not there. The seam is the only way to cover the
  // mapping offline: it needs no window, no platform and no keystroke.
  const dir = mkdtempSync(join(tmpdir(), 'ccl-tile-'));
  try {
    for (const [name, payload, tile, focus] of TILE_FIXTURES) {
      const p = join(dir, `${name}.json`);
      writeFileSync(p, JSON.stringify(payload), 'utf8');
      const s = pairSummary(p);
      assert.equal(s.tile, tile, `${name}: tile`);
      assert.equal(s.focus, focus, `${name}: focus — the OS's answer to "who gets the next keystroke", which is what acceptance example A1 promises`);
      assert.equal(s.mode, 'pair', `${name}: still a pair summary`);
    }
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('P17 — a result that is absent, truncated or malformed reports `unknown` — never a tiling that succeeded', () => {
  // THE FIXTURE THAT MATTERS MOST is the missing file: that is the timed-out or dead tiler, which is
  // exactly the case that reported `tiled` before this sprint. The rest pin the DIRECTION of the
  // degradation: only a literal `true` counts as a claim, so a half-written result can make a
  // SMALLER claim and never a larger one.
  const dir = mkdtempSync(join(tmpdir(), 'ccl-degr-'));
  try {
    for (const [what, bytes] of TILE_DEGRADED) {
      const p = join(dir, 'result.json');
      rmSync(p, { force: true });
      if (bytes !== null) writeFileSync(p, bytes, 'utf8');
      const s = pairSummary(p);
      assert.equal(s.tile, 'unknown', `${what}: reports unknown`);
      assert.equal(s.focus, 'other', `${what}: and claims nothing about focus either`);
    }
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('P18 — no `on` literal survives in the pair summary, and the trace is written BOM-less UTF-8', () => {
  const src = readFileSync(launcher, 'utf8');

  // (a) THE RETIRED VALUE. `tile: 'on'` is what "the tiling code ran" was spelled as; the vocabulary
  //     is now what the arrangement became. A literal `'on'` in a tile position would mean the old
  //     report survived somewhere alongside the new one.
  assert.ok(!/tile\s*:\s*['"]on['"]/.test(src),
    "home/claude-launch.mjs still writes `tile: 'on'` somewhere — the summary reports what the arrangement BECAME, not that the tiler was started");

  // (b) THE TRACE ENCODING. The tiler runs under powershell.exe — Windows PowerShell 5.1 — whose
  //     Add-Content default is the ANSI code page. A session title carries a colour emoji and a
  //     separator glyph, and every non-ASCII character in it reached the trace file as a question
  //     mark or a replacement character — which makes the trace useless for identifying WHICH
  //     session a line came from, and identifying the session is what the trace is read for. The
  //     launcher's own appendFileSync writes BOM-less UTF-8 to the SAME file, so the tiler has to
  //     match it. `-Encoding utf8` is not the fix: PowerShell 5.1 writes a BOM with it, mid-file, in
  //     a log two processes append to.
  const dbg = src.match(/function Dbg\(\$m\)\{[\s\S]{0,400}?\n/);
  assert.ok(dbg, 'the tiler defines a Dbg trace function');
  assert.match(dbg[0], /\[IO\.File\]::AppendAllText\(/,
    'the tiler\'s Dbg must write through [IO.File]::AppendAllText — a bare Add-Content writes the ANSI code page and mangles the identity emoji the trace is read for');
  assert.match(dbg[0], /\[Text\.UTF8Encoding\]::new\(\$false\)/,
    '…with a BOM-LESS UTF8Encoding, matching what the launcher\'s own appendFileSync writes to the same file');
  assert.ok(!/-Encoding\s+utf8/i.test(dbg[0]),
    "…and never `-Encoding utf8`, which on PowerShell 5.1 writes a BOM in the middle of a file two processes append to");
});

// --- inherited session variables (rows SE1–SE8) --------------------------------------------------
// The launcher reads its sibling session-env-scrub.json. The Claude child loses every variable that
// matches a listed PREFIX (CC_SKIP_ is the per-session opt-out convention); the listed NAMES are
// Claude Code's own markers and reach the child untouched. A VS Code the launcher starts gets an
// explicit env with every listed name and every prefix match removed. Matching is case-insensitive on
// Windows. No valid file: the launch proceeds as before and one stderr line says so, on the paths that
// spawn only. These rows run the launcher LIVE (no dry-run seam) against stub `claude` / `code` that
// record the environment they were given; CC_TILE_FAKE_RESULT keeps pair mode away from every window.
// Variable names here are neutral (CC_SKIP_ONE …): this file ships in the public kit.

// The list's exact content, as the spec fixes it. Inline, not a fixture file: the exporter copies
// fixtures one by one, and an inline value travels with this public suite by construction.
const SCRUB_LIST = {
  comment: 'Variables a Claude Code session leaves in the environment of every process it starts. A launcher that starts a new, independent session, or an app whose terminals will, removes them first. `names` are removed by exact name; `prefixes` remove every variable whose name starts with the prefix. CC_SKIP_ is the naming convention for a per-session opt-out: the launch that wants one sets it, and nothing it starts inherits it.',
  names: [
    'CLAUDE_CODE_CHILD_SESSION', 'NO_COLOR', 'CLAUDECODE', 'CLAUDE_CODE_SESSION_ID',
    'CLAUDE_CODE_BRIDGE_SESSION_ID', 'CLAUDE_CODE_ENTRYPOINT', 'CLAUDE_PID', 'GIT_TERMINAL_PROMPT',
    'CLAUDE_CONFIG_DIR',
  ],
  prefixes: ['CC_SKIP_'],
};
const SCRUB_FILE_IN_REPO = join(here, '..', 'home', 'session-env-scrub.json');
const TITLE_MODULE = join(here, '..', 'home', 'session-title.mjs');
// The invalid states of the list (spec: anything but an object whose names/prefixes are arrays of
// identifier strings counts as no valid file). `null` = the file is absent.
const SCRUB_INVALID = [
  ['missing', null],
  ['one bad entry', JSON.stringify({ names: ['NO_COLOR', 'A;B'], prefixes: ['CC_SKIP_'] })],
  ['a wrong shape (names is a string)', JSON.stringify({ names: 'NO_COLOR', prefixes: ['CC_SKIP_'] })],
  ['not JSON', 'this is not JSON {\n'],
];
const missingLine = (p) => `cc: ${p} is missing or invalid, so inherited session variables are not cleared. Reinstall to restore it.`;
const sleepMs = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
const winFold = (k) => (IS_WIN ? k.toUpperCase() : k);

// Stubs that write their environment (and argv) next to themselves, then a .done marker, so a
// detached `code` can be waited for without reading a half-written file. PATH holds only this folder,
// so the POSIX stub may use shell builtins and absolute paths only: its folder is written in, and
// `env` is called as /usr/bin/env (present on Linux and macOS alike).
function makeRecorderShims() {
  const d = mkdtempSync(join(tmpdir(), 'ccl-rec-'));
  const shq = (s) => `'${s.replace(/'/g, `'\\''`)}'`;
  for (const n of ['claude', 'code']) {
    writeFileSync(join(d, n + '.cmd'),
      `@echo off\r\nset > "%~dp0${n}.env"\r\necho(%*> "%~dp0${n}.argv"\r\necho done> "%~dp0${n}.done"\r\nexit /b 0\r\n`, 'utf8');
    const out = (ext) => shq(join(d, `${n}.${ext}`));
    writeFileSync(join(d, n),
      `#!/bin/sh\n/usr/bin/env > ${out('env')}\nprintf '%s ' "$@" > ${out('argv')}\necho done > ${out('done')}\n`, 'utf8');
    try { chmodSync(join(d, n), 0o755); } catch {}
  }
  return d;
}

function readEnvFile(p) {
  const map = new Map();
  for (const l of readFileSync(p, 'utf8').split(/\r?\n/)) {
    const i = l.indexOf('=');
    if (i > 0) map.set(winFold(l.slice(0, i)), l.slice(i + 1));
  }
  return map;
}

// Runs a launcher (default: the repo's) live in `proj` with the recorder stubs. Returns the process
// result and what each stub saw ({ env: Map, argv: string } or null when it never ran).
function runRecorded({ launcherPath = launcher, proj, args = [], env: extraEnv = {}, waitFor = [], shims: given = null }) {
  const shims = given || makeRecorderShims();
  const fake = join(shims, 'no-tile-result.json');   // absent on purpose: pair mode reports 'unknown'
  try {
    const env = {
      PATH: shims,
      PATHEXT: '.COM;.EXE;.BAT;.CMD',
      USERPROFILE: proj, HOME: proj,
      CC_TILE_FAKE_RESULT: fake,
      ...(IS_WIN ? { SystemRoot: process.env.SystemRoot, ComSpec: process.env.ComSpec } : {}),
      TEMP: process.env.TEMP || tmpdir(), TMP: process.env.TMP || tmpdir(),
      ...extraEnv,
    };
    const res = spawnSync(process.execPath, [launcherPath, ...args], { cwd: proj, env, encoding: 'utf8' });
    const seen = {};
    for (const n of ['claude', 'code']) {
      const done = join(shims, `${n}.done`);
      if (waitFor.includes(n)) { const until = Date.now() + 10000; while (!existsSync(done) && Date.now() < until) sleepMs(50); }
      // skip-guards: not a skip — a stub that never ran is recorded as null, and the rows assert on that.
      seen[n] = existsSync(done)
        ? { env: readEnvFile(join(shims, `${n}.env`)), argv: readFileSync(join(shims, `${n}.argv`), 'utf8').trim() }
        : null;
    }
    return { res, seen };
  } finally {
    if (!given) rmTree(shims);
  }
}

function newProj() {
  const proj = mkdtempSync(join(tmpdir(), 'ccl-sproj-'));
  mkdirSync(join(proj, '.desk'), { recursive: true });
  writeFileSync(join(proj, '.desk', 'session-identity.json'), JSON.stringify(IDENT), 'utf8');
  return proj;
}

// A copy of the launcher and the title module beside it in a folder of its own, with the list file in
// the given state — so the no-valid-file rows never touch the repo's list. A missing module is a build
// gap: readFileSync throws and the row fails. The folder is resolved because the launcher names its
// list from its own resolved location (Node realpaths the main module): on macOS the temp folder
// /var/… is a symlink to /private/var/…. Plain realpathSync, not .native, is the resolver Node uses
// for the main module, so the expected path matches it on every OS (.native would also expand
// Windows 8.3 short names, which Node does not).
function launcherCopy(listBytes) {
  const d = realpathSync(mkdtempSync(join(tmpdir(), 'ccl-copy-')));
  writeFileSync(join(d, 'claude-launch.mjs'), readFileSync(launcher));
  writeFileSync(join(d, 'session-title.mjs'), readFileSync(TITLE_MODULE));
  // The title module imports the session-name sanitizer beside it (title/log/Chrome sprint, item 1).
  writeFileSync(join(d, 'sanitize-name.mjs'), readFileSync(join(dirname(TITLE_MODULE), 'sanitize-name.mjs')));
  if (listBytes !== null) writeFileSync(join(d, 'session-env-scrub.json'), listBytes, 'utf8');
  return { dir: d, path: join(d, 'claude-launch.mjs'), list: join(d, 'session-env-scrub.json') };
}

const MARKERS_ON = { CLAUDE_CODE_CHILD_SESSION: '1', NO_COLOR: '1' };
const OPTOUTS_ON = { CC_SKIP_ONE: '1', CC_SKIP_TWO: '1' };
const hasPrefix = (m, p) => [...m.keys()].some((k) => k.startsWith(winFold(p)));

test('SE1 — launch: the Claude child loses every CC_SKIP_ variable and keeps Claude Code\'s own markers', () => {
  // Red if: the prefix rule is not applied to the child (CC_SKIP_ONE reaches it), or the names list is
  // applied to it too (CLAUDE_CODE_CHILD_SESSION / NO_COLOR vanish).
  const proj = newProj();
  try {
    const { res, seen } = runRecorded({ proj, args: ['--no-vscode'], env: { ...OPTOUTS_ON, ...MARKERS_ON } });
    assert.equal(res.status, 0, res.stderr);
    assert.equal(res.stderr, '', 'a valid list prints nothing');
    assert.ok(seen.claude, 'the claude stub ran');
    assert.ok(!hasPrefix(seen.claude.env, 'CC_SKIP_'), `no CC_SKIP_ variable reaches claude: ${[...seen.claude.env.keys()].filter((k) => k.startsWith('CC_SKIP')).join(', ')}`);
    assert.equal(seen.claude.env.get(winFold('CLAUDE_CODE_CHILD_SESSION')), '1', 'Claude Code\'s own marker still reaches it');
    assert.equal(seen.claude.env.get(winFold('NO_COLOR')), '1', 'listed names are not applied to the Claude child');
    assert.equal(seen.code, null, '--no-vscode: no VS Code');
  } finally { rmTree(proj); }
});

// The title markers a second-home session's shell carries (the launcher's own two keys). Fix F4
// (261004 [G2.5]): they belong to the launch that set them, so they never reach VS Code — a bare
// `claude` in its terminal runs on the primary home and must not label itself as the other one.
const TITLE_MARKERS_ON = { CC_TITLE_PREFIX: '\u{1F7EA}', CC_TITLE_SUFFIX: '\u00B7s' };

test('SE2 — pair mode: VS Code gets none of the listed names, no CC_SKIP_ variable and no title marker, and keeps the rest', () => {
  // Red if: the VS Code spawn passes no `env` (it inherits everything), scrubs by names only, or lets
  // CC_TITLE_PREFIX / CC_TITLE_SUFFIX through (F4).
  const proj = newProj();
  try {
    const every = Object.fromEntries(SCRUB_LIST.names.map((n) => [n, 'x']));
    const { res, seen } = runRecorded({ proj, args: ['--pair-vscode'], env: { ...every, ...OPTOUTS_ON, ...MARKERS_ON, ...TITLE_MARKERS_ON, CLAUDE_CONFIG_DIR: join(proj, 'second-home') }, waitFor: ['code'] });
    assert.equal(res.status, 0, res.stderr);
    assert.ok(seen.code, 'the code stub ran (detached) within 10 s');
    for (const n of SCRUB_LIST.names) assert.ok(!seen.code.env.has(winFold(n)), `${n} must not reach VS Code`);
    assert.ok(!hasPrefix(seen.code.env, 'CC_SKIP_'), 'no CC_SKIP_ variable reaches VS Code');
    for (const n of Object.keys(TITLE_MARKERS_ON)) assert.ok(!seen.code.env.has(winFold(n)), `${n} must not reach VS Code`);
    assert.ok(!seen.code.env.has(winFold('CLAUDE_CONFIG_DIR')), 'CLAUDE_CONFIG_DIR must not reach VS Code');
    for (const keep of ['PATH', 'TEMP', ...(IS_WIN ? ['PATHEXT'] : [])]) {
      assert.ok(seen.code.env.has(winFold(keep)), `${keep} still reaches VS Code — the scrub removes only the list`);
    }
  } finally { rmTree(proj); }
});

test('SE3 — Windows: a lower-case opt-out or marker is matched case-insensitively', { skip: IS_WIN ? false : 'environment names are case-sensitive off Windows' }, () => {
  // Red if: matching is case-sensitive on Windows. (The Claude child keeps `no_color`: names are not
  // applied to it, as SE1 pins; it loses the lower-case opt-out.)
  const proj = newProj();
  try {
    const env = { cc_skip_handover_pickup: '1', no_color: '1' };
    const launch = runRecorded({ proj, args: ['--no-vscode'], env });
    assert.ok(launch.seen.claude, 'the claude stub ran');
    assert.ok(!launch.seen.claude.env.has('CC_SKIP_HANDOVER_PICKUP'), 'a lower-case CC_SKIP_ variable does not reach claude');
    const pair = runRecorded({ proj, args: ['--pair-vscode'], env, waitFor: ['code'] });
    assert.ok(pair.seen.code, 'the code stub ran');
    assert.ok(!pair.seen.code.env.has('CC_SKIP_HANDOVER_PICKUP'), 'a lower-case CC_SKIP_ variable does not reach VS Code');
    assert.ok(!pair.seen.code.env.has('NO_COLOR'), 'a lower-case listed name does not reach VS Code');
  } finally { rmTree(proj); }
});

test('SE4 — CLAUDE_CONFIG_DIR keeps its own rule for the Claude child, and neither it nor a title marker reaches VS Code', () => {
  // Red if: the scrub overrides the --config-dir delta, the inherited value reaches claude without the
  // flag, or CLAUDE_CONFIG_DIR, CC_TITLE_PREFIX or CC_TITLE_SUFFIX leaks to VS Code (F4: the home and
  // its markers travel together, so VS Code gets neither).
  const proj = newProj();
  const cfg = mkdtempSync(join(tmpdir(), 'ccl-cfg-'));
  try {
    const inherited = { CLAUDE_CONFIG_DIR: join(proj, 'inherited-home'), ...TITLE_MARKERS_ON };
    const withFlag = runRecorded({ proj, args: ['--no-vscode', '--config-dir', cfg], env: inherited });
    assert.equal(withFlag.seen.claude.env.get(winFold('CLAUDE_CONFIG_DIR')), resolve(cfg), '--config-dir sets it for the child');
    const without = runRecorded({ proj, args: ['--no-vscode'], env: inherited });
    assert.ok(!without.seen.claude.env.has(winFold('CLAUDE_CONFIG_DIR')), 'without the flag the child gets none');
    for (const args of [['--pair-vscode'], ['--pair-vscode', '--config-dir', cfg]]) {
      const pair = runRecorded({ proj, args, env: inherited, waitFor: ['code'] });
      assert.ok(pair.seen.code, `the code stub ran (${args.join(' ')})`);
      assert.ok(!pair.seen.code.env.has(winFold('CLAUDE_CONFIG_DIR')), `VS Code gets no CLAUDE_CONFIG_DIR (${args.join(' ')})`);
      for (const n of Object.keys(TITLE_MARKERS_ON)) assert.ok(!pair.seen.code.env.has(winFold(n)), `VS Code gets no ${n} (${args.join(' ')})`);
    }
  } finally { rmTree(proj); rmTree(cfg); }
});

// LN-1–LN-4 — the launch name (CC_LAUNCH_NAME). A fresh launch exports the exact `--name` it passed,
// a resume exports '', and the key is always written, so an in-session hook can tell the launch name
// from a name chosen later and a launch never inherits another launch's value. VS Code never gets it.
// The values here are the file's generic projx / P / ·s.

test('LN-1 — a fresh launch records its exact --name in CC_LAUNCH_NAME, unmarked and marked', () => {
  // Red if: the recorded value differs from the --name argv value by a single byte (markers included).
  for (const args of [[], ['--title-prefix', 'P', '--title-suffix', '·s']]) {
    const { plan } = runLauncher({ workspaces: [], identity: IDENT, args });
    const at = plan.claude.argv.indexOf('--name');
    assert.ok(at > 0, `${args.join(' ') || 'bare cc'}: --name is passed`);
    assert.equal(plan.claude.envDelta.CC_LAUNCH_NAME, plan.claude.argv[at + 1], `${args.join(' ') || 'bare cc'}: CC_LAUNCH_NAME is the --name value`);
  }
  const core = coreTitle();
  const { plan } = runLauncher({ workspaces: [], identity: IDENT, args: ['--title-prefix', 'P', '--title-suffix', '·s'] });
  assert.equal(plan.claude.envDelta.CC_LAUNCH_NAME, `P ${core} ·s`, 'the markers are part of the recorded name');
});

test('LN-2 — a resume records an empty CC_LAUNCH_NAME: the key is present, and no --name is passed', () => {
  // Red if: a resume leaves the key out (the child would inherit an ambient value) or records a name.
  for (const args of [['-r', 'abc'], ['--resume=abc'], ['-c'], ['--continue']]) {
    const { plan } = runLauncher({ workspaces: [], identity: IDENT, args });
    assert.ok(Object.hasOwn(plan.claude.envDelta, 'CC_LAUNCH_NAME'), `${args.join(' ')}: the key is written`);
    assert.equal(plan.claude.envDelta.CC_LAUNCH_NAME, '', `${args.join(' ')}: empty`);
    assert.ok(!plan.claude.argv.includes('--name'), `${args.join(' ')}: no --name`);
  }
});

const STALE_LAUNCH = { CC_LAUNCH_NAME: 'stale/name' };

test('LN-3 — an inherited CC_LAUNCH_NAME is overwritten: in the delta, and in the real child environment', () => {
  // Red if: the launcher reads or keeps the ambient value (the L19 bug, for the launch name).
  const fresh = runLauncher({ workspaces: [], identity: IDENT, env: STALE_LAUNCH }).plan;
  assert.equal(fresh.claude.envDelta.CC_LAUNCH_NAME, fresh.launch.title, 'a fresh launch: its own title');
  const resumed = runLauncher({ workspaces: [], identity: IDENT, env: STALE_LAUNCH, args: ['-r', 'abc'] }).plan;
  assert.equal(resumed.claude.envDelta.CC_LAUNCH_NAME, '', 'a resume: empty');
  const proj = newProj();
  try {
    const live = runRecorded({ proj, args: ['--no-vscode'], env: STALE_LAUNCH });
    assert.equal(live.res.status, 0, live.res.stderr);
    assert.ok(live.seen.claude, 'the claude stub ran');
    assert.equal(live.seen.claude.env.get(winFold('CC_LAUNCH_NAME')), IDENT.name, 'the child sees this launch\'s own name (a non-git folder: the identity name)');
    const liveResume = runRecorded({ proj, args: ['--no-vscode', '-r', 'abc'], env: STALE_LAUNCH });
    assert.equal(liveResume.res.status, 0, liveResume.res.stderr);
    assert.ok(liveResume.seen.claude, 'the claude stub ran (resume)');
    const v = liveResume.seen.claude.env.get(winFold('CC_LAUNCH_NAME'));
    assert.notEqual(v, 'stale/name', 'never the inherited value');
    assert.equal(v ?? '', '', 'empty (a shell may drop an empty variable altogether)');
  } finally { rmTree(proj); }
});

test('LN-4 — VS Code never receives CC_LAUNCH_NAME: it is on the VS Code scrub list, and the code stub\'s env lacks it', () => {
  // Red if: the scrub list for VS Code omits CC_LAUNCH_NAME (a `claude` typed in its terminal would
  // inherit a launch name that is not its own).
  const { plan } = runLauncher({ workspaces: [], identity: IDENT, args: ['--pair-vscode'] });
  assert.ok(plan.vscode.envScrub && plan.vscode.envScrub.names.includes('CC_LAUNCH_NAME'), `the VS Code scrub names include CC_LAUNCH_NAME: ${JSON.stringify(plan.vscode.envScrub)}`);
  const proj = newProj();
  try {
    const pair = runRecorded({ proj, args: ['--pair-vscode'], env: { CC_LAUNCH_NAME: 'x' }, waitFor: ['code'] });
    assert.equal(pair.res.status, 0, pair.res.stderr);
    assert.ok(pair.seen.code, 'the code stub ran (detached) within 10 s');
    assert.ok(!pair.seen.code.env.has(winFold('CC_LAUNCH_NAME')), 'CC_LAUNCH_NAME must not reach VS Code');
  } finally { rmTree(proj); }
});

test('SE5 — no valid list: the launch proceeds exactly as with one, removes nothing, and prints one stderr line', () => {
  // Red if: a missing/invalid list fails the launch, changes the claude argv, removes anything, or
  // prints zero or two lines (or a different line).
  const proj = newProj();
  try {
    const ref = runRecorded({ proj, args: ['--no-vscode'], env: OPTOUTS_ON });
    assert.ok(ref.seen.claude, 'the in-repo launch reached claude');
    for (const [what, bytes] of SCRUB_INVALID) {
      const copy = launcherCopy(bytes);
      try {
        const run = runRecorded({ launcherPath: copy.path, proj, args: ['--no-vscode'], env: OPTOUTS_ON });
        assert.equal(run.res.status, ref.res.status, `${what}: same exit code as with a valid list`);
        assert.ok(run.seen.claude, `${what}: claude is still launched`);
        // The in-repo launcher loads the drop-file mod beside it (home/drop-file), which this
        // copy has no folder for; that pair is the only difference the folder makes. Re-pinned on purpose.
        const noDrop = (a) => String(a).replace(/ --plugin-dir "?[^"\s]*[\\/]drop-file"?/, '');
        assert.equal(noDrop(run.seen.claude.argv), noDrop(ref.seen.claude.argv), `${what}: same claude argv`);
        assert.equal(run.seen.claude.env.get(winFold('CC_SKIP_ONE')), '1', `${what}: nothing is removed — the opt-out still reaches claude`);
        const lines = run.res.stderr.split(/\r?\n/).filter(Boolean);
        assert.equal(lines.length, 1, `${what}: exactly one stderr line, got ${JSON.stringify(run.res.stderr)}`);
        assert.equal(lines[0], missingLine(copy.list), `${what}: the spec's line, naming the copy's list path`);
      } finally { rmTree(copy.dir); }
    }
  } finally { rmTree(proj); }
});

test('SE6 — the missing-list line prints once per launch: on the spawning paths, never on --print-title, --print-tabcolor or the dry run', () => {
  // Red if: the line prints on a seam the `cc` shell function calls around every launch (it would
  // then show three times), or it is missing from launch or pair mode.
  const proj = newProj();
  const copy = launcherCopy(null);
  try {
    for (const [label, args, extra] of [
      ['--print-title', ['--print-title'], {}],
      ['--print-tabcolor', ['--print-tabcolor'], { WT_SESSION: 'x' }],
      ['the dry run', [], { CC_LAUNCH_DRYRUN: '1' }],
    ]) {
      const { res } = runRecorded({ launcherPath: copy.path, proj, args, env: extra });
      assert.equal(res.status, 0, `${label}: ${res.stderr}`);
      assert.equal(res.stderr, '', `${label}: no missing-list line`);
    }
    for (const [label, args, waitFor] of [['launch', ['--no-vscode'], []], ['pair mode', ['--pair-vscode'], ['code']]]) {
      const { res } = runRecorded({ launcherPath: copy.path, proj, args, waitFor });
      const lines = res.stderr.split(/\r?\n/).filter(Boolean);
      assert.deepEqual(lines, [missingLine(copy.list)], `${label}: exactly the one line`);
    }
  } finally { rmTree(copy.dir); rmTree(proj); }
});

test('SE7 — the dry-run plan carries the rule (names, prefixes), identical whatever the shell carries', () => {
  // Red if: the plan lists the variables that happened to be present (two shells → two plans), or it
  // drops the rule, or it claims the names list for the Claude child.
  const proj = newProj();
  try {
    const every = Object.fromEntries([...SCRUB_LIST.names.map((n) => [n, 'x']), ['CC_SKIP_ONE', '1']]);
    const shims = makeRecorderShims();   // one stub folder for both runs: the plan names the stub's path
    const plans = [every, {}].map((env) => {
      const { res } = runRecorded({ proj, shims, args: [], env: { CC_LAUNCH_DRYRUN: '1', CC_VSCODE: '1', ...env } });
      assert.equal(res.status, 0, res.stderr);
      return res.stdout;
    });
    assert.equal(plans[0], plans[1], 'the plan is byte-equal between a shell carrying every listed variable and one carrying none');
    const plan = JSON.parse(plans[1].trim().split('\n').pop());
    const all = JSON.stringify(plan);
    for (const n of SCRUB_LIST.names) assert.ok(all.includes(`"${n}"`), `the plan names the rule's ${n}`);
    assert.ok(all.includes('"CC_SKIP_"'), 'the plan names the CC_SKIP_ prefix');
    // Where the rule sits is the implementer's choice; every subtree under a key naming the Claude
    // spawn must, between them, carry the prefix and never the names list.
    const claudeParts = [];
    (function walk(o) {
      if (!o || typeof o !== 'object') return;
      for (const [k, v] of Object.entries(o)) { if (/claude/i.test(k)) claudeParts.push(JSON.stringify(v)); walk(v); }
    })(plan);
    assert.ok(claudeParts.some((s) => s.includes('"CC_SKIP_"')), 'a rule for the Claude spawn is reported, naming the prefix');
    assert.ok(!claudeParts.some((s) => s.includes('"NO_COLOR"')), 'the Claude spawn\'s rule does not claim the names list');
    rmTree(shims);
  } finally { rmTree(proj); }
});

test('SE8 — the list file is the spec\'s exact content: identifiers only, the nine names in order, one prefix', () => {
  // Red if: an entry is added, dropped or reordered, the comment drifts, or a name stops being a plain
  // identifier (the PowerShell readers splice entries into a command a new shell runs).
  assert.ok(existsSync(SCRUB_FILE_IN_REPO), 'home/session-env-scrub.json sits beside the launcher');
  const parsed = JSON.parse(readFileSync(SCRUB_FILE_IN_REPO, 'utf8').replace(/^\uFEFF/, ''));
  assert.deepEqual(parsed, SCRUB_LIST, 'parsed content deep-equals the spec');
  assert.equal(parsed.comment, SCRUB_LIST.comment, 'the comment string is byte-equal');
  for (const e of [...parsed.names, ...parsed.prefixes]) assert.match(e, /^[A-Za-z_][A-Za-z0-9_]*$/, `${e} is an identifier`);
  // The names are the pre-sprint relaunch scrub's list minus its two opt-outs, in the same order —
  // pinned literally so a drift in either place shows here.
  assert.deepEqual(parsed.names, ['CLAUDE_CODE_CHILD_SESSION', 'NO_COLOR', 'CLAUDECODE', 'CLAUDE_CODE_SESSION_ID',
    'CLAUDE_CODE_BRIDGE_SESSION_ID', 'CLAUDE_CODE_ENTRYPOINT', 'CLAUDE_PID', 'GIT_TERMINAL_PROMPT', 'CLAUDE_CONFIG_DIR']);
  assert.deepEqual(parsed.prefixes, ['CC_SKIP_']);
});
// --- the launcher titles through the shared module (rows LT1, LT2) -------------------------------
// The title's four rules (identity read, base name, branch, title) live in home/session-title.mjs;
// the launcher calls it. LT1 pins that the launcher's --print-title and the module's command line
// agree for every repository shape; LT2 pins that the move changed no title the launcher printed
// before, except the intended identity-read cases. These rows need real git, so they build their own
// throwaway repositories with a hermetic git environment instead of using runLauncher's shim PATH.

const LT_ROOT = mkdtempSync(join(tmpdir(), 'ccl-lt-'));
const LT_HOME = join(LT_ROOT, '_home');
mkdirSync(LT_HOME, { recursive: true });
process.on('exit', () => { try { rmSync(LT_ROOT, { recursive: true, force: true }); } catch {} });

function ltEnv(extra = {}) {
  const env = { ...process.env };
  for (const k of Object.keys(env)) {
    if (/^(CC_TITLE_PREFIX|CC_TITLE_SUFFIX|CC_LAUNCH_NAME|CLAUDE_PROJECT_DIR|CC_LAUNCH_DRYRUN|GIT_DIR|GIT_WORK_TREE|GIT_CEILING_DIRECTORIES)$/i.test(k)) delete env[k];
  }
  return { ...env, GIT_CONFIG_NOSYSTEM: '1', HOME: LT_HOME, USERPROFILE: LT_HOME, GIT_CEILING_DIRECTORIES: LT_ROOT, ...extra };
}
function ltGit(cwd, ...args) {
  const r = spawnSync('git', ['-c', 'user.name=qa', '-c', 'user.email=qa@x', ...args], { cwd, env: ltEnv(), encoding: 'utf8' });
  assert.equal(r.status, 0, `git ${args.join(' ')}: ${r.stderr}`);
  return r.stdout.trim();
}
let ltSeq = 0;
function ltDir(leaf) { const d = join(LT_ROOT, String(++ltSeq), leaf); mkdirSync(d, { recursive: true }); return d; }
function ltRepo(leaf, { branch = 'main', commit = true, origin = null } = {}) {
  const d = ltDir(leaf);
  ltGit(d, 'init', '-q', '-b', branch);
  if (origin) ltGit(d, 'remote', 'add', 'origin', origin);
  if (commit) { writeFileSync(join(d, 'f.txt'), 'x\n'); ltGit(d, 'add', 'f.txt'); ltGit(d, 'commit', '-q', '-m', 'init'); }
  return d;
}
function ltIdentity(dir, sub, raw) {
  mkdirSync(join(dir, sub), { recursive: true });
  writeFileSync(join(dir, sub, 'session-identity.json'), typeof raw === 'string' ? raw : JSON.stringify(raw), 'utf8');
  return dir;
}

// Every repository and identity shape the module rows cover.
function ltShapes() {
  const shapes = [];
  shapes.push(['no repo, no identity', ltDir('plain')]);
  shapes.push(['repo on main, named', ltIdentity(ltRepo('named'), '.desk', { name: 'env' })]);
  shapes.push(['origin https slug', ltRepo('o-https', { origin: 'https://x/y/proj.git' })]);
  shapes.push(['origin scp slug', ltRepo('o-scp', { origin: 'git@host:a/proj' })]);
  shapes.push(['origin with a trailing slash', ltRepo('o-slash', { origin: 'https://x/y/proj/' })]);
  const none = ltRepo('o-none');
  shapes.push(['no origin', none]);
  const sub = join(none, 'deeper'); mkdirSync(sub, { recursive: true });
  shapes.push(['a subfolder of a repo', sub]);
  const det = ltRepo('detached'); ltGit(det, 'checkout', '-q', '--detach');
  shapes.push(['detached HEAD', det]);
  shapes.push(['unborn branch', ltRepo('unborn', { branch: 'trunk', commit: false })]);
  const wtMain = ltRepo('wt-main', { origin: 'https://x/y/proj.git' });
  const wt = join(dirname(wtMain), 'wt-feat'); ltGit(wtMain, 'worktree', 'add', '-q', '-b', 'feat', wt);
  shapes.push(['a worktree with a remote', wt]);
  const wtMain2 = ltRepo('wt-main2');
  const wt2 = join(dirname(wtMain2), 'wt-feat2'); ltGit(wtMain2, 'worktree', 'add', '-q', '-b', 'feat', wt2);
  shapes.push(['a worktree without a remote', wt2]);
  shapes.push(['legacy-only identity', ltIdentity(ltDir('legacy'), '.claude', { name: 'legacyname' })]);
  for (const [label, raw] of [['"hello"', '"hello"'], ['42', '42'], ['[1,2]', '[1,2]'], ['{}', '{}']]) {
    const d = ltIdentity(ltDir('bad-desk'), '.desk', raw);
    shapes.push([`.desk holding ${label} beside a named .claude`, ltIdentity(d, '.claude', { name: 'legacyname' })]);
  }
  shapes.push(['blank identity name', ltIdentity(ltRepo('blank'), '.desk', { name: '   ' })]);
  return shapes;
}

function printTitle(launcherPath, cwd, args = []) {
  const r = spawnSync(process.execPath, [launcherPath, ...args, '--print-title'], { cwd, env: ltEnv(), encoding: 'utf8' });
  assert.equal(r.status, 0, `--print-title exited ${r.status}: ${r.stderr}`);
  return r.stdout;
}

test('LT1 — for every repository shape, the launcher\'s --print-title equals the module\'s /rename line minus `/rename `', () => {
  // Red if: the launcher keeps any rule of its own (its identity read, base chain, branch or join),
  // so the tab title and the paste-ready line can drift apart.
  assert.ok(existsSync(TITLE_MODULE), 'home/session-title.mjs exists beside the launcher');
  for (const [label, dir] of ltShapes()) {
    const tab = printTitle(launcher, dir, ['--title-prefix', '[P]', '--title-suffix', '[S]']);
    const r = spawnSync(process.execPath, [TITLE_MODULE], { cwd: dir, env: ltEnv({ CC_TITLE_PREFIX: '[P]', CC_TITLE_SUFFIX: '[S]' }), encoding: 'utf8' });
    assert.equal(r.status, 0, `${label}: module exited ${r.status}: ${r.stderr}`);
    assert.equal(tab, r.stdout.replace(/\n$/, '').replace(/^\/rename /, ''), `${label}: the tab title and the module's line agree`);
    const plain = printTitle(launcher, dir);
    const r2 = spawnSync(process.execPath, [TITLE_MODULE], { cwd: dir, env: ltEnv(), encoding: 'utf8' });
    assert.equal(plain, r2.stdout.replace(/\n$/, '').replace(/^\/rename /, ''), `${label}: unmarked, too`);
  }
});

// The freeze ref of the sprint that moved the title into the module: its launcher is the "before".
const FREEZE_REF = 'e007d25';
function preChangeLauncher() {
  const r = spawnSync('git', ['show', `${FREEZE_REF}:home/claude-launch.mjs`], { cwd: join(here, '..'), encoding: 'utf8' });
  if (r.status !== 0 || !r.stdout) return null;
  const d = join(LT_ROOT, '_before');
  mkdirSync(d, { recursive: true });
  writeFileSync(join(d, 'claude-launch.mjs'), r.stdout, 'utf8');
  return join(d, 'claude-launch.mjs');
}

test('LT2 — the tab title is unchanged by the move, except the intended identity-read cases', (t) => {
  // Red if: the module changes a title the launcher printed before for a valid identity file or none
  // (base chain, branch, detached HEAD), or the intended fixes do not happen (a bare-value or array
  // .desk file must now yield the .claude name; a .desk `{}` must now take the chain).
  const before = preChangeLauncher();
  if (!before) { t.skip('the pre-change launcher is not in this checkout\'s history (the public kit)'); return; }
  const same = [
    ['a valid .desk identity', ltIdentity(ltRepo('v-desk'), '.desk', { name: 'deskname', color: 'purple' })],
    ['a valid legacy-only identity', ltIdentity(ltRepo('v-legacy'), '.claude', { name: 'legacyname' })],
    ['no identity file, in a repo', ltRepo('v-none', { origin: 'https://x/y/proj.git' })],
    ['no repo', ltDir('v-norepo')],
    ['detached HEAD', (() => { const d = ltRepo('v-det'); ltGit(d, 'checkout', '-q', '--detach'); return d; })()],
  ];
  // The base/branch separator changed from `@` to `/` after this freeze ref (2026-10-23), so the
  // pre-change title's one `@` (no fixture base contains one) is mapped to `/` before the compare.
  const sepNow = (s) => s.replace('@', '/');
  for (const [label, dir] of same) {
    for (const args of [[], ['--title-prefix', '[P]', '--title-suffix', '[S]']]) {
      assert.equal(printTitle(launcher, dir, args), sepNow(printTitle(before, dir, args)), `${label} ${args.join(' ')}: byte-identical to the pre-change title, separator aside`);
    }
  }
  for (const raw of ['"hello"', '42', '[1,2]']) {
    const d = ltIdentity(ltIdentity(ltDir('fix-desk'), '.desk', raw), '.claude', { name: 'legacyname' });
    assert.equal(printTitle(launcher, d), 'legacyname', `.desk holding ${raw}: the .claude name is now used`);
    // The pre-change read stopped at any value with own keys: a string or an array did, 42 did not.
    if (raw !== '42') assert.notEqual(printTitle(before, d), 'legacyname', `.desk holding ${raw}: a real difference from the pre-change title`);
  }
  const empty = ltIdentity(ltIdentity(ltDir('fix-empty'), '.desk', '{}'), '.claude', { name: 'legacyname' });
  assert.equal(printTitle(launcher, empty), 'fix-empty', '.desk `{}` is an identity with no name: the chain, not the legacy file');
  assert.equal(printTitle(before, empty), 'legacyname', 'the pre-change launcher fell through to the legacy file here');
});

// ═════════════════════════════════════════════════════════════════════════════════════════════════
// ET1–ET13 — the tab keeps the session's final name after Claude Code exits
// Spec:      docs/261008-title-log-chrome-sprint-spec.md item 1 (frozen at [G1], f47e3c0)
// Test plan: docs/261008-title-log-chrome-sprint-test-plan.md §3.1; acceptance examples AE-1.1–AE-1.11
//
// The launcher end to end, with a STUB in place of Claude Code. The stub is `claude.cmd` → node stub.mjs
// (POSIX: `claude` → exec node stub.mjs), scripted by a plan file named in STUB_PLAN. It writes the
// registry entry Claude Code writes, keyed by the pid the launcher spawned (on Windows the launcher's
// direct child is the cmd.exe running the shim, which is the stub's parent), appends `custom-title`
// lines to a transcript under <--config-dir>/projects/, sleeps, deletes the entry and exits.
//
// A FAKE SHELL stands in for the `cc` function's pwsh: a node process that runs the launcher (launch),
// then the launcher with `--print-title` and the same arguments, and reports both. The two runs are its
// direct children, as they are the pwsh's under `cc` — which is what the exit-title file is keyed by.
//
// Every row runs in its own sandbox: TEMP/TMP, USERPROFILE/HOME, the config home and the project are
// all inside it, so no row reads or writes a real shell's exit-title file. Markers are [P] / [S].
// The launch title in every row is `[P] projx [S]` (identity name, no git repository).
// ═════════════════════════════════════════════════════════════════════════════════════════════════

const ET_WIN = process.platform === 'win32';
const ET_SKIP_WIN = ET_WIN ? false : 'Windows-only: the exit-title file is written on Windows only (spec step 3)';
const ET_ARGS = (cfg) => ['--config-dir', cfg, '--title-prefix', '[P]', '--title-suffix', '[S]', '--no-vscode'];
const ET_LAUNCH_TITLE = '[P] projx [S]';

const STUB_SRC = String.raw`
import { readFileSync, writeFileSync, appendFileSync, rmSync, mkdirSync, existsSync } from 'node:fs';
import { join } from 'node:path';
const plan = JSON.parse(readFileSync(process.env.STUB_PLAN, 'utf8'));
const cfg = process.env.CLAUDE_CONFIG_DIR;
const key = process.platform === 'win32' ? process.ppid : process.pid;
const sleep = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
const rec = { argv: process.argv.slice(2), key, watch: [] };
const save = () => { if (plan.record) writeFileSync(plan.record, JSON.stringify(rec)); };
const folder = join(cfg, 'projects', plan.folder || 'proj-folder');
let sid = null;
for (const st of plan.steps) {
  const s = st.sessionId || sid;
  if (st.op === 'register') {
    sid = st.sessionId;
    mkdirSync(join(cfg, 'sessions'), { recursive: true });
    writeFileSync(join(cfg, 'sessions', key + '.json'), JSON.stringify({ pid: key, sessionId: sid, cwd: process.cwd(), name: st.name, nameSource: 'user', kind: 'interactive' }));
  } else if (st.op === 'title') {
    mkdirSync(folder, { recursive: true });
    appendFileSync(join(folder, s + '.jsonl'), JSON.stringify({ type: 'custom-title', customTitle: st.name, sessionId: s }) + '\n');
  } else if (st.op === 'line') {
    mkdirSync(folder, { recursive: true });
    appendFileSync(join(folder, s + '.jsonl'), JSON.stringify({ type: 'user', message: { content: 'x' }, sessionId: s }) + '\n');
  } else if (st.op === 'sleep') {
    sleep(st.ms);
  } else if (st.op === 'unregister') {
    rmSync(join(cfg, 'sessions', key + '.json'), { force: true });
  } else if (st.op === 'watch') {
    rec.watch.push(existsSync(process.env.STUB_WATCH || '')); save();
  } else if (st.op === 'mark') {
    writeFileSync(st.file, 'm');
  } else if (st.op === 'exit') {
    save(); process.exit(st.code);
  }
}
save();
process.exit(0);
`;

// The fake shell. argv: <launcher> <script.json>. The script is a list of actions run in order:
//   { launch: [...args], env?, killAfterMarker? }  the launch (its tree killed once the marker exists)
//   { printTitle: [...args] }                      `--print-title`, its stdout kept
//   { seed: { title, configDir, titlePrefix, titleSuffix, ageMs? } }
//                                                  a matching exit-title file for THIS shell's pid
//   { check: true }                                whether this shell's exit-title file exists
// It prints one JSON line: { pid, results }.
const SHELL_SRC = String.raw`
import { spawnSync, spawn, execFileSync } from 'node:child_process';
import { writeFileSync, existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
const [launcher, scriptPath] = process.argv.slice(2);
const script = JSON.parse(readFileSync(scriptPath, 'utf8'));
const file = join(tmpdir(), 'cc-exit-title-' + process.pid + '.json');
const results = [];
const sleep = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
for (const a of script) {
  if (a.seed) {
    writeFileSync(file, JSON.stringify({ title: a.seed.title, cwd: process.cwd(), configDir: a.seed.configDir, titlePrefix: a.seed.titlePrefix, titleSuffix: a.seed.titleSuffix, writtenAt: Date.now() - (a.seed.ageMs || 0) }));
    results.push({ seeded: file, bytes: readFileSync(file, 'utf8') });
  } else if (a.check) {
    const exists = existsSync(file);
    results.push({ exists, bytes: exists ? readFileSync(file, 'utf8') : null });
  } else if (a.printTitle) {
    const r = spawnSync(process.execPath, [launcher, ...a.printTitle, '--print-title'], { encoding: 'utf8' });
    results.push({ title: r.stdout, status: r.status, stderr: r.stderr });
  } else if (a.launch) {
    const env = { ...process.env, STUB_WATCH: file, ...(a.env || {}) };
    if (!a.killAfterMarker) {
      const r = spawnSync(process.execPath, [launcher, ...a.launch], { encoding: 'utf8', env, stdio: ['ignore', 'pipe', 'pipe'] });
      results.push({ status: r.status, stdout: r.stdout, stderr: r.stderr });
    } else {
      const c = spawn(process.execPath, [launcher, ...a.launch], { env, stdio: 'ignore' });
      const end = Date.now() + 20000;
      while (!existsSync(a.killAfterMarker) && Date.now() < end) sleep(20);
      try { execFileSync('taskkill', ['/T', '/F', '/PID', String(c.pid)], { stdio: 'ignore' }); } catch {}
      sleep(300);
      results.push({ killed: true, markerSeen: existsSync(a.killAfterMarker) });
    }
  }
}
process.stdout.write(JSON.stringify({ pid: process.pid, results }));
process.exit(0);
`;

function etSandbox() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'ccl-et-')));
  const sb = { root, shims: join(root, 'shims'), cfg: join(root, 'cfg'), tmp: join(root, 'tmp'), home: join(root, 'home'), proj: join(root, 'proj'), n: 0 };
  for (const d of [sb.shims, sb.cfg, sb.tmp, sb.home, sb.proj]) mkdirSync(d, { recursive: true });
  mkdirSync(join(sb.proj, '.desk'), { recursive: true });
  writeFileSync(join(sb.proj, '.desk', 'session-identity.json'), JSON.stringify({ name: 'projx' }), 'utf8');
  writeFileSync(join(sb.shims, 'stub.mjs'), STUB_SRC, 'utf8');
  writeFileSync(join(sb.root, 'shell.mjs'), SHELL_SRC, 'utf8');
  writeFileSync(join(sb.shims, 'claude.cmd'), `@"${process.execPath}" "%~dp0stub.mjs" %*\r\n`, 'utf8');
  writeFileSync(join(sb.shims, 'claude'), `#!/bin/sh\nexec "${process.execPath}" "$(dirname "$0")/stub.mjs" "$@"\n`, 'utf8');
  try { chmodSync(join(sb.shims, 'claude'), 0o755); } catch {}
  writeFileSync(join(sb.shims, 'code.cmd'), '@echo off\r\nexit /b 0\r\n', 'utf8');
  writeFileSync(join(sb.shims, 'code'), '#!/bin/sh\nexit 0\n', 'utf8');
  try { chmodSync(join(sb.shims, 'code'), 0o755); } catch {}
  return sb;
}
function etEnv(sb, extra = {}) {
  return {
    PATH: sb.shims, PATHEXT: '.COM;.EXE;.BAT;.CMD',
    USERPROFILE: sb.home, HOME: sb.home, TEMP: sb.tmp, TMP: sb.tmp, TMPDIR: sb.tmp,
    GIT_CEILING_DIRECTORIES: sb.root, GIT_CONFIG_NOSYSTEM: '1',
    ...(ET_WIN ? { SystemRoot: process.env.SystemRoot, ComSpec: process.env.ComSpec } : {}),
    ...extra,
  };
}
function etPlan(sb, steps) {
  const p = join(sb.root, `plan-${++sb.n}.json`);
  const record = join(sb.root, `record-${sb.n}.json`);
  writeFileSync(p, JSON.stringify({ steps, record }), 'utf8');
  return { path: p, record };
}
function etScript(sb, script) {
  const sp = join(sb.root, `script-${++sb.n}.json`);
  writeFileSync(sp, JSON.stringify(script), 'utf8');
  return sp;
}
// One fake shell over a script; returns { pid, results }.
function etShell(sb, script, env = {}) {
  const r = spawnSync(process.execPath, [join(sb.root, 'shell.mjs'), launcher, etScript(sb, script)], { cwd: sb.proj, env: etEnv(sb, env), encoding: 'utf8', timeout: 60000 });
  assert.equal(r.status, 0, `the fake shell exited ${r.status}: ${r.stderr}`);
  return JSON.parse(r.stdout);
}
function etShellAsync(sb, script, env = {}) {
  const sp = etScript(sb, script);
  return new Promise((res, rej) => {
    const c = spawnChild(process.execPath, [join(sb.root, 'shell.mjs'), launcher, sp], { cwd: sb.proj, env: etEnv(sb, env) });
    let out = '', err = '';
    c.stdout.on('data', (d) => { out += d; });
    c.stderr.on('data', (d) => { err += d; });
    c.on('close', (code) => (code === 0 ? res(JSON.parse(out)) : rej(new Error(`fake shell exited ${code}: ${err}`))));
  });
}
// A launch + `--print-title` for one stub plan, in a fresh fake shell.
function etRun(sb, steps, { env = {}, args = ET_ARGS(sb.cfg) } = {}) {
  const plan = etPlan(sb, steps);
  const out = etShell(sb, [{ launch: args, env: { STUB_PLAN: plan.path, ...env } }, { printTitle: args }], env);
  let record = null;
  try { record = JSON.parse(readFileSync(plan.record, 'utf8')); } catch { /* the stub never ran (a spawn error) */ }
  return { launch: out.results[0], title: out.results[1].title, record, shellPid: out.pid };
}
// Tear the sandbox down; returns the exit-title files left in its temp folder (expected: none).
function etTeardown(sb) {
  const left = readdirSync(sb.tmp).filter((f) => /^cc-exit-title-/.test(f));
  // A killed launcher's stub (ET7) can hold the project folder as its cwd for a moment after the kill.
  const deadline = Date.now() + 20000;
  for (;;) {
    try { rmSync(sb.root, { recursive: true, force: true }); break; } catch (e) {
      if (Date.now() > deadline) throw e;
      const until = Date.now() + 200;
      while (Date.now() < until) { /* no async seam in a sync teardown — a short spin */ }
    }
  }
  return left;
}

test('ET1 — a renamed session: the fake shell\'s --print-title prints the final name; the file is gone; no session id was passed (AE-1.1, AE-1.5)', { skip: ET_SKIP_WIN }, () => {
  // Red if: the poll never runs, or --print-title ignores the file.
  const sb = etSandbox();
  try {
    const r = etRun(sb, [
      { op: 'register', sessionId: 'sid-et1', name: ET_LAUNCH_TITLE },
      { op: 'title', name: ET_LAUNCH_TITLE },
      { op: 'sleep', ms: 1500 },
      { op: 'title', name: '[P] beta [S]' },
      { op: 'unregister' },
      { op: 'exit', code: 0 },
    ]);
    assert.equal(r.launch.status, 0, `the launch exited ${r.launch.status}: ${r.launch.stderr}`);
    assert.equal(r.title, '[P] beta [S]', 'the tab keeps the session\'s final name');
    assert.ok(r.record, 'the stub ran');
    assert.ok(!r.record.argv.some((a) => /^--session-id/.test(a)), `the launcher passed no session id (argv: ${JSON.stringify(r.record.argv)})`);
  } finally { assert.deepEqual(etTeardown(sb), [], 'no exit-title file is left behind'); }
});

test('ET1b — the session id changes mid-run (/clear, /resume): the title follows the session running at exit (AE-1.8)', { skip: ET_SKIP_WIN }, () => {
  // Red if: the launcher keeps the first id.
  const sb = etSandbox();
  try {
    const withTitle = etRun(sb, [
      { op: 'register', sessionId: 'sid-first', name: '[P] alpha [S]' },
      { op: 'title', name: '[P] alpha [S]' },
      { op: 'sleep', ms: 1300 },
      { op: 'register', sessionId: 'sid-second', name: '[P] gamma [S]' },
      { op: 'title', sessionId: 'sid-second', name: '[P] gamma [S]' },
      { op: 'sleep', ms: 1300 },
      { op: 'title', sessionId: 'sid-first', name: '[P] LATE-FIRST [S]' },
      { op: 'unregister' },
      { op: 'exit', code: 0 },
    ]);
    assert.equal(withTitle.title, '[P] gamma [S]', 'the second session\'s name; the first transcript\'s later rename is ignored');

    const noTitle = etRun(sb, [
      { op: 'register', sessionId: 'sid-third', name: '[P] alpha [S]' },
      { op: 'title', name: '[P] alpha [S]' },
      { op: 'sleep', ms: 1300 },
      { op: 'register', sessionId: 'sid-fourth', name: ET_LAUNCH_TITLE },
      { op: 'line', sessionId: 'sid-fourth' },
      { op: 'sleep', ms: 1300 },
      { op: 'unregister' },
      { op: 'exit', code: 0 },
    ]);
    assert.equal(noTitle.title, ET_LAUNCH_TITLE, 'the session at exit holds only the launch name → the launch title, never the pre-clear name');
  } finally { assert.deepEqual(etTeardown(sb), []); }
});

test('ET2 — never renamed: the launch title, byte-equal to a bare --print-title with no file (AE-1.4)', { skip: ET_SKIP_WIN }, () => {
  const sb = etSandbox();
  try {
    const r = etRun(sb, [
      { op: 'register', sessionId: 'sid-et2', name: ET_LAUNCH_TITLE },
      { op: 'title', name: ET_LAUNCH_TITLE },
      { op: 'sleep', ms: 1300 },
      { op: 'unregister' },
      { op: 'exit', code: 0 },
    ]);
    const bare = etShell(sb, [{ printTitle: ET_ARGS(sb.cfg) }]).results[0].title;
    assert.equal(bare, ET_LAUNCH_TITLE, 'the bare --print-title is the launch title');
    assert.equal(r.title, bare, 'byte-equal');
  } finally { assert.deepEqual(etTeardown(sb), []); }
});

test('ET3 — a rename in the last second: the transcript read after exit catches it (AE-1.7)', { skip: ET_SKIP_WIN }, () => {
  const sb = etSandbox();
  try {
    const r = etRun(sb, [
      { op: 'register', sessionId: 'sid-et3', name: ET_LAUNCH_TITLE },
      { op: 'title', name: ET_LAUNCH_TITLE },
      { op: 'sleep', ms: 1300 },
      { op: 'unregister' },
      { op: 'title', name: 'late' },
      { op: 'exit', code: 0 },
    ]);
    assert.equal(r.title, '[P] late [S]');
  } finally { assert.deepEqual(etTeardown(sb), []); }
});

test('ET4 — too short for one poll: no registry entry ever → the launch title', { skip: ET_SKIP_WIN }, () => {
  const sb = etSandbox();
  try {
    const r = etRun(sb, [{ op: 'title', sessionId: 'sid-et4', name: 'never-seen' }, { op: 'exit', code: 0 }]);
    assert.equal(r.title, ET_LAUNCH_TITLE);
  } finally { assert.deepEqual(etTeardown(sb), []); }
});

test('ET5 — two fake shells together, same cwd and config home, only the first renames: neither shows the other\'s name (AE-1.6)', { skip: ET_SKIP_WIN }, async () => {
  // Red if: the file is keyed by anything the two share (cwd, project folder), or the newest transcript wins.
  const sb = etSandbox();
  try {
    const a = etPlan(sb, [
      { op: 'register', sessionId: 'sid-alpha', name: ET_LAUNCH_TITLE },
      { op: 'title', name: ET_LAUNCH_TITLE },
      { op: 'sleep', ms: 1300 },
      { op: 'title', name: 'alpha' },
      { op: 'sleep', ms: 400 },
      { op: 'unregister' },
      { op: 'exit', code: 0 },
    ]);
    const b = etPlan(sb, [
      { op: 'register', sessionId: 'sid-bravo', name: ET_LAUNCH_TITLE },
      { op: 'title', name: ET_LAUNCH_TITLE },
      { op: 'sleep', ms: 2200 },
      { op: 'unregister' },
      { op: 'exit', code: 0 },
    ]);
    const args = ET_ARGS(sb.cfg);
    const [ra, rb] = await Promise.all([
      etShellAsync(sb, [{ launch: args, env: { STUB_PLAN: a.path } }, { printTitle: args }]),
      etShellAsync(sb, [{ launch: args, env: { STUB_PLAN: b.path } }, { printTitle: args }]),
    ]);
    assert.notEqual(ra.pid, rb.pid);
    assert.equal(ra.results[1].title, '[P] alpha [S]', 'tab A: its own name');
    assert.equal(rb.results[1].title, ET_LAUNCH_TITLE, 'tab B: the launch title, not tab A\'s name');
  } finally { assert.deepEqual(etTeardown(sb), []); }
});

test('ET6 — a stale file for this shell is deleted at launch start, before Claude Code runs (AE-1.9)', { skip: ET_SKIP_WIN }, () => {
  // Red if: the delete happens after the spawn's exit, or not at all.
  const sb = etSandbox();
  try {
    const plan = etPlan(sb, [{ op: 'watch' }, { op: 'sleep', ms: 2000 }, { op: 'watch' }, { op: 'exit', code: 0 }]);
    const args = ET_ARGS(sb.cfg);
    const out = etShell(sb, [
      { seed: { title: 'STALE', configDir: sb.cfg, titlePrefix: '[P]', titleSuffix: '[S]' } },
      { launch: args, env: { STUB_PLAN: plan.path } },
      { printTitle: args },
    ]);
    const rec = JSON.parse(readFileSync(plan.record, 'utf8'));
    assert.deepEqual(rec.watch, [false, false], 'while Claude Code runs, the stale file is already gone');
    assert.equal(out.results[2].title, ET_LAUNCH_TITLE, 'the tab never shows the stale name');
  } finally { assert.deepEqual(etTeardown(sb), []); }
});

test('ET7 — a launch killed while Claude Code runs, after an earlier launch left `alpha`: --print-title prints the launch title (AE-1.9)', { skip: ET_SKIP_WIN }, () => {
  const sb = etSandbox();
  try {
    const args = ET_ARGS(sb.cfg);
    const first = etPlan(sb, [
      { op: 'register', sessionId: 'sid-a7', name: ET_LAUNCH_TITLE },
      { op: 'sleep', ms: 1300 },
      { op: 'title', name: 'alpha' },
      { op: 'unregister' },
      { op: 'exit', code: 0 },
    ]);
    const marker = join(sb.root, 'sleeping');
    const second = etPlan(sb, [
      { op: 'register', sessionId: 'sid-b7', name: ET_LAUNCH_TITLE },
      { op: 'mark', file: marker },
      { op: 'sleep', ms: 8000 },
      { op: 'exit', code: 0 },
    ]);
    const out = etShell(sb, [
      { launch: args, env: { STUB_PLAN: first.path } },
      { check: true },
      { launch: args, env: { STUB_PLAN: second.path }, killAfterMarker: marker },
      { printTitle: args },
    ]);
    assert.equal(out.results[1].exists, true, 'precondition: the first (renamed) launch left its file');
    assert.equal(out.results[2].markerSeen, true, 'the second launch was killed while its Claude Code ran');
    assert.equal(out.results[3].title, ET_LAUNCH_TITLE, 'never `alpha`');
  } finally { assert.deepEqual(etTeardown(sb), []); }
});

test('ET8 — a 100-code-point name with an embedded escape: 80 code points ending in …, no control byte (AE-1.10)', { skip: ET_SKIP_WIN }, () => {
  // Plain `cc` (no markers), so the printed title is the sanitised name alone.
  const sb = etSandbox();
  try {
    const name = 'n\x1b[31m' + 'ș'.repeat(99);
    const r = etRun(sb, [
      { op: 'register', sessionId: 'sid-et8', name: 'projx' },
      { op: 'sleep', ms: 1300 },
      { op: 'title', name },
      { op: 'unregister' },
      { op: 'exit', code: 0 },
    ], { args: ['--config-dir', sb.cfg, '--no-vscode'] });
    const cps = Array.from(r.title);
    assert.equal(cps.length, 80, `80 code points (got ${cps.length}: ${JSON.stringify(r.title)})`);
    assert.equal(cps.at(-1), '…');
    assert.ok(!/[\x00-\x1f\x7f-\x9f]/.test(r.title), 'no control byte');
    assert.ok(r.title.startsWith('nșș'), 'the escape is stripped, the name kept');
  } finally { assert.deepEqual(etTeardown(sb), []); }
});

test('ET9 — exit codes: the child\'s code; a spawn error → 1 and the launch title; 0 → 0', { skip: ET_SKIP_WIN }, () => {
  const sb = etSandbox();
  try {
    assert.equal(etRun(sb, [{ op: 'exit', code: 7 }]).launch.status, 7, 'the stub\'s 7 is the launcher\'s 7');
    assert.equal(etRun(sb, [{ op: 'exit', code: 0 }]).launch.status, 0);
    const broken = etRun(sb, [{ op: 'exit', code: 0 }], { env: { ComSpec: join(sb.root, 'no-such-cmd.exe') } });
    assert.equal(broken.launch.status, 1, `a spawn error exits 1 (got ${broken.launch.status}): ${broken.launch.stderr}`);
    assert.ok(!/Unhandled|uncaught/i.test(broken.launch.stderr), `no unhandled crash: ${broken.launch.stderr}`);
    assert.equal(broken.title, ET_LAUNCH_TITLE);
  } finally { assert.deepEqual(etTeardown(sb), []); }
});

test('ET10 — pair mode and the dry-run seam neither write nor delete the exit-title file', { skip: ET_SKIP_WIN }, () => {
  const sb = etSandbox();
  try {
    const fake = join(sb.root, 'tile.json');
    writeFileSync(fake, JSON.stringify({ v: 1, terminal: { found: true, placed: true, snapped: true }, vscode: { found: true, placed: true, snapped: true }, foreground: 'terminal' }), 'utf8');
    for (const [what, launchArgs, env] of [
      ['pair mode', ['--pair-vscode'], { CC_TILE_FAKE_RESULT: fake }],
      ['dry run', ET_ARGS(sb.cfg), { CC_LAUNCH_DRYRUN: '1' }],
    ]) {
      const out = etShell(sb, [
        { seed: { title: 'SEEDED', configDir: sb.cfg, titlePrefix: '[P]', titleSuffix: '[S]' } },
        { launch: launchArgs, env },
        { check: true },
      ]);
      assert.equal(out.results[1].status, 0, `${what}: exited ${out.results[1].status}: ${out.results[1].stderr}`);
      assert.equal(out.results[2].exists, true, `${what}: the seeded file survives`);
      assert.equal(out.results[2].bytes, out.results[0].bytes, `${what}: byte-identical`);
      rmSync(out.results[0].seeded, { force: true });
    }
  } finally { assert.deepEqual(etTeardown(sb), []); }
});

test('ET11 — POSIX: a renamed stub session leaves no exit-title file (macOS and Linux write none)', { skip: ET_WIN ? 'POSIX-only' : false }, () => {
  const sb = etSandbox();
  try {
    etRun(sb, [
      { op: 'register', sessionId: 'sid-et11', name: ET_LAUNCH_TITLE },
      { op: 'sleep', ms: 1300 },
      { op: 'title', name: 'beta' },
      { op: 'unregister' },
      { op: 'exit', code: 0 },
    ]);
  } finally { assert.deepEqual(etTeardown(sb), [], 'no cc-exit-title-* in the sandbox temp'); }
});

test('ET12 — nothing leaks into the real TEMP: no exit-title file for this process, and --print-title from this process still agrees with the module', () => {
  // L6, R6 and LT1 call --print-title as direct children of this test process, in the real TEMP. They
  // stay correct only while no launch ever writes a file keyed by this process's pid there.
  assert.ok(!existsSync(join(tmpdir(), `cc-exit-title-${process.pid}.json`)), 'no exit-title file for this test process in the real TEMP');
  const dir = ltIdentity(ltDir('et12'), '.desk', { name: 'et12name' });
  assert.equal(printTitle(launcher, dir, ['--title-prefix', '[P]', '--title-suffix', '[S]']), '[P] et12name [S]');
});

test('ET13 — code view: SIGINT listener before the spawn; async spawn; the exit OSC 2 and the file take the exit title; file gated on win32; exit-code mapping', () => {
  // The exit OSC 2 write is gated on a TTY, which no offline run has, so its value is checked here.
  const src = readFileSync(launcher, 'utf8');
  const sigint = src.search(/process\.on\(\s*'SIGINT'/);
  const spawnAt = src.indexOf('spawn(claudeArgv[0]');
  assert.ok(sigint > 0 && spawnAt > sigint, 'a SIGINT listener is installed before Claude Code is spawned');
  assert.ok(!/spawnSync\(\s*claudeArgv\[0\]/.test(src), 'Claude Code is not started with spawnSync');
  assert.match(src, /\]2;\$\{exitTitle\}/, 'the exit OSC 2 write carries the exit title');
  const fileAt = src.indexOf('writeExitTitleFile(process.ppid');
  assert.ok(fileAt > 0, 'the launcher writes the exit-title file keyed by its ppid');
  assert.match(src.slice(fileAt, fileAt + 300), /title:\s*exitTitle/, 'the file carries the exit title');
  const gate = src.lastIndexOf("process.platform === 'win32'", fileAt);
  assert.ok(gate > 0 && fileAt - gate < 400, 'the file write sits behind a win32 check');
  assert.match(src, /process\.exit\(typeof code === 'number' \? code : \(error \? 1 : 0\)\)/, 'exit code: the child\'s, else 1 on an error, else 0');
  const del = src.indexOf('deleteExitTitleFile(process.ppid)');
  assert.ok(del > 0 && del < spawnAt, 'the stale file is deleted before the spawn');
});