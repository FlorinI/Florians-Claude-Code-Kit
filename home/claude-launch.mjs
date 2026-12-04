#!/usr/bin/env node
// claude-launch.mjs — cross-platform Claude Code launcher.
//
// Titles + colors the terminal tab from the CURRENT project's identity and applies per-project
// model/effort, then launches Claude Code. Operates on the current directory, so ONE deployed copy
// (~/.claude/claude-launch.mjs) serves every project — invoked via a tiny `cc` shell function the
// installer adds to your shell profile ($PROFILE on Windows, ~/.zshrc or ~/.bashrc on macOS/Linux).
//
// Reads the current project's remembered session identity (the read rule, the name fallbacks, the
// branch and the title composition all live in the sibling session-title.mjs):
//   name   -> session name/title via `--name <name>/<branch>` on a FRESH launch; omitted when the
//             user's argv is resume-shaped, so Claude Code restores that session's own stored name.
//             Falls back through three tiers: identity name -> repo name (origin slug, else git
//             top-level folder) -> cwd folder leaf. --name is a flag, so it sets the prompt box /
//             /resume picker / terminal title without ever colliding with a user prompt.
//   color  -> the terminal tab background (best-effort, per terminal: Windows Terminal & iTerm2) AND
//             the Claude session color via a "/color <color>" initial prompt — but the initial-prompt
//             slot holds one thing, so /color is injected only when the user supplied no prompt;
//             otherwise the sibling launch-color mod (--plugin-dir) runs /color at session start.
//   drop-file -> the sibling drop-file mod (--plugin-dir), loaded on every launch when installed: it
//             submits text another local program drops in <config home>/drop-file/<session id>.json.
//   model  -> `--model <model>`  if set
//   effort -> `--effort <level>` if set
//
// Title/name = [<title-prefix>] <identity name | repo name | folder leaf>/<branch> [<title-suffix>].
//
// Exit title: a session renamed during its life leaves the tab on its FINAL name. The launcher
// follows its child's live registry entry while it runs, reads the final name from that session's
// transcript after it exits (both readers live in session-title.mjs), applies the launch's markers,
// and on Windows hands the result to the shell's `--print-title` call through a small file keyed by
// the shell's pid. A session never renamed keeps the recomputed launch title.
//
// Launcher-owned flags (self-consumed — never forwarded to claude, never seen by the prompt scan):
//   --config-dir <path>    run claude against another config home (CLAUDE_CONFIG_DIR in the child env;
//                          deleted from the child env when the flag is absent — every launch owns it)
//   --title-prefix <text>  prepend to the title   --title-suffix <text>  append to the title
//   --no-vscode            force the VS Code co-launch (and tiling) off regardless of CC_VSCODE
//   --pair-vscode          PAIR MODE: run the VS Code co-launch + tiling for the session already
//                          running in this terminal, then exit — no claude is launched (the /vscode
//                          command). Implies VS Code on; contradicts --no-vscode (usage error).
//   --skip <NAME>          repeatable: CC_SKIP_<NAME>=1 for this one session (a malformed NAME is a
//                          usage error)
//   --print-title / --print-tabcolor   the shell-function seams (see below)
//
// A caller's own `--name` (or `-n`) is forwarded as the session's only name: the launcher then pushes
// none of its own.

import { readFileSync, existsSync, statSync, readdirSync, appendFileSync, rmSync } from 'node:fs';
import { join, resolve, dirname } from 'node:path';
import { homedir, tmpdir, hostname } from 'node:os';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import {
  readIdentity, sessionTitle, dirLeaf,
  readRegistryEntry, findTranscript, lastCustomTitle, composeExitTitle,
  writeExitTitleFile, readExitTitleFile, deleteExitTitleFile,
} from './session-title.mjs';

const ESC = '\x1b';
const BEL = '\x07';
const loc = process.cwd();

// --- launcher's own flags (self-consumed) -------------------------------------------------------
// Six flags belong to the LAUNCHER, not to claude. They are stripped from the argv forwarded to
// claude AND from the prompt scan, so `cc --config-dir <d> "do X"` still detects "do X" as the
// user's prompt (and therefore still suppresses the /color injection). Because they never reach the
// scan they need no VALUE_FLAGS entry. Malformed input is inert, never fatal, except for --skip: a
// value-taking flag given as the last element is ignored and still stripped.
//
//   --config-dir <path>    launch claude against a different config home (CLAUDE_CONFIG_DIR in the
//                          SPAWNED CHILD's env only; without the flag the child gets NO such variable,
//                          whatever the shell carries). `~/` or `~\` expands; the result is absolute.
//   --title-prefix <text>  prepended to the computed title, one space separator
//   --title-suffix <text>  appended to the computed title, one space separator
//   --no-vscode            force the VS Code co-launch (and hence tiling) off, whatever CC_VSCODE says
//   --pair-vscode          pair mode: VS Code co-launch + tiling only, for a session that is already
//                          running in this terminal; claude is not launched (see the pair branch below)
//   --skip <NAME>          repeatable: CC_SKIP_<NAME>=1 in the claude child's env, applied after the
//                          CC_SKIP_ scrub, so a caller can turn one session-start step off for this one
//                          session. <NAME> must match ^[A-Z][A-Z0-9_]*$; anything else, `--skip=NAME`
//                          and a `--skip` with no value are usage errors (one stderr line, nothing
//                          spawned): a dropped opt-out would silently start a different session.
//
// Prefix/suffix are deliberately generic: `--config-dir` alone changes NOTHING visually. A caller
// that wants a visual marker for a second subscription opts into it explicitly.
function expandTilde(p) {
  const s = String(p);
  return (s === '~' || s.startsWith('~/') || s.startsWith('~\\')) ? join(homedir(), s.slice(1)) : s;
}
const SKIP_NAME = /^[A-Z][A-Z0-9_]*$/;
function parseLauncherFlags(argv) {
  const o = { configDir: null, titlePrefix: '', titleSuffix: '', noVsCode: false, pairVsCode: false, skips: [], usage: null, rest: [] };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--no-vscode') { o.noVsCode = true; continue; }
    if (a === '--pair-vscode') { o.pairVsCode = true; continue; }
    if (a === '--skip') {
      const v = argv[i + 1];
      i++;
      if (v == null) o.usage ??= '--skip needs a NAME (letters A-Z, digits and _, starting with a letter).';
      else if (!SKIP_NAME.test(v)) o.usage ??= `--skip ${v}: the NAME must match ^[A-Z][A-Z0-9_]*$.`;
      else o.skips.push(v);
      continue;
    }
    if (a.startsWith('--skip=')) { o.usage ??= `${a}: write --skip NAME, with a space.`; continue; }
    if (a === '--config-dir' || a === '--title-prefix' || a === '--title-suffix') {
      const v = argv[i + 1];
      i++;                                       // consume the value (or fall off the end — inert)
      if (v == null) continue;
      if (a === '--config-dir') o.configDir = resolve(expandTilde(v));
      else if (a === '--title-prefix') o.titlePrefix = v;
      else o.titleSuffix = v;
      continue;
    }
    o.rest.push(a);
  }
  return o;
}
const flags = parseLauncherFlags(process.argv.slice(2));
// A malformed --skip is refused before any side effect, the dry-run seam included: one stderr line.
if (flags.usage) {
  console.error(flags.usage);
  process.exit(2);
}
// Pair mode exists to open VS Code, so forbidding VS Code in the same invocation is a contradiction,
// not a preference to resolve. Refused before any side effect — and before the dry-run seam, so no
// plan is printed for an invocation that cannot run. One static line: byte-identical in both orders.
if (flags.pairVsCode && flags.noVsCode) {
  console.error('--pair-vscode and --no-vscode contradict each other: pair mode exists to open VS Code. Drop one.');
  process.exit(2);
}
const pair = flags.pairVsCode;

// --- identity + title -------------------------------------------------------------------------
// session-title.mjs owns the identity read (the project's own file, else the legacy location; a
// file counts only when it holds a JSON object), the name fallbacks (identity name -> repo name ->
// folder leaf), the branch and the composition, so every other place that offers this session a
// title computes the same one.
const { identity } = readIdentity(loc);
const id = identity || {};
const idColor = typeof id.color === 'string' ? id.color.trim() : '';
const idModel = typeof id.model === 'string' ? id.model.trim() : '';
const idEffort = typeof id.effort === 'string' ? id.effort.trim() : '';
const folder = dirLeaf(loc);   // the VS Code window match token below
// ONE title computation, upstream of every consumer — the --print-title seam, the OSC 2 paints, the
// `--name` handed to claude, and the tiler's titleMatch. So a marker supplied by the caller rides
// into all of them by construction, with no second place to drift out of sync.
const title = sessionTitle(loc, { identity, prefix: flags.titlePrefix, suffix: flags.titleSuffix });

