<div align="center">

# pi-session-dashboard

**`/dashboard` for [pi](https://pi.dev): every session in one panel, with live status across processes.**

[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)

English · [中文](README.zh-CN.md)

</div>

<!-- TODO: GIF of several pi panes, /dashboard showing Working / Needs input, sending a prompt -->

Run several pi agents at once and you lose track of which one is working, which one waits for you, and where yesterday's session went. `/dashboard` puts them all in one list:

1. **Current + worktrees:** this session and its parent, child and sibling-worktree sessions.
2. **Other live agents:** other pi processes running this extension, plus Herdr panes, sorted Needs input → Working → Done → Unknown → Idle.
3. **History:** every other saved session, folded by default.

Select one to preview its working directory, Git branch and dirty state, last prompt and latest response or tool activity.

## Install

```bash
pi install git:github.com/zzhan111/pi-session-dashboard
```

Then `/reload` and run `/dashboard`. Every pi process you want to see live needs this extension loaded.

## What you can do

| Key | Action |
|---|---|
| `↑` `↓` / `j` `k` / `PgUp` `PgDn` | Move |
| `/` | Search by name, directory or session ID |
| `g` | Scope: current repo → current directory → everything |
| `h` | Show or hide history |
| `Enter` | Resume a saved session (pi's native session switch), or jump to a Herdr agent's terminal |
| `Tab`, then `Enter` | Write a prompt and send it to the selected session (a saved session is resumed first) |
| `w` | Branch the selected idle or saved session into its own Git worktree (`pi/<topic>-<suffix>` under `.pi-worktrees/`), optionally copying uncommitted changes |
| `Esc` / `q` | Close; your drafts are kept |

A session open in another pi process is preview-only, so two processes never write the same history.

## Live status

Each pi process writes a small status file with a 5-second heartbeat under `~/.pi/agent/dashboard/live/` (files are 0600); the panel refreshes every second. Inside [Herdr](https://herdr.dev), it also reads the Herdr server's agents. Needs input comes from `question` / `ask_user_question` tools or Herdr's blocked state. Nothing is sent to a model unless you send a prompt yourself.

## Works with

- [pi-build-ui](https://github.com/zzhan111/pi-build-ui): `/dashboard` is in its `Alt+K` menu.

## Development

```bash
npm test                              # unit tests
python3 test/check-dashboard.py       # real pi + tmux, no model calls
python3 test/check-dashboard-worktrees.py
```

Architecture and failure handling (Chinese): [docs/dashboard-architecture.md](docs/dashboard-architecture.md).

## License

MIT
