# Claude Manager

Run several Claude Code terminals at once, each on the subscription account you choose, and see every account's usage and every terminal's context in one sidebar panel. Built for VS Code and its forks (tested on Antigravity, VS Code 1.107 base).

It does not log you in or out of anything itself: accounts are handled by [claude-swap](https://github.com/realiti4/claude-swap) (`cswap`), which keeps one isolated profile per account. Claude Manager is the cockpit on top.

> Unofficial. Not affiliated with or endorsed by Anthropic.

[Português](#português) below.

## What you get

- **A terminal per account.** "Claude (pick account)" and "Claude (most headroom)" appear in the terminal `+` menu. Each runs `cswap run <account>`, so different terminals really use different accounts at the same time.
- **Accounts panel.** 5-hour and 7-day usage of every account, reset times, plan, how many terminals are on each. The account with the most room is starred.
- **Terminals panel.** For each Claude terminal: its account, context used, model, folder, and state (working, idle, needs you).
- **Move a terminal to another account.** Closes Claude in that terminal and resumes the same conversation on the other account, in the same tab.
- **Spread the load.** "Most headroom" picks the account with the most room left, minus a penalty for every terminal already open on it.
- **Alerts.** A warning when an account reaches 85% (configurable) of a window, and a notification when a terminal you're not looking at finishes or needs your input.
- **Status line.** Every Claude terminal shows `#2 work · ctx 42% · 5h 30% ↻17:09 · 7d 12% · Opus`.

Git, the editor and diffs stay what your editor already does.

## Requirements

- [Claude Code](https://code.claude.com) and two or more subscription accounts.
- [claude-swap](https://github.com/realiti4/claude-swap) 1.5+: `uv tool install claude-swap` (or `pipx install claude-swap`).
- Node.js on your `PATH`: the hook and the status line are small Node scripts.

## Install

1. Download `claude-manager-<version>.vsix` from [Releases](https://github.com/Xavis01/claude-manager/releases).
2. In the editor: Extensions view, `...` menu, **Install from VSIX...**
3. Add your accounts to claude-swap, once:
   ```bash
   cswap add      # the account Claude Code is logged in with now
   cswap login    # each other account: open the link in a private window and paste the code back
   ```
   Do not run `/logout` in Claude Code to switch: it can revoke the login of the account you leave.
4. Accept the prompt **Set up Claude Code** (or run the command of that name). It adds five hooks and a status line to `~/.claude/settings.json`, after backing the file up. If you already have a status line, it asks before replacing it, and gives yours back if you remove the setup later.
5. Open the Claude Manager icon in the activity bar.

## How it works

```
Editor
 ├─ Claude Manager panel ─────── cswap list --json  (usage per account, every 90 s)
 │        ▲
 │        │ reads ~/.claude-manager/{hooks,status}/<session>.json
 │        │
 └─ Terminal (env CM_TERM_ID=…) ─ cswap run N ─ claude
                                                 ├─ hooks       → state of the session
                                                 └─ status line → context, model, limits
```

Every terminal the extension opens carries a `CM_TERM_ID` variable. Claude Code passes its environment to its hooks, so each session can be tied back to its terminal. The account comes from `CLAUDE_CONFIG_DIR`, which `cswap run` points at the account's profile.

Everything stays on your machine. No network calls besides the ones cswap and Claude Code already make.

## Good to know

- **Moving costs a re-read.** A running Claude process can't change account, so "move" exits Claude and resumes the conversation on the other account. The first reply re-reads the whole conversation without cache, and if the accounts are in different organizations some models redo earlier reasoning. Move between tasks, not in the middle of one.
- **Moving a working agent interrupts it.** The panel asks first. Files on disk are never touched.
- **An empty conversation can't be resumed** (Claude Code saves nothing until the first message), so moving a brand-new terminal starts a fresh session on the other account.
- **"Needs you" is detected for permission prompts.** After you answer one, the state goes back to working when Claude writes again.
- **Terminals opened outside the extension** (plain `claude`) appear under "Other Claude sessions", read only, while they are running. A session counts as running while its status line keeps refreshing (every 30 s); closed or killed ones drop off within about a minute and a half. If a terminal Claude Manager opened ends up there (a window reload can lose track of it), use "Link to terminal" on its card.
- **Account names** in the panel are the cswap alias, or the part of the email before `@`. Set an alias with `cswap alias 2 work`.
- **Windows:** without Developer Mode, cswap copies `settings.json` into each account profile at every launch instead of linking it. Changes you make to settings inside a session are then lost at the next launch. Turning Developer Mode on avoids it.

## Settings

| Setting | Default | |
|---|---|---|
| `claudeManager.cswapPath` | `cswap` | Path to the cswap executable |
| `claudeManager.pollSeconds` | `90` | How often usage is read |
| `claudeManager.alertPercent` | `85` | Warn at this % of a window |
| `claudeManager.notifyWhenDone` | `true` | Notify when a terminal finishes or needs you |
| `claudeManager.terminalLoadPenalty` | `15` | Points subtracted per open terminal when picking "most headroom" |
| `claudeManager.language` | `auto` | `auto`, `en` or `pt-BR` |

## Uninstall

Run **Claude Manager: Remove Claude Code hooks + status line**, then uninstall the extension. Data lives in `~/.claude-manager` and can be deleted.

The scripts can also be managed by hand: `node bin/setup.js install|uninstall|status`.

## Development

```bash
npm install
npm test                     # unit + script tests
npm run package              # builds the .vsix
# integration test in a real editor (opens Claude in a trusted folder, sends no prompt):
CODE_EXE="/path/to/Code" CM_IT_CWD="/a/trusted/project" node out/test/integration/run.js
```

## License

MIT. claude-swap is a separate project by its own authors, also MIT.

---

## Português

O Claude Manager deixa você rodar vários terminais do Claude Code ao mesmo tempo, cada um na conta de assinatura que você escolher. Um painel lateral mostra o uso de cada conta (5h e 7 dias, com horário de reset) e, para cada terminal, a conta, o contexto usado e o estado (trabalhando, parado, esperando você).

As contas são gerenciadas pelo [claude-swap](https://github.com/realiti4/claude-swap). A extensão abre cada terminal com `cswap run <conta>`, o que deixa as contas isoladas de verdade.

Funções principais:
- abrir um terminal Claude numa conta específica ou na conta com mais folga, pelo `+` do terminal ou pelo painel;
- mover um terminal para outra conta, retomando a mesma conversa na mesma aba;
- alertas quando uma conta chega a 85% e avisos quando um agente termina ou precisa de você;
- status line em cada terminal com conta, contexto e limites.

Para instalar, siga os passos de [Install](#install) acima. A interface fica em português automaticamente se o editor estiver em português; senão, use a configuração `claudeManager.language` = `pt-BR`.