// --- `--print-title` seam: emit the resolved title and exit, nothing else ---------------------
// The shell `cc` function calls this after Claude Code exits so that PWSH ITSELF re-owns the tab
// title. A title set by a child process (this launcher, or claude) reverts the moment the child
// exits — Windows Terminal falls back to the shell's own title, i.e. the profile default
// ("PowerShell"). Only the shell process setting $Host.UI.RawUI.WindowTitle makes it stick. So the
// launcher exposes the computed title here; the shell writes it. Early-exit BEFORE any OSC / color /
// VS Code / claude side effect — this call prints one line and does nothing else, apart from deleting
// the exit-title file below.
//
// A session RENAMED during its life keeps its final name: the launch that ran it left that name in
// the exit-title file for this same shell (process.ppid — the launch and this call are both direct
// children of the shell). It is printed only when the file was written for this cwd, config home and
// markers within the last 60 s; the file is deleted whatever is decided, and in every other case the
// title is recomputed, so a session never renamed that switched branch shows the current branch.
if (flags.rest.includes('--print-title')) {
  const kept = readExitTitleFile(process.ppid, {
    cwd: loc, configDir: flags.configDir, titlePrefix: flags.titlePrefix, titleSuffix: flags.titleSuffix,
  });
  process.stdout.write(kept ?? title);
  process.exit(0);
}

// --- terminal title (OSC 2 — portable) + tab color (per terminal) -----------------------------
function termWrite(seq) { try { if (process.stdout.isTTY) process.stdout.write(seq); } catch {} }
if (title) termWrite(`${ESC}]2;${title}${BEL}`);

// Identity color names -> RGB. The first eight are Claude Code's /color palette. The fourteen after
// them extend it for the terminal tab (2026-10-15): chosen to keep every pair of the 22
// as far apart as possible by CIEDE2000, among colours that are neither grey nor near-black, with the eight
// fixed. Claude Code's own /color takes only the eight, so /identity echoes the nearest of them for an
// extended name. Another tool that draws identity colours may copy this table; keep any copy equal.
const COLORS = {
  red: [204, 51, 51], orange: [217, 122, 30], yellow: [217, 194, 46], green: [60, 168, 75],
  blue: [47, 116, 208], purple: [138, 79, 196], pink: [209, 95, 156], cyan: [54, 168, 184],
  olive: [108, 96, 0], periwinkle: [192, 192, 252], pine: [0, 108, 84], shell: [252, 180, 180],
  aqua: [0, 228, 192], rust: [144, 72, 0], khaki: [156, 144, 96], plum: [132, 72, 96],
  celery: [180, 204, 156], lime: [120, 228, 0], peach: [240, 192, 144], orchid: [252, 156, 252],
  azure: [36, 168, 252], lilac: [144, 132, 180],
  gray: [122, 122, 122], grey: [122, 122, 122], white: [204, 204, 204],
};
// The built-in /color name for each extended colour, for the "/color <name>" initial prompt below and
// for /identity's paste line. Mostly the nearest by CIEDE2000; olive, periwinkle, aqua, rust and peach
// take their hue family instead (yellow, purple, cyan, orange, orange), which reads truer on a prompt.
const COLOR_BASE = {
  olive: 'yellow', periwinkle: 'purple', pine: 'green', shell: 'pink', aqua: 'cyan', rust: 'orange',
  khaki: 'yellow', plum: 'pink', celery: 'green', lime: 'green', peach: 'orange', orchid: 'pink',
  azure: 'blue', lilac: 'purple',
};
const slashColor = idColor ? (COLOR_BASE[idColor.toLowerCase()] || idColor) : '';
const rgb = idColor ? COLORS[idColor.toLowerCase()] : null;
const hx = (n) => n.toString(16).padStart(2, '0');
// Windows Terminal paints the tab background via OSC 4 palette index 264. Computed once, then used
// both to paint the tab live (below) AND handed back to the shell via `--print-tabcolor` so PWSH can
// re-paint after CC exits. Empty string when there's no color or we're not in Windows Terminal.
const wtTabColorOSC = (rgb && process.env.WT_SESSION)
  ? `${ESC}]4;264;rgb:${hx(rgb[0])}/${hx(rgb[1])}/${hx(rgb[2])}${ESC}\\`
  : '';

// --- `--print-tabcolor` seam: echo the WT tab-color escape and exit ---------------------------
// Companion to `--print-title`. Windows Terminal reverts a child-set tab color the moment the child
// (this launcher / claude) exits, so the tab drops its identity color when CC quits. The shell `cc`
// function re-emits this escape from PWSH ITSELF after CC returns — the shell process outlives CC, so
// the color sticks past the session exactly as $Host.UI.RawUI.WindowTitle makes the title stick.
// Prints nothing on non-WT terminals or when no color is set.
if (flags.rest.includes('--print-tabcolor')) { process.stdout.write(wtTabColorOSC); process.exit(0); }

if (rgb) {
  const [r, g, b] = rgb;
  if (process.env.WT_SESSION) {
    // Windows Terminal: OSC 4 sets palette index 264 = the tab background. Reverts on child exit —
    // the shell re-emits it via --print-tabcolor to make it persist past the session.
    termWrite(wtTabColorOSC);
  } else if (process.env.TERM_PROGRAM === 'iTerm.app') {
    // iTerm2: proprietary OSC 6 tab color, one sequence per RGB component. iTerm keeps a child's tab
    // color after the child exits, so it needs no shell re-emit — the live paint is enough.
    termWrite(`${ESC}]6;1;bg;red;brightness;${r}${BEL}`);
    termWrite(`${ESC}]6;1;bg;green;brightness;${g}${BEL}`);
    termWrite(`${ESC}]6;1;bg;blue;brightness;${b}${BEL}`);
  }
  // Other terminals (Terminal.app, gnome-terminal, …) have no portable tab-bg escape — skip. The
  // /color initial prompt below still tints Claude's own UI there.
}

// --- build the claude command line ------------------------------------------------------------
// Flags that mean "continue an EXISTING session". Claude Code persists a session's display name and
// restores it on resume when `--name` is absent — but passing `--name` overwrites the restored name,
// destroying any `: <topic>` suffix the user had set via /rename. So on a resume-shaped argv the
// launcher stays out of the way and pushes no `--name`. Matched on the flag NAME, so `--resume <id>`
// and `--resume=<id>` both count. Deliberately excluded: `--session-id` (names a NEW session) and
// `--cloud` (a bare description creates a new session).
// `--fork-session` OVERRIDES the resume shape: a fork is a NEW session that starts from the parent's
// history, so it gets a fresh `--name` — otherwise it inherits the parent's stored name verbatim and
// a session list shows two identical rows it cannot tell apart.
const RESUME_FLAGS = new Set(['-r', '--resume', '-c', '--continue', '--from-pr', '--teleport']);
const isFork = flags.rest.includes('--fork-session');
const isResume = !isFork && flags.rest.some((a) => RESUME_FLAGS.has(a.split('=')[0]));

// CC_ALLOW_BYPASS truthy → every launch offers bypass-permissions mode in the shift+tab cycle without
// starting in it (`--allow-dangerously-skip-permissions`). Off by default; not repeated when the user
// typed the flag.
// A caller that passes its own name (`-n X`, `--name X`, `--name=X`) gets exactly that one: the launcher
// pushes none of its own, and CC_LAUNCH_NAME stays '' so the rename hook never takes the caller's name
// for the launch name.
const callerName = flags.rest.some((a) => a === '-n' || a === '--name' || a.startsWith('--name='));
const cli = [];
if (EnvTruthy(process.env.CC_ALLOW_BYPASS) && !flags.rest.includes('--allow-dangerously-skip-permissions')) {
  cli.push('--allow-dangerously-skip-permissions');
}
if (idModel) cli.push('--model', idModel);
if (idEffort) cli.push('--effort', idEffort);
if (title && !isResume && !callerName) cli.push('--name', title);   // fresh launch (a fork included) — a resume keeps its own name
const userArgs = flags.rest;                     // the launcher's own flags never reach claude
cli.push(...userArgs);

