# Changelog

## 0.1.6 (2026-12-09)

- Account bars no longer flip between two numbers. Each session reports the usage it saw on its own last request, and an idle one keeps repeating an old, lower number every 30 s. Within one window usage only grows, so the panel now takes the highest reading of the current window instead of the latest one.

## 0.1.5 (2026-12-09)

- Each card shows your last message under the conversation title, on one line.
- Clicking the title (▸) opens the first and the last message in full; clicking again closes them.
- Conversations too short for Claude Code to name (a plain "hi") are titled by their first message.
- The context bar shows the token count next to the percentage instead of on a line of its own.

## 0.1.4 (2026-12-09)

- Each terminal and session card shows the conversation's title: the one you gave it (/rename, branch) or else the one Claude Code generated. Hover for the terminal name.
- "Link to terminal" on other sessions that Claude Manager opened but lost track of (window reload): pick the terminal from a list that brings each one up as you move through it, and it is managed again.
- The statusline records the transcript path, so sessions without hook records get a title too.

## 0.1.3 (2026-12-09)

- Claude terminals stay under "Claude terminals" after a window reload. The editor reconnects them without their creation options, so the extension lost track of them and listed their sessions as "other". It now remembers each terminal by its shell's process id.

## 0.1.2 (2026-12-09)

- "Other Claude sessions" lists only sessions that are still running. The status line refreshes every 30 s, so a session whose status stops moving is gone; before, any session that never sent SessionEnd stayed listed for 12 hours (killed terminals, closed windows, old session ids after `/clear`).
- Closing a managed terminal marks its sessions as ended. Closing a terminal kills Claude without running the SessionEnd hook, which left them as "idle" for good.

## 0.1.1 (2026-12-09)

- Account bars update live: every Claude terminal reports its account's 5h/7d usage after each reply, and the panel uses it when it is newer than claude-swap's reading (marked "live").
- Sessions started without a claude-swap profile are matched to their real account by the reset times Claude Code reports, instead of being assumed to be on today's default login. Fixes terminals opened before a login change showing the wrong account.
- The unused part of each bar is drawn in faded grey.

## 0.1.0 (2026-12-09)

First release: terminals per account, account usage panel, per-terminal context and state, move a terminal to another account, alerts and notifications.
