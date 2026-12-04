---
description: Show the status line's figures as a table — verdict, model, cost, context, leg trend, quota gauges, sub-agents, repo — in any session, including the desktop app, which has no status line.
argument-hint: ""
allowed-tools: Bash(node "${CLAUDE_CONFIG_DIR:-$HOME/.claude}/f-stats.mjs")
---

# /f-stats

Print this session's status-line figures as one labeled table. A script builds the whole table; your reply is its output and nothing else.

## How to run

Run one command. The script lives in the **config home**, which is `$CLAUDE_CONFIG_DIR` when it is set, else `$HOME/.claude`.

Run it through the **Bash tool** (bash, zsh, or Git Bash on Windows), exactly as written, with nothing substituted. The shell picks the config home, and the `allowed-tools` line above approves this exact command, so it runs without a permission prompt. Any other spelling asks the user first.

    node "${CLAUDE_CONFIG_DIR:-$HOME/.claude}/f-stats.mjs"

Only if the Bash tool is unavailable or the call is refused (some setups block it with a hook), run it through the **PowerShell tool** instead: `node "<config home>/f-stats.mjs"`, with `<config home>` written out as an absolute path with forward slashes: the value of `$env:CLAUDE_CONFIG_DIR` when it is set, else `$HOME/.claude` with the user's home folder spelled out (a drive letter, then the folder). Nothing pre-approves this form, so the user approves it once per run.

## Reply

- Paste the command's stdout **verbatim** as your whole reply: nothing before it, nothing after it, and **no code fence** around it (a fenced table does not render as a table).
- If the command itself cannot run (no `node`, or the script is missing), reply with one line naming the error.

Do not spawn a sub-agent, do not analyze the figures, and do not add a written read.