// The single initial-prompt slot carries "/color <color>" — injected ONLY when the user gave no
// prompt of their own. Flags (and their values, per `claude --help`) are not a prompt, so `cc --chrome`
// still self-colors but `cc "do X"` is left untouched. Unknown flags are treated as boolean — a
// mis-read only skips the /color, never clobbers a real prompt.
//
// The three flag tables below mirror `claude --help` of Claude Code 2.1.294 (`<value>` flags, `<x...>`
// variadic flags, `[value]` optional flags); a test pins them against the checked-in help text.
const VALUE_FLAGS = new Set([
  '--agent', '--agents', '--append-system-prompt', '--autocompact', '--debug-file', '--effort',
  '--environment', '--fallback-model', '--input-format', '--json-schema', '--max-budget-usd', '--model',
  '-n', '--name', '--output-format', '--permission-mode', '--permission-prompts', '--plugin-dir',
  '--plugin-url', '--remote-control-session-name-prefix', '--session-id', '--setting-sources',
  '--settings', '--system-prompt', '--system-prompt-snapshot',
]);
// Variadic flags (`--flag <x...>`): commander keeps taking argv tokens as list items until one starts
// with '-'. So the scan consumes every following non-flag token — and when the argv ENDS inside such
// a list, nothing is injected: "/color …" would become one more list item.
const VARIADIC_FLAGS = new Set([
  '--add-dir', '--allowed-tools', '--allowedTools', '--betas', '--disallowed-tools', '--disallowedTools',
  '--file', '--mcp-config', '--tools',
]);
// Flags whose value is OPTIONAL (`--flag [value]` in `claude --help`). Commander gives such a flag the
// next argv token as its value iff one follows and it does not start with '-'. So a bare `cc --resume`
// (= "open the picker") must NOT get "/color …" appended — claude would read it as the session id.
// When the last user arg is one of these written bare, the picker is the user's prompt and nothing is
// injected; `cc -r <id>` still gets /color as the prompt.
const OPTIONAL_VALUE_FLAGS = new Set([
  '--cloud', '-d', '--debug', '--from-pr', '--prompt-suggestions', '--remote-control',
  '-r', '--resume', '--teleport', '-w', '--worktree',
]);
// Optional-value flags whose consumed value IS the user's prompt: `--cloud "a description"` creates a
// cloud session from that description, so nothing may be appended after it. (`-r <id>` is a session
// id, not a prompt, and still self-colors.)
const PROMPT_VALUE_FLAGS = new Set(['--cloud']);
let userHasPrompt = false;
let lastGroupVariadic = false;
for (let i = 0; i < userArgs.length; i++) {
  const a = userArgs[i];
  if (a.startsWith('-')) {
    const name = a.split('=')[0];
    const bare = !a.includes('=');
    lastGroupVariadic = false;                            // any flag closes an open variadic list
    if (VARIADIC_FLAGS.has(name) && bare) {
      while (userArgs[i + 1] !== undefined && !userArgs[i + 1].startsWith('-')) i++;  // consume the list
      lastGroupVariadic = true;
    }
    else if (VALUE_FLAGS.has(name) && bare) i++;          // consume the flag's value
    else if (OPTIONAL_VALUE_FLAGS.has(name) && bare) {
      const next = userArgs[i + 1];
      if (next !== undefined && !next.startsWith('-')) {  // commander: next non-flag token = value
        i++;
        if (PROMPT_VALUE_FLAGS.has(name)) { userHasPrompt = true; break; }
      }
    }
    continue;
  }
  userHasPrompt = true; break;                            // a bare positional = the user's prompt
}
const lastArg = userArgs[userArgs.length - 1];
const lastIsBareOptional = lastArg !== undefined && lastArg.startsWith('-')
  && !lastArg.includes('=') && OPTIONAL_VALUE_FLAGS.has(lastArg);
const slashColorPrompt = !userHasPrompt && !lastIsBareOptional && !lastGroupVariadic && idColor;
if (slashColorPrompt) cli.push(`/color ${slashColor}`);

// When the slot is taken (a prompt given, the bare picker, an argv ending in a list), the sibling
// launch-color mod sets the color instead: `--plugin-dir <launcher dir>/launch-color`, before the
// user's arguments so it never joins a list or fills an optional value, and the color in
// CC_LAUNCH_COLOR, which the mod's session.start hook passes to /color. Not for --cloud (the session
// runs elsewhere), not in pair mode (no claude is launched), and only when the mod is installed.
const MOD_DIR = join(dirname(fileURLToPath(import.meta.url)), 'launch-color');
const colorMod = Boolean(idColor) && !slashColorPrompt && !pair
  && !userArgs.some((a) => a.split('=')[0] === '--cloud')
  && existsSync(join(MOD_DIR, '.claude-plugin', 'plugin.json'));
if (colorMod) cli.splice(cli.length - userArgs.length, 0, '--plugin-dir', MOD_DIR);

// The sibling drop-file mod loads on every launch: `--plugin-dir <launcher dir>/drop-file`, before the
// user's arguments (and the appended `/color` prompt), after launch-color's when both load. Not for
// --cloud, not in pair mode, and only when the mod is installed.
const DROP_DIR = join(dirname(fileURLToPath(import.meta.url)), 'drop-file');
const dropMod = !pair
  && !userArgs.some((a) => a.split('=')[0] === '--cloud')
  && existsSync(join(DROP_DIR, '.claude-plugin', 'plugin.json'));
if (dropMod) cli.splice(cli.length - userArgs.length - (slashColorPrompt ? 1 : 0), 0, '--plugin-dir', DROP_DIR);

// --- resolve + launch claude ------------------------------------------------------------------
// CC's own env-truthiness convention: only '1' / 'true' / 'yes' / 'on' (lowercased, trimmed) are
// truthy; every other value — '0', 'off', '', junk — is falsy. Kept local; this file has no deps.
function EnvTruthy(v) { return v != null && ['1', 'true', 'yes', 'on'].includes(String(v).toLowerCase().trim()); }
const dryRun = EnvTruthy(process.env.CC_LAUNCH_DRYRUN);

// PATH + PATHEXT-aware executable resolver (Windows shims are .cmd/.bat, not bare names).
function resolveOnPath(name) {
  const PATH = process.env.PATH || '';
  const isWin = process.platform === 'win32';
  const sep = isWin ? ';' : ':';
  const exts = isWin ? (process.env.PATHEXT || '.EXE;.CMD;.BAT').split(';').map((e) => e.toLowerCase()) : [''];
  for (const dir of PATH.split(sep)) {
    if (!dir) continue;
    for (const ext of exts) {
      const p = join(dir, name + ext);
      try { if (existsSync(p) && statSync(p).isFile()) return p; } catch {}
    }
  }
  return null;
}
// Pair mode launches no claude, so it neither needs nor checks for the executable: argv stays empty.
const claudePath = pair ? null : resolveOnPath('claude');
if (!pair && !claudePath) { console.error('claude executable not found on PATH.'); process.exit(1); }

// Windows .cmd/.bat shims must be run through the shell; native binaries spawn directly.
function shimVector(exe, args) {
  const viaCmd = process.platform === 'win32' && /\.(cmd|bat)$/i.test(exe);
  return viaCmd ? [process.env.ComSpec || 'cmd.exe', '/c', exe, ...args] : [exe, ...args];
}
const claudeArgv = pair ? [] : shimVector(claudePath, cli);

// The env delta scopes to the CLAUDE CHILD only — not the VS Code co-launch, not the tiler, and not
// this launcher's own identity/git reads (those are per-project, not per-config-home). Two inputs:
// `--config-dir` → CLAUDE_CONFIG_DIR, set only when the flag was given; and the title markers →
// CC_TITLE_PREFIX / CC_TITLE_SUFFIX, exported so in-session title composition (the /identity rename
// lines, the start-up banner, the naming nudge) can reproduce the full marked title.
//
// EVERY launch is authoritative over the two markers: both keys are ALWAYS written, empty when the
// flag was absent. A marker must not outlive the launch that asked for it, and it can arrive without
// one — a shell descended from a marked session carries the variables to whatever runs next. Writing
// '' unconditionally makes a plain `cc` clear them, so it can never inherit another launch's marker.
// Unconditional by design: keying off the ambient env would make the launcher behave differently
// depending on the shell it runs in (test suites included). The delta is still the DELTA ONLY, never
// the inherited env — `CC_TITLE_PREFIX: ''` names a key this launch sets and leaks nothing.
//
// CLAUDE_CONFIG_DIR is owned the same way, with one difference: without `--config-dir` the child must
// see NO such variable — an empty string would survive the chain as a defined (empty) config home —
// so it is DELETED from the child env, unconditionally, never keyed on the ambient value. A bare `cc`
// typed in a shell descended from a second-home launch therefore runs on the primary home, as its
// title says. The deletion is not part of envDelta: the delta names keys this launch WRITES.
//
// CC_LAUNCH_NAME is the `--name` this launch passed — '' on a resume, which passes none, and '' when the
// caller passed its own — so an in-session hook can tell the launch name from a name chosen later.
// Always written, like the markers. Each `--skip <NAME>` adds CC_SKIP_<NAME>=1; the delta is applied
// after the scrub below, so the opt-out reaches the child although the prefix is scrubbed.
const envDelta = {
  CC_TITLE_PREFIX: flags.titlePrefix, CC_TITLE_SUFFIX: flags.titleSuffix,
  CC_LAUNCH_NAME: title && !isResume && !callerName ? title : '',
};
for (const n of flags.skips) envDelta[`CC_SKIP_${n}`] = '1';
if (flags.configDir) envDelta.CLAUDE_CONFIG_DIR = flags.configDir;
if (colorMod) envDelta.CC_LAUNCH_COLOR = slashColor;   // read by the launch-color mod (see above)

