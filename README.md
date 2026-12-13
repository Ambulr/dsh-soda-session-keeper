# Session Keeper

One DeepSeek Harness plugin for two jobs:

- **Wake**: when an enabled session has been idle long enough, wake it once with `agent.followup()` and let the model decide whether to speak up or keep working;
- **Watch**: when a session starts working, check whether memory files changed, run a boot self-check for audit and market follow-ups, and nudge a session that has gone too long without a summary.

[中文](README.zh.md) | English

## Features

- **Per-session wake toggle**: the composer toolbar button controls the current session; enabled sessions show a filled dot at the end of their row in the session list. New sessions start off.
- **Behaviour mode**: `talk` outputs text only; `act` allows reading files, running commands and modifying content.
- **Session watching (separate master switch, off by default)**:
  - when memory files change, name the files that changed;
  - the check runs at turn start: the notice is injected into the first step of the new turn, so the model sees it before it speaks, without waiting for a tool call;
  - reminder log: every notice is appended as one JSONL line (time / kind / source / files / delivery) for later tuning; `~/.dsh/dsh-session-keeper-notices.jsonl`, rotated at 2 MB;
  - changes are attributed: the session's own writes (tracked from the write tools) are absorbed at turn end; changes made elsewhere are recorded and reported at the next turn start; timestamp-only touches are skipped after re-reading the file;
  - on a session's first start, report only overdue items — audit and market follow-ups; stay quiet when both are fresh;
  - when a session has real conversation and has gone past the summary threshold, nudge it to write a summary.
- **Unread reminders**: while a reminder is still waiting to be picked up, the session row shows a hollow ring (a filled dot means wake is on).
- **Model tool `auto_wake_set`**: lets the model toggle auto-wake for the **current** session, accepting only `enabled`; the session id comes from the execution context. Useful for external entry points (e.g. a QQ bot menu).
- **Manual trigger**: the settings page's "trigger now" ignores interval and daily cap, for verifying the configuration.

## How it works

| Part | Approach |
|---|---|
| Polling | A single timer drives both watching and waking; watching runs first (state transitions), wake checks last |
| Wake | `ctx.agents.list()` returns live agents; when `status === 'idle'` and the session toggle is on, call `agent.followup(message)` |
| Idle detection | While not idle, keep refreshing the last-active timestamp; once idle it stops, and the difference is the idle duration |
| Reminder delivery | Queued as pending, then attached to `tools/post-execute` `additionalContexts`; flushed immediately when a turn ends; `followup` fallback if still unclaimed after `pendingTtlSec` |
| Memory snapshot | A `{relative path: mtime}` map; stamp = file count + sum of all mtimes, so changing any file is caught |
| Composer button | Registered on `conversation.input.left`, reading the current `sessionId` from slot props |
| Session row marker | Registered on `sidebar.session.row.trailing`: filled dot = wake on, hollow ring = unread reminder |
| Settings panel | Registered on `settings.section` and `plugins.bundle.config` |
| Data | The Host half serves `/dsh-session-keeper/state` and `/dsh-session-keeper/config` on the DSH webServer; the client shares one polling loop |

## Install

```bash
dsh plugin install <this directory>
```

or install it into the current profile with `plugin_manager install_bundle`.

## Configuration

The config file is `~/.dsh/dsh-session-keeper.json` (or `DSH_HOME` when set). Values saved from the settings page override the baseline in `cordis.patch.yml`.

| Key | Default | Meaning |
|---|---|---|
| `sessions` | `{}` | Wake toggles, `sessionId -> true`; not listed means off |
| `mode` | `act` | `talk` = text only; `act` = can read, run and modify |
| `intervalMin` | 30 | Minimum minutes between two auto-wakes |
| `idleMin` | 10 | Minutes a session must be idle before it is woken |
| `maxPerDay` | 8 | Daily wake cap, reset at local midnight |
| `tickSec` | 20 | Polling interval in seconds |
| `notify` | `false` | Watch master switch (memory notices / boot check / summary nudges) |
| `summaryHours` | 12 | Nudge only after this many hours without a summary |
| `summaryCooldownMin` | 60 | Minimum minutes between two nudges |
| `minUserMessages` | 2 | Minimum turns before a summary is worth it |
| `auditHours` | 24 | Boot check: audit overdue threshold in hours |
| `marketHours` | 6 | Boot check: market follow-up overdue threshold in hours |
| `memoryPaths` | `[]` | Empty = `<cwd>/记忆` + `<cwd>/AGENTS.md` |
| `opsDir` | `''` | dsh-restore directory; empty skips the boot check and uses a generic summary hint |
| `pendingTtlSec` | 30 | Seconds before an unclaimed reminder is delivered with `followup` |
| `wake` | `true` | `false` delivers reminders with `inject` only |

## Test

```bash
node test.mjs
```

Drives the real `SessionKeeper` with a fake `ctx` and fake agents. 62 checks cover config defaults; wake toggle, interval, idle threshold, daily cap, subagent skip, manual trigger and mode; reminder delivery, boot check, memory file naming, self-write absorption, external changes during a turn, timestamp-only touches, turn-start injection and the reminder log; the unread snapshot; routes and tools; one tick driving both halves; and `auto_wake_set` syncing both config copies and persisting.

## Known limits

- Main sessions only; subagents are skipped.
- Never creates a session; nothing happens when no session is enabled.
- Each wake is a full model request carrying that session's history, so keep the interval reasonable.
- Today's wake count and idle start times live in memory and reset when DSH restarts.
- Wake messages appear as user-role messages with source `proactive`; watch reminders use source `session-keeper`.
- With no `opsDir`, the plugin does not read `dsh-restore` audit or market files and gives no hard-coded summary command — the release never guesses private paths.

## Where it comes from

Merged from [dsh-soda-auto-wake](https://github.com/Ambulr/dsh-soda-auto-wake) 1.1.0 and `dsh-soda-session-caretaker` 0.5.0. Both older projects are archived and no longer maintained; everything lives on here.

## Other projects by the author

- [dsh-soda-todo-nag](https://github.com/Ambulr/dsh-soda-todo-nag) — todo-list discipline guard
- [dsh-soda-price-radar](https://github.com/Ambulr/dsh-soda-price-radar) — multi-platform price comparison
- [dsh-soda-download-radar](https://github.com/Ambulr/dsh-soda-download-radar) — download radar for DSH
- [dsh-soda-market-radar](https://github.com/Ambulr/dsh-soda-market-radar) — GitHub / marketplace change monitor
- [dsh-soda-restore](https://github.com/Ambulr/dsh-soda-restore) — memory audit and session archiving
- [soda-memory-seed](https://github.com/Ambulr/soda-memory-seed) — memory framework template
- [soda-persona-seed](https://github.com/Ambulr/soda-persona-seed) — persona skeleton template

## License

MIT