// --- inherited session variables (the sibling session-env-scrub.json) ---------------------------
// A Claude Code session leaves markers in the environment of everything it starts, and a launch can
// carry per-session opt-outs (the CC_SKIP_ prefix). Typed in a shell that inherited them, `cc` would
// start a session that is not an ordinary one. The list file names both kinds:
//   - the Claude child loses every variable matching a listed PREFIX — the opt-outs belong to the
//     launch that set them. The `names` are Claude Code's own markers, which it reads to recognise a
//     launch from inside one of its sessions, so they are left for it to see.
//   - VS Code loses every listed name and every prefix match, plus this launcher's two title markers
//     and its launch name (see scrubRule): a `cc` or `claude` typed in one of its terminals must
//     start an ordinary session.
// Matching is case-insensitive on Windows (environment names are case-insensitive there, and a spread
// of process.env keeps whatever casing a variable was set with), exact elsewhere. A missing or
// invalid file removes nothing extra and costs one stderr line on the paths that spawn; the launch
// never fails because of it.
const SCRUB_FILE = join(dirname(fileURLToPath(import.meta.url)), 'session-env-scrub.json');
function readScrubList(p) {
  const valid = (a) => Array.isArray(a) && a.every((s) => typeof s === 'string' && /^[A-Za-z_][A-Za-z0-9_]*$/.test(s));
  try {
    const j = JSON.parse(readFileSync(p, 'utf8').replace(/^﻿/, ''));
    if (j && typeof j === 'object' && !Array.isArray(j) && valid(j.names) && valid(j.prefixes)) {
      return { names: j.names, prefixes: j.prefixes };
    }
  } catch { /* missing, unreadable or not JSON */ }
  return null;
}
const scrubList = readScrubList(SCRUB_FILE);
function withoutVars(env, names, prefixes) {
  const fold = process.platform === 'win32' ? (s) => s.toUpperCase() : (s) => s;
  const N = new Set(names.map(fold));
  const P = prefixes.map(fold);
  const out = {};
  for (const [k, v] of Object.entries(env)) {
    const K = fold(k);
    if (N.has(K) || P.some((p) => K.startsWith(p))) continue;
    out[k] = v;
  }
  return out;
}
const childEnv = { ...(scrubList ? withoutVars(process.env, [], scrubList.prefixes) : process.env), ...envDelta };
if (!flags.configDir) delete childEnv.CLAUDE_CONFIG_DIR;
// The rule each spawn applies, for the dry-run plan: the rule, never the variables that happened to
// be present, so the plan does not depend on the shell it runs in. null = no valid list file.
// VS Code also loses this launcher's own two title markers and CC_LAUNCH_NAME. They describe the
// session this launcher starts, and VS Code is not that session: a bare `claude` typed in one of its terminals runs on the
// primary home (the list removes CLAUDE_CONFIG_DIR), so it must not see another home's markers
// either. They are launcher-owned, not list entries, and travel with CLAUDE_CONFIG_DIR: removed
// exactly when the list is valid, so a missing list still changes nothing.
const scrubRule = {
  claude: scrubList ? { names: [], prefixes: scrubList.prefixes } : null,
  vscode: scrubList ? { names: [...scrubList.names, 'CC_TITLE_PREFIX', 'CC_TITLE_SUFFIX', 'CC_LAUNCH_NAME'], prefixes: scrubList.prefixes } : null,
};

// --- VS Code co-launch (env-gated; default off) -------------------------------------------------
// CC_VSCODE truthy → open VS Code on this project, detached, before claude launches. Exactly one
// *.code-workspace at the cwd root opens that workspace; zero or multiple open the folder (never
// guess between two). `code` missing from PATH → skip silently. The claude launch never waits on
// or fails because of this step.
const VS_SPAWN_OPTS = { detached: true, stdio: 'ignore' };
let vsPlan = { action: 'off', target: null, exe: null };
// `--no-vscode` forces the co-launch off REGARDLESS of CC_VSCODE — that var is set for every shell
// (normally a line in the user's shell profile), so an env-only
// opt-out can't express "this one session, without VS Code". vsPlan stays
// {action:'off'}, so tiling gates off through the existing path (tileEnabled needs vsPlan.exe) and
// reports the existing 'vscode-off' reason — the reason taxonomy is not extended.
// `--pair-vscode` is the inverse: the user asked for VS Code explicitly, so the env is not consulted.
if (pair || (!flags.noVsCode && EnvTruthy(process.env.CC_VSCODE))) {
  let action = 'folder', target = '.';
  try {
    const ws = readdirSync(loc).filter((n) => n.toLowerCase().endsWith('.code-workspace'));
    if (ws.length === 1) { action = 'workspace'; target = ws[0]; }
  } catch {}
  const codePath = resolveOnPath('code');
  vsPlan = codePath ? { action, target, exe: codePath } : { action: 'skip-no-cli', target: null, exe: null };
}

// --- Windows side-by-side tiling (on by default when VS Code co-launches) ------------------------
// When cc co-launches VS Code on Windows, tile the launching terminal to the left half and VS Code
// to the right half (50/50) of the terminal's monitor, then form a REAL Windows 11 snap group so
// the pair hover-previews and restores together on the taskbar. Windows exposes no API to create a
// snap group, so the tiler drives the actual snap gesture (simulated Win+arrow): VS Code snaps
// right first, the terminal snaps left second — leaving focus on the terminal, where cc was issued.
// A plain SetWindowPos pre-positions both halves first, so if the OS snap feature is off the layout
// still lands (just without the group). Inline PowerShell via -EncodedCommand — no new deployed
// artifact, so the public kit stays coherent. Always best-effort: never blocks/fails the claude
// launch. EnvOff is the inverse of EnvTruthy for a DEFAULT-ON flag (only an explicit off value
// disables); CC_VSCODE_TILE unset ⇒ on.
function EnvOff(v) { return v != null && ['0', 'off', 'false', 'no'].includes(String(v).toLowerCase().trim()); }
const tileEnabled = process.platform === 'win32' && !!vsPlan.exe && !EnvOff(process.env.CC_VSCODE_TILE);
const tileReason = tileEnabled ? 'on'
  : vsPlan.action === 'off' ? 'vscode-off'                 // CC_VSCODE falsy → no co-launch (any OS)
  : process.platform !== 'win32' ? 'not-win32'
  : vsPlan.action === 'skip-no-cli' ? 'vscode-no-cli'      // `code` missing from PATH
  : EnvOff(process.env.CC_VSCODE_TILE) ? 'disabled-flag'
  : 'off';
// VS Code titles its windows "<folder> - Visual Studio Code" / "<workspace> (Workspace) - …", so the
// match token is the workspace base (sans extension) or the cwd leaf — derived here, offline-testable.
const projectMatch = vsPlan.action === 'workspace'
  ? String(vsPlan.target).replace(/\.code-workspace$/i, '')
  : folder;

// Debug (opt-in): CC_TILE_DEBUG truthy → the launcher + tiler append a trace to %TEMP%\cc-tile.log.
const tileDbg = EnvTruthy(process.env.CC_TILE_DEBUG);
const TILE_LOG = `${process.env.TEMP || process.env.TMP || '.'}\\cc-tile.log`;
function tlog(m) { if (tileDbg) { try { appendFileSync(TILE_LOG, `[node ${new Date().toISOString()}] ${m}\n`); } catch {} } }

// --- the tiler's result file, and the seam that stands in for it --------------------------------
// Pair mode reports what the arrangement BECAME, not that the tiler was started, so the tiler writes
// one JSON object — at its end and at every early return — and the launcher (which already blocks on
// it) reads it back. Launch mode passes an empty result path: the detached tiler writes nothing,
// because nobody is waiting to read it.
//
// CC_TILE_FAKE_RESULT is the pair-mode TEST SEAM. When it names a path, the launcher spawns neither
// the tiler nor the window capture and derives the summary from that file exactly as it would from a
// real run — so the result→report mapping is covered offline, on any platform, without a window
// being touched. It takes precedence over everything else in pair mode and is ignored outside it.
const fakeTileResult = pair ? String(process.env.CC_TILE_FAKE_RESULT || '').trim() : '';

// Absent, unreadable, unparsable, or not a JSON object → null, which maps to 'unknown' below.
function readTileResult(p) {
  try {
    const r = JSON.parse(readFileSync(p, 'utf8'));
    return (r && typeof r === 'object' && !Array.isArray(r)) ? r : null;
  } catch { return null; }
}
// result → the pair summary's `tile` and `focus`. Only a literal `true` counts as a claim: a missing,
// null or junk field reads as "did not happen", so a truncated or half-written result degrades to a
// SMALLER claim ('unknown', 'tiled-no-group') and never to a larger one. An unrecognised shape — no
// per-window objects, or a non-boolean `found` — is not a result at all and reports 'unknown'.
function tileOutcome(r) {
  const side = (k) => (r && r[k] && typeof r[k] === 'object' && !Array.isArray(r[k])) ? r[k] : null;
  const t = side('terminal'), c = side('vscode');
  const focus = (r && r.foreground === 'terminal') ? 'terminal' : 'other';
  if (!t || !c || typeof t.found !== 'boolean' || typeof c.found !== 'boolean') return { tile: 'unknown', focus: 'other' };
  if (!t.found) return { tile: 'no-terminal-window', focus };
  if (!c.found) return { tile: 'no-vscode-window', focus };
  if (t.placed !== true || c.placed !== true) return { tile: 'unknown', focus };
  return { tile: (t.snapped === true && c.snapped === true) ? 'tiled' : 'tiled-no-group', focus };
}

// Inline-PowerShell plumbing: encode as base64(UTF-16LE) and run via -EncodedCommand — sidesteps all
// quoting of the HWND / name/branch title, and is ExecutionPolicy-proof.
// NOTE: NO `detached: true`. DETACHED_PROCESS gives powershell.exe no console at all, and the console
// host then fails to initialize and never runs the script. `windowsHide` (CREATE_NO_WINDOW) gives it
// a HIDDEN console instead — which works. The tiler finishes within ~5s while the launcher is still
// waiting on the claude child, so it never needs to outlive the parent; `.unref()` is enough.
const TILE_SPAWN_OPTS = { stdio: 'ignore', windowsHide: true };
function psEncode(src) { return Buffer.from(src, 'utf16le').toString('base64'); }
function b64utf8(s) { return Buffer.from(String(s), 'utf8').toString('base64'); }
function psArgs(src) { return ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-WindowStyle', 'Hidden', '-EncodedCommand', psEncode(src)]; }

// Synchronous, race-free capture of the foreground (= launching terminal) HWND, done BEFORE VS Code
// opens (the terminal is guaranteed foreground then). Window-hidden + console-inheriting → no focus
// steal. Returns a decimal HWND string, or null on any failure (→ tiling silently skipped).
function captureForegroundHwnd() {
  const ps = `Add-Type -Namespace CC -Name FG -MemberDefinition '[DllImport("user32.dll")] public static extern System.IntPtr GetForegroundWindow();';[Console]::Out.Write([CC.FG]::GetForegroundWindow().ToInt64())`;
  const r = spawnSync('powershell.exe', psArgs(ps), { stdio: ['ignore', 'pipe', 'pipe'], timeout: 4000, windowsHide: true });
  const out = (r.stdout ? r.stdout.toString() : '').trim();
  tlog(`capture: status=${r.status} out=${JSON.stringify(out)} err=${JSON.stringify((r.stderr || '').toString().trim())}`);
  return /^-?\d+$/.test(out) && out !== '0' ? out : null;
}

// --- pair mode: which terminal window is "this session's"? ---------------------------------------
// At launch the terminal is the foreground window by construction. In pair mode it is not — the
// command is issued from inside a running claude, and the user may have clicked elsewhere — but the
// session's own ancestry knows. ONE WindowsTerminal.exe process hosts every terminal window on the
// machine, so its main window is whichever window it calls main, often another session's; it is never
// asked. The window comes from the tab's console instead: walk the parent-process chain from this
// process up to the WindowsTerminal.exe hosting it and keep the process just below it, the tab's own
// shell. That shell is attached to the tab's pseudo console, whose window is owned by the tab's
// top-level window (consoleWindowHwnd, through the shared open-here-interop.ps1). The walk is a pure
// function over a [{pid, ppid, name}] table so it is testable without a real process tree; it stops
// at the host, a missing pid, a cycle, or the root, and returns null when no Windows Terminal is
// found — the caller then falls back to the foreground capture, exactly as at launch.
function consolePidFor(startPid, table) {
  const byPid = new Map(table.map((r) => [Number(r.pid), r]));
  const seen = new Set();
  let pid = Number(startPid);
  let below = null;
  while (byPid.has(pid) && !seen.has(pid)) {
    seen.add(pid);
    const row = byPid.get(pid);
    if (String(row.name).split(/[\\/]/).pop().toLowerCase() === 'windowsterminal.exe') return below;
    below = pid;
    pid = Number(row.ppid);
  }
  return null;
}
// The table: one CIM query, live. Under the dry-run seam the table comes from CC_LAUNCH_PROCTABLE
// (a JSON file) and the start pid from CC_LAUNCH_PROCPID — both honoured ONLY under CC_LAUNCH_DRYRUN,
// so no live path can be redirected; a dry-run with neither spawns nothing and reports the fallback.
// Live, the query runs only when tiling is on: without a tile there is no window to find.
function processTable() {
  if (dryRun) {
    const f = process.env.CC_LAUNCH_PROCTABLE;
    if (!f) return null;
    try { const t = JSON.parse(readFileSync(f, 'utf8')); return Array.isArray(t) ? t : null; } catch { return null; }
  }
  if (process.platform !== 'win32' || !tileEnabled) return null;
  const ps = `$t=@(Get-CimInstance Win32_Process|ForEach-Object{[pscustomobject]@{pid=[int64]$_.ProcessId;ppid=[int64]$_.ParentProcessId;name=[string]$_.Name}});[Console]::Out.Write((ConvertTo-Json -Compress -InputObject $t))`;
  const r = spawnSync('powershell.exe', psArgs(ps), { stdio: ['ignore', 'pipe', 'pipe'], timeout: 15000, windowsHide: true });
  try { const t = JSON.parse((r.stdout ? r.stdout.toString() : '').trim()); return Array.isArray(t) ? t : null; }
  catch (e) { tlog(`proctable: status=${r.status} parse failed ${e}`); return null; }
}
// The terminal window hosting a console process, as a decimal HWND string; null when the interop is
// missing, the process is gone, or it has no console. [OpenHere.W]::HostWindowOf attaches to the
// process's console and returns the console window's owner: the tab's top-level window. The interop
// is the shared one deployed beside this file. The result goes to a file, not stdout: HostWindowOf
// frees and re-attaches this child's console, and console output written after that is lost.
const INTEROP_FILE = join(dirname(fileURLToPath(import.meta.url)), 'open-here-interop.ps1');
function consoleWindowHwnd(pid) {
  if (!existsSync(INTEROP_FILE)) { tlog(`consoleWindow: ${INTEROP_FILE} missing`); return null; }
  const outFile = join(tmpdir(), `cc-console-hwnd-${process.pid}.txt`);
  const ps = `$o=[Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('${b64utf8(outFile)}'));. ([Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('${b64utf8(INTEROP_FILE)}')));[IO.File]::WriteAllText($o,[string][OpenHere.W]::HostWindowOf(${Number(pid)}).ToInt64())`;
  try {
    const r = spawnSync('powershell.exe', psArgs(ps), { stdio: ['ignore', 'pipe', 'pipe'], timeout: 15000, windowsHide: true });
    let out = '';
    try { out = readFileSync(outFile, 'utf8').trim(); } catch {}
    tlog(`consoleWindow pid=${pid}: status=${r.status} out=${JSON.stringify(out)}`);
    return /^-?\d+$/.test(out) && out !== '0' ? out : null;
  } finally { try { rmSync(outFile, { force: true }); } catch {} }
}
let consolePid = null;
if (pair && !fakeTileResult) {          // the seam replaces the whole tiler path, the walk included
  const table = processTable();
  const startPid = (dryRun && process.env.CC_LAUNCH_PROCPID) ? Number(process.env.CC_LAUNCH_PROCPID) : process.pid;
  if (table) consolePid = consolePidFor(startPid, table);
}

// `wait`: pair mode blocks on the tiler (the /vscode report must follow the arrangement, and the
// process would otherwise exit before the tiler runs); launch mode fires it and moves on to claude.
// `terminalPid` (the walk's console pid: the tab's shell) is reported in pair mode only, so a
// launch-mode plan is distinguishable from a
// pair-mode fallback by the missing key.
const tilePlan = {
  enabled: tileEnabled, reason: tileReason, side: 'terminal-left', ratio: 0.5,
  captureMethod: (pair && consolePid) ? 'parent-walk' : 'foreground-sync',
  snapGroup: true, titleMatch: title, projectMatch,
  pollMs: 5000, pollStepMs: 200, wait: pair,
  ...(pair ? { terminalPid: consolePid } : {}),
};

// The detached tiler: polls up to pollMs for the VS Code window (Code.exe, title contains the project
// token), then restores + SetWindowPos the terminal↔VS Code to the two halves of the terminal's
// monitor. All-or-nothing: moves nothing unless BOTH windows resolve. SWP_NOACTIVATE keeps focus.
function spawnTiler(hwnd, plan) {
  spawn('powershell.exe', psArgs(tilerScript(hwnd, plan, '')), TILE_SPAWN_OPTS).unref();
}
// The tiler's declarations: the Add-Type block and the helpers that read or decide without acting.
// Kept apart from tilerScript() so a test can write exactly this text to a .ps1, dot-source it and
// drive MayDismiss with fixture descriptors — no window, no keystroke, no plan to interpolate.
function tilerHelpers() {
  return `Add-Type @'
using System;using System.Text;using System.Runtime.InteropServices;
public class CCW{
 public delegate bool EnumProc(IntPtr h,IntPtr l);
 [DllImport("user32.dll")] public static extern bool EnumWindows(EnumProc cb,IntPtr l);
 [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr h);
 [DllImport("user32.dll",CharSet=CharSet.Unicode)] public static extern int GetWindowText(IntPtr h,StringBuilder s,int n);
 [DllImport("user32.dll",CharSet=CharSet.Unicode)] public static extern int GetClassName(IntPtr h,StringBuilder s,int n);
 [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr h,out uint pid);
 [DllImport("user32.dll")] public static extern IntPtr MonitorFromWindow(IntPtr h,uint f);
 [DllImport("user32.dll")] public static extern bool GetMonitorInfo(IntPtr m,ref MONITORINFO mi);
 [DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr h,int c);
 [DllImport("user32.dll")] public static extern bool SetWindowPos(IntPtr h,IntPtr a,int x,int y,int cx,int cy,uint f);
 [DllImport("user32.dll")] public static extern bool GetWindowRect(IntPtr h,out RECT r);
 [DllImport("user32.dll")] public static extern bool IsWindow(IntPtr h);
 [DllImport("user32.dll")] public static extern bool SetProcessDpiAwarenessContext(IntPtr v);
 [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
 [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr h);
 [DllImport("user32.dll")] public static extern bool BringWindowToTop(IntPtr h);
 [DllImport("user32.dll")] public static extern bool AttachThreadInput(uint a,uint b,bool f);
 [DllImport("user32.dll")] public static extern void keybd_event(byte vk,byte sc,uint f,UIntPtr x);
 [DllImport("user32.dll")] public static extern bool SystemParametersInfo(uint a,uint p,IntPtr v,uint w);
 [DllImport("kernel32.dll")] public static extern uint GetCurrentThreadId();
 [StructLayout(LayoutKind.Sequential)] public struct RECT{public int left,top,right,bottom;}
 [StructLayout(LayoutKind.Sequential)] public struct MONITORINFO{public int cbSize;public RECT rcMonitor;public RECT rcWork;public uint dwFlags;}
}
'@
function Title([IntPtr]$h){$sb=New-Object Text.StringBuilder 512;[void][CCW]::GetWindowText($h,$sb,512);$sb.ToString()}
function WinClass([IntPtr]$h){$sb=New-Object Text.StringBuilder 256;[void][CCW]::GetClassName($h,$sb,256);$sb.ToString()}
function Rect([IntPtr]$h){$r=New-Object CCW+RECT;[void][CCW]::GetWindowRect($h,[ref]$r);"$($r.left),$($r.top),$($r.right),$($r.bottom)"}
# What the Snap Assist picker is, positively identified: its window class AND its owning process (the
# process name carries no .exe). Anything outside BOTH lists is a window this script has no business
# sending a key to. An unrecognised picker only costs the snap group (the run reports tiled-no-group),
# and every rejection is traced with its class and process, so a missing value can be read off the log.
$SnapAssistClasses=@('Windows.UI.Core.CoreWindow','XamlExplorerHostIslandWindow','MultitaskingViewFrame')
$SnapAssistProcesses=@('explorer','ShellExperienceHost')
# MayDismiss — the ONE "may this foreground window be sent Esc?" decision. It takes a DESCRIPTOR and
# never a handle, so every row of it is reachable from a test with no window on the screen. It is
# DEFAULT-DENY: the answer is yes only for a window positively identified as the Snap Assist picker.
# -contains compares case-insensitively.
function MayDismiss([bool]$isOurs,[string]$cls,[string]$proc){
 if($isOurs){return $false}
 return [bool](($SnapAssistClasses -contains $cls) -and ($SnapAssistProcesses -contains $proc))
}`;
}

// `resultPath`: where the tiler writes its account of what happened. '' → it writes none (launch mode).
function tilerScript(hwnd, plan, resultPath) {
  return `$ErrorActionPreference='SilentlyContinue'
try {
${tilerHelpers()}
try{[void][CCW]::SetProcessDpiAwarenessContext([IntPtr](-4))}catch{}
$titleMatch=[Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('${b64utf8(plan.titleMatch)}')).ToLowerInvariant()
$projectMatch=[Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('${b64utf8(plan.projectMatch)}')).ToLowerInvariant()
$termHwnd=[IntPtr][long]${hwnd}
$ratio=${plan.ratio}; $pollMs=${plan.pollMs}; $stepMs=${plan.pollStepMs}
$dbg=${tileDbg ? 1 : 0}
$log=[Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('${b64utf8(TILE_LOG)}'))
$resultPath=[Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('${b64utf8(resultPath || '')}'))
# The trace is written through a BOM-less UTF-8 encoder, matching what the launcher appends to the
# same file. Windows PowerShell 5.1's Add-Content defaults to the ANSI code page, which turns a
# session title's identity glyph into '?'; its -Encoding utf8 writes a BOM, mid-file, in a shared log.
function Dbg($m){if($dbg){try{[IO.File]::AppendAllText($log,("[tiler {0}] {1}" -f (Get-Date -Format o),$m)+[Environment]::NewLine,[Text.UTF8Encoding]::new($false))}catch{}}}
# Which window holds the keyboard right now. Reported so the caller never has to guess, and so a
# focus that ended on a Windows picker is visible instead of invisible.
function FgName(){$f=[CCW]::GetForegroundWindow();if($f -eq $term){'terminal'}elseif($f -eq $code){'vscode'}else{'other'}}
# The tiler's account of what happened, one JSON object, written at EVERY exit path this script has.
# Nothing written = the tiler died or timed out, which the launcher reports as 'unknown'.
function Emit($tf,$tp,$ts,$cf,$cp,$cs,$fg){
 $o=[pscustomobject]@{v=1;terminal=[pscustomobject]@{found=[bool]$tf;placed=[bool]$tp;snapped=[bool]$ts};vscode=[pscustomobject]@{found=[bool]$cf;placed=[bool]$cp;snapped=[bool]$cs};foreground=[string]$fg}
 $j=ConvertTo-Json -Compress -Depth 5 -InputObject $o
 Dbg "result $j"
 if($resultPath -ne ''){try{[IO.File]::WriteAllText($resultPath,$j,[Text.UTF8Encoding]::new($false))}catch{Dbg "result write failed $_"}}
}
function Cands(){
 $l=New-Object Collections.ArrayList
 $cb=[CCW+EnumProc]{param($h,$x) if([CCW]::IsWindowVisible($h)){$t=Title $h;if($t.Length -gt 0){[void]$l.Add([pscustomobject]@{h=$h;t=$t})}};return $true}
 [void][CCW]::EnumWindows($cb,[IntPtr]::Zero);$l
}
Dbg "start termHwnd=${hwnd} titleMatch=[$titleMatch] projectMatch=[$projectMatch] poll=$pollMs"
# Terminal: TRUST the captured foreground HWND (it was foreground at cc-time, by construction). Only
# fall back to a title-enum when capture returned nothing — the title can lag the OSC-2 update.
$term=[IntPtr]::Zero
if($termHwnd -ne [IntPtr]::Zero -and [CCW]::IsWindow($termHwnd)){$term=$termHwnd;Dbg "term=captured $termHwnd title=[$(Title $termHwnd)]"}
if($term -eq [IntPtr]::Zero){$m=@(Cands|Where-Object{$_.t.ToLowerInvariant().Contains($titleMatch)});if($m.Count -ge 1){$term=$m[0].h;Dbg "term=title-enum $($m[0].h)"}}
if($term -eq [IntPtr]::Zero){Dbg "term UNRESOLVED -> no-op";Emit $false $false $false $false $false $false (FgName);return}
$code=[IntPtr]::Zero
$deadline=(Get-Date).AddMilliseconds($pollMs);$tries=0
while((Get-Date) -lt $deadline -and $code -eq [IntPtr]::Zero){
 $tries++
 $cm=@(Cands|Where-Object{$_.h -ne $term -and $_.t.ToLowerInvariant().Contains('visual studio code') -and $_.t.ToLowerInvariant().Contains($projectMatch)})
 if($cm.Count -ge 1){$code=$cm[0].h;Dbg "code=$($cm[0].h) title=[$($cm[0].t)] tries=$tries"}else{Start-Sleep -Milliseconds $stepMs}
}
if($code -eq [IntPtr]::Zero){Dbg "code UNRESOLVED tries=$tries; VSCode windows seen: $((Cands|Where-Object{$_.t.ToLowerInvariant().Contains('visual studio code')}|ForEach-Object{$_.t}) -join ' || ')";Emit $true $false $false $false $false $false (FgName);return}
$mon=[CCW]::MonitorFromWindow($term,2)
$mi=New-Object CCW+MONITORINFO;$mi.cbSize=[Runtime.InteropServices.Marshal]::SizeOf($mi)
$gm=[CCW]::GetMonitorInfo($mon,[ref]$mi)
$w=$mi.rcWork.right-$mi.rcWork.left;$h=$mi.rcWork.bottom-$mi.rcWork.top
$lw=[int][Math]::Floor($w*$ratio);$x=$mi.rcWork.left;$y=$mi.rcWork.top
$flags=[uint32](0x0004 -bor 0x0010)  # SWP_NOZORDER|SWP_NOACTIVATE
# Pre-position both halves on the terminal's monitor. Two jobs: it lands the layout even if the OS
# snap feature is off (no group, but still tiled), and it anchors BOTH windows to this monitor so
# the Win+arrow snaps below target the correct display.
[void][CCW]::ShowWindow($term,9);[void][CCW]::ShowWindow($code,9)
$r2=[CCW]::SetWindowPos($code,[IntPtr]::Zero,($x+$lw),$y,($w-$lw),$h,$flags)
$r1=[CCW]::SetWindowPos($term,[IntPtr]::Zero,$x,$y,$lw,$h,$flags)
Dbg "getMon=$gm rcWork=[$($mi.rcWork.left),$($mi.rcWork.top),$($mi.rcWork.right),$($mi.rcWork.bottom)] W=$w lw=$lw termSWP=$r1 codeSWP=$r2"
# Form a real snap group by driving the actual snap gesture. Focusing a window from a background
# process is normally blocked by the foreground lock, so zero its timeout and briefly attach to the
# current foreground thread's input queue around each SetForegroundWindow (the documented dance).
[void][CCW]::SystemParametersInfo(0x2001,0,[IntPtr]::Zero,0)  # SPI_SETFOREGROUNDLOCKTIMEOUT=0
function Focus([IntPtr]$h){
 $fg=[CCW]::GetForegroundWindow();$cur=[CCW]::GetCurrentThreadId();$fgpid=[uint32]0
 $fgt=[CCW]::GetWindowThreadProcessId($fg,[ref]$fgpid)
 [void][CCW]::AttachThreadInput($cur,$fgt,$true)
 [void][CCW]::ShowWindow($h,9);[void][CCW]::BringWindowToTop($h);$ok=[CCW]::SetForegroundWindow($h)
 [void][CCW]::AttachThreadInput($cur,$fgt,$false);return $ok
}
function SnapKey([byte]$arrow){  # tap Win+<arrow>: LWin=0x5B down, arrow down/up, LWin up (KEYUP=0x2)
 [CCW]::keybd_event(0x5B,0,0,[UIntPtr]::Zero);[CCW]::keybd_event($arrow,0,0,[UIntPtr]::Zero)
 [CCW]::keybd_event($arrow,0,2,[UIntPtr]::Zero);[CCW]::keybd_event(0x5B,0,2,[UIntPtr]::Zero)
}
# Snapping one window raises the Snap Assist picker over the empty half, and that picker TAKES THE
# KEYBOARD — it survives with no input for minutes, it eats the arrow keys and Enter, and while it
# holds the foreground the second snap gesture goes to it instead of to our window, so no snap group
# ever forms. Esc closes it. This is the ONLY Esc this script sends, and it is guarded: the left half
# hosts a live Claude Code session, and any other foreground window (a second terminal, an editor with
# a dialog open) would lose state to a stray Esc. It is sent only when MayDismiss identifies the
# foreground window as the Snap Assist picker.
function DismissPicker($at){
 $fgNow=[CCW]::GetForegroundWindow()
 $fgCls=WinClass $fgNow;$fgPid=[uint32]0;[void][CCW]::GetWindowThreadProcessId($fgNow,[ref]$fgPid)
 $fgProc='';try{$fgProc=(Get-Process -Id $fgPid -ErrorAction Stop).ProcessName}catch{}
 $isOurs=($fgNow -eq $term -or $fgNow -eq $code)
 $may=MayDismiss $isOurs $fgCls $fgProc
 if($may){
  $esc=[byte]0x1B  # VK_ESCAPE — down, then up
  [CCW]::keybd_event($esc,0,0,[UIntPtr]::Zero);[CCW]::keybd_event($esc,0,2,[UIntPtr]::Zero)
  Start-Sleep -Milliseconds 150
  Dbg "dismiss/$at fg=$fgNow class=[$fgCls] process=[$fgProc] is Snap Assist -> Esc sent; fg now=$([CCW]::GetForegroundWindow())"
 }else{Dbg "dismiss/$at fg=$fgNow class=[$fgCls] process=[$fgProc] ours=$isOurs is not Snap Assist -> no Esc"}
}
# The rectangles SetWindowPos gave the two windows. A window that really snapped carries the snap
# border adjustment afterwards, so a rectangle unchanged by the gesture means the snap never landed.
$t0=Rect $term;$c0=Rect $code
Dbg "rects after SetWindowPos: term=[$t0] code=[$c0]"
# VS Code RIGHT first (0x27), terminal LEFT second (0x25) -> focus ends on the terminal.
# Each side's keystrokes are gated on its Focus result: a Win+arrow sent while a stranger holds the
# foreground would snap the stranger. A side that could not take focus keeps its rectangle, so it
# reports snapped=false and the launcher maps that to tiled-no-group.
$f1=Focus $code
if($f1){
 Start-Sleep -Milliseconds 150;SnapKey 0x27
 Start-Sleep -Milliseconds 400   # let the snap settle before dismissing the picker it raises
 DismissPicker 'after-right'
}else{Dbg "focus VS Code failed -> no keys sent for the right half"}
$f2=Focus $term
if($f2){
 Start-Sleep -Milliseconds 150;SnapKey 0x25
 Start-Sleep -Milliseconds 400
 DismissPicker 'after-left'
}else{Dbg "focus terminal failed -> no keys sent for the left half"}
# The terminal is where the command was typed, so it is where the next keystroke must go.
$f3=Focus $term;Start-Sleep -Milliseconds 120
$t1=Rect $term;$c1=Rect $code
$fgEnd=FgName
Dbg "snap: focusCode=$f1 winRight; focusTerm=$f2 winLeft; refocus=$f3; rects term=[$t1] code=[$c1] fg=$fgEnd DONE"
Emit $true $r1 ($t1 -ne $t0) $true $r2 ($c1 -ne $c0) $fgEnd
}catch{Dbg "EXCEPTION $_"}`;
}

// --- dry-run seam: print the launch plan as ONE JSON line, spawn nothing ------------------------
if (dryRun) {
  process.stdout.write(JSON.stringify({
    launch: {
      mode: pair ? 'pair' : 'launch',
      title, titlePrefix: flags.titlePrefix, titleSuffix: flags.titleSuffix,
      configDir: flags.configDir, noVsCode: flags.noVsCode,
    },
    vscode: { action: vsPlan.action, target: vsPlan.target, spawnOpts: { ...VS_SPAWN_OPTS, unref: true }, envScrub: scrubRule.vscode },
    // envDelta is the DELTA ONLY — never the inherited environment, so a dry-run captured in a CI
    // log can't spill anything. Always carries both title markers (empty when the flag was absent —
    // every launch is authoritative over them) and CC_LAUNCH_NAME ('' on a resume); CLAUDE_CONFIG_DIR
    // only when --config-dir was given.
    // envScrub is the removal rule from the list file (null when it is missing or invalid).
    claude: { argv: claudeArgv, envDelta, envScrub: scrubRule.claude },
    tile: {
      enabled: tilePlan.enabled, reason: tilePlan.reason, side: tilePlan.side, ratio: tilePlan.ratio,
      captureMethod: tilePlan.captureMethod, snapGroup: tilePlan.snapGroup, titleMatch: tilePlan.titleMatch,
      projectMatch: tilePlan.projectMatch, pollMs: tilePlan.pollMs, wait: tilePlan.wait,
      ...(pair ? { terminalPid: tilePlan.terminalPid } : {}),
    },
  }) + '\n');
  process.exit(0);
}

// Pair mode has nothing to fall through to: with no `code` on PATH there is no VS Code to open, so
// it says so (the existing reason, one line) and fails — where a launch would skip silently.
if (pair && vsPlan.action === 'skip-no-cli') {
  console.error('vscode-no-cli: the `code` command is not on PATH, so VS Code cannot be opened.');
  process.exit(1);
}

// From here on something is spawned (claude, or VS Code in pair mode). The shell function runs the
// launcher three times per `cc` (the two print seams and this launch), so the missing-list line is
// printed here, once, and never on the seams or the dry run.
if (!scrubList) console.error(`cc: ${SCRUB_FILE} is missing or invalid, so inherited session variables are not cleared. Reinstall to restore it.`);

// Windows tiling: capture the terminal's HWND BEFORE VS Code opens. At launch the foreground window
// IS the terminal at this instant; in pair mode the parent walk names the tab's shell and the window
// owning its console is taken, with the foreground capture as the fallback. Any failure → null → tiling
// silently skipped; the claude launch is untouched.
let termHwnd = null;
let captureUsed = 'foreground-sync';   // the method that actually produced termHwnd (the plan's is the intent)
if (tilePlan.enabled && !fakeTileResult) {
  tlog(`plan=${JSON.stringify(tilePlan)}`);
  try {
    if (pair && consolePid) { termHwnd = consoleWindowHwnd(consolePid); if (termHwnd) captureUsed = 'parent-walk'; }
    if (!termHwnd) termHwnd = captureForegroundHwnd();
  } catch (e) { termHwnd = null; tlog(`capture threw ${e}`); }
}

if (vsPlan.exe) {
  try {
    const [vsExe, ...vsArgs] = shimVector(vsPlan.exe, [vsPlan.target]);
    // A VS Code this call cold-starts hands its environment to every integrated terminal, so it gets
    // the scrubbed one (no valid list: the inherited environment, as before). Set on the shared opts
    // only here, after the dry-run exit, so the plan never prints an environment.
    if (scrubRule.vscode) VS_SPAWN_OPTS.env = withoutVars(process.env, scrubRule.vscode.names, scrubRule.vscode.prefixes);
    spawn(vsExe, vsArgs, VS_SPAWN_OPTS).unref();   // the one VS Code spawn site
  } catch { /* never block or fail the claude launch */ }
}

// Pair mode: WAIT for the tiler, then exit. The /vscode report must follow the arrangement, and this
// process has no claude to block on, so the tiler runs synchronously — bounded by its own poll
// deadline plus slack for Add-Type and the snap gesture, so a hung tiler cannot hang the session.
// Same spawn opts as the launch path (no `detached`: DETACHED_PROCESS starves powershell.exe of a
// console and the script never runs — `windowsHide` is the working alternative).
if (pair) {
  let outcome;
  if (fakeTileResult) {                      // the test seam: no tiler, no windows touched
    outcome = tileOutcome(readTileResult(fakeTileResult));
    tlog(`fake result seam ${fakeTileResult} -> ${JSON.stringify(outcome)}`);
  } else if (!tilePlan.enabled) {
    outcome = { tile: tilePlan.reason, focus: 'other' };   // tiling never ran; the reason says why
  } else if (!termHwnd) {
    outcome = { tile: 'no-terminal-window', focus: 'other' };
    tlog(`tiler NOT run (termHwnd=${termHwnd})`);
  } else {
    const resultPath = join(tmpdir(), `cc-tile-result-${process.pid}.json`);
    try {
      // Slack over the poll deadline: Add-Type, the two snaps, the two guarded dismissals and the
      // final refocus. A tiler killed here writes no result, which reports as 'unknown' — never as a
      // tiling that succeeded.
      spawnSync('powershell.exe', psArgs(tilerScript(termHwnd, tilePlan, resultPath)), { ...TILE_SPAWN_OPTS, timeout: tilePlan.pollMs + 7000 });
      tlog(`tiler finished termHwnd=${termHwnd}`);
    } catch (e) { tlog(`tiler threw ${e}`); }
    outcome = tileOutcome(readTileResult(resultPath));      // no result (timeout, crash) → 'unknown'
    try { rmSync(resultPath, { force: true }); } catch {}
    tlog(`tiler result ${JSON.stringify(outcome)}`);
  }
  // One summary line for the caller (/vscode words its report from this): what the arrangement
  // BECAME, read back from the tiler's own result — not the fact that the tiler was started, which
  // is what used to be reported and was true of a run whose second snap never landed. `terminal` is
  // the capture method that produced the window, so a walk that resolved a pid but no window reads
  // as the fallback.
  process.stdout.write(JSON.stringify({
    mode: 'pair', vscode: vsPlan.action,
    tile: outcome.tile, focus: outcome.focus,
    terminal: captureUsed,
  }) + '\n');
  process.exit(0);
}

// Windows tiling: spawn the detached tiler (best-effort; never blocks or fails the claude launch).
if (tilePlan.enabled && termHwnd) { try { spawnTiler(termHwnd, tilePlan); tlog(`tiler spawned termHwnd=${termHwnd}`); } catch (e) { tlog(`tiler spawn threw ${e}`); } }
else if (tilePlan.enabled) { tlog(`tiler NOT spawned (termHwnd=${termHwnd})`); }

// --- launch claude and follow its session ---------------------------------------------------------
// Only a file written by THIS launch may be read by the shell's --print-title call after it, so a
// leftover from an earlier launch in the same shell (one that was killed before it could clean up)
// is deleted before the child starts.
deleteExitTitleFile(process.ppid);

// The child's config home: --config-dir when given, else Claude Code's default. Exact, because the
// child env carries no CLAUDE_CONFIG_DIR without the flag (deleted above).
const childHome = flags.configDir || join(homedir(), '.claude');

// While the child runs, a Ctrl+C that reaches the whole console group (Claude Code reads it as a key)
// must end at most Claude Code, never this launcher: an exited launcher would leave the shell's
// prompt and Claude Code fighting over one console. Installed before the spawn.
process.on('SIGINT', () => {});

// The asynchronous spawn (same argv, stdio and env as before) is what lets the launcher learn the
// child's pid while the child runs. Its registry entry is read at once and then every second; the
// last entry that reads cleanly is kept — a missing or half-written file changes nothing. Following
// the entry, not an id the launcher chose, is what tracks a resume picked in the picker, `/clear`
// (a new session id in the same process) and `/resume` from inside the session.
let lastEntry = null;
let poll = null;
let finished = false;
let child;
const launchedAt = Date.now();
try { child = spawn(claudeArgv[0], claudeArgv.slice(1), { stdio: 'inherit', env: childEnv }); }
catch (e) { child = null; finishLaunch(null, e); }
if (child) {
  const readEntry = () => { const e = readRegistryEntry(childHome, child.pid); if (e) lastEntry = e; };
  readEntry();
  poll = setInterval(readEntry, 1000);
  child.on('error', (e) => finishLaunch(null, e));
  child.on('exit', (code, signal) => finishLaunch(code, null, signal));
}

// Exit ledger: one JSON line per Claude Code exit in ~/.claude/claude-exits.ndjson, whichever config
// home the session used, so crashes (a non-zero code, such as a Bun panic) can be dated and counted.
// Windows records nothing when Bun crashes. Best-effort: a failed write never changes the exit.
function recordExit(code, error, signal) {
  try {
    appendFileSync(join(homedir(), '.claude', 'claude-exits.ndjson'), JSON.stringify({
      ts: new Date().toISOString(), host: hostname(), code: typeof code === 'number' ? code : null,
      signal: signal || null, error: error ? String(error) : null,
      minutes: Math.round((Date.now() - launchedAt) / 600) / 100,
      cwd: loc, configDir: flags.configDir || null,
      sessionId: lastEntry?.sessionId || null, name: lastEntry?.name || null,
    }) + '\n');
  } catch {}
}

function finishLaunch(code, error, signal = null) {
  if (finished) return;
  finished = true;
  if (poll) clearInterval(poll);
  recordExit(code, error, signal);

  // The session's final name: its transcript's last recorded title (which catches a rename in the
  // last second before exit), else the registry's name, sanitised and carrying this launch's markers.
  // Not renamed — the result equals the launch title, or there is no session to read (too short for
  // one poll, headless, an npm `claude.cmd` whose pid is not the session's) — keeps today's behaviour.
  let exitTitle = title;
  if (lastEntry) {
    const file = findTranscript(childHome, lastEntry.sessionId);
    const r = composeExitTitle({
      transcriptName: file ? lastCustomTitle(file) : null,
      registryName: lastEntry.name,
      launchTitle: title, prefix: flags.titlePrefix, suffix: flags.titleSuffix,
    });
    if (r.renamed) {
      exitTitle = r.title;
      // Windows Terminal reverts a child-set title when the child exits, so the shell re-owns the tab
      // through --print-title, which reads this file. Other platforms' terminals keep a child's title
      // and their `cc` function never calls --print-title: the OSC 2 below is enough there.
      if (process.platform === 'win32') {
        writeExitTitleFile(process.ppid, {
          title: exitTitle, cwd: loc, configDir: flags.configDir,
          titlePrefix: flags.titlePrefix, titleSuffix: flags.titleSuffix, writtenAt: Date.now(),
        });
      }
    }
  }

  // Re-assert the tab title on exit. Claude Code retitles the terminal while it runs and leaves it on
  // its own title when it quits. This OSC 2 restores the session's title on terminals that keep a
  // child's title after the child exits (iTerm2 / most *nix terminals). Windows Terminal instead
  // reverts to the shell's own title on child exit, so there the `cc` function re-owns it via
  // --print-title + $Host.UI.RawUI.WindowTitle — this write is harmless there (pwsh overwrites it next).
  if (exitTitle) termWrite(`${ESC}]2;${exitTitle}${BEL}`);

  process.exit(typeof code === 'number' ? code : (error ? 1 : 0));
}
