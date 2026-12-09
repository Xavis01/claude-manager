# Claude Manager: especificação

Versão 0.1.0, 09/12/2026.

## Problema

Quem tem mais de uma assinatura do Claude e roda vários agentes do Claude Code em paralelo precisa:

1. escolher em qual conta cada terminal roda;
2. ver o uso de cada conta (janelas de 5h e 7 dias) e quando reseta;
3. ver o contexto e o estado de cada terminal;
4. passar um terminal para outra conta sem perder a conversa.

Trocar o login global (`/login` ou `cswap switch`) muda todos os terminais de uma vez. Assim, todos esgotam a mesma conta juntos, e as sessões abertas podem parar com "This session belongs to another account".

## Decisões

- **Modo sessão do claude-swap** (`cswap run N`): cada terminal fica numa conta fixa, isolada por `CLAUDE_CONFIG_DIR`. Login e tokens são do cswap. A extensão nunca mexe em credenciais.
- **Extensão para a IDE, não um app separado:** editor, git, commits e diff continuam sendo os da IDE.
- **Telemetria local via recursos oficiais do Claude Code:** hooks (estado) e statusLine (contexto, modelo, limites). Os scripts gravam JSON em `~/.claude-manager/` e a extensão lê esses arquivos.
- **Ligação terminal ↔ sessão:** a variável `CM_TERM_ID` no ambiente do terminal, que o Claude Code repassa aos hooks. Validado no Claude Code 2.1.340.

## Componentes

| Peça | Arquivo | Função |
|---|---|---|
| Hook | `bin/cm-hook.js` | SessionStart, UserPromptSubmit, Stop, Notification e SessionEnd → `hooks/<sessão>.json` (estado, terminal, conta, pasta, transcript). Não imprime nada. |
| Status line | `bin/cm-statusline.js` | Imprime a linha do terminal e grava `status/<sessão>.json` (contexto, tokens, modelo, limites 5h/7d). |
| Instalador | `bin/setup.js` | Adiciona e remove hooks e statusLine no `settings.json`, com backup. Não sobrescreve a statusLine do usuário sem perguntar, e a devolve ao desinstalar. |
| Contas | `src/core/accounts.ts` | Lê `cswap list --json`, escolhe a conta com mais folga e gera os alertas. |
| Sessões | `src/core/sessions.ts` | Junta os dois arquivos de cada sessão, deduz o estado e limpa registros velhos. |
| Terminais | `src/terminals.ts` | Cria terminais (`powershell -NoExit -Command cswap run N`) com `CM_TERM_ID`, e os recupera após recarregar a janela. |
| Painel | `src/panel.ts`, `media/` | Webview na barra lateral. |
| Controlador | `src/extension.ts` | Leitura periódica, notificações, comandos, perfis de terminal e o "mover". |

## Estados de um terminal

`idle` (SessionStart, Stop), `working` (UserPromptSubmit), `waiting` (Notification de permissão ou diálogo), `ended` (SessionEnd). Depois de responder uma permissão não há evento, então `waiting` volta a `working` quando a status line atualiza depois do aviso.

## Mover de conta

1. Confirma, se o agente estiver trabalhando ou esperando.
2. Envia Esc (se ocupado) e `/exit`, e espera o SessionEnd (até 20s).
3. No mesmo shell, roda `cswap run <nova> -- --resume <sessão>`. Se a conversa nunca foi salva (sessão vazia), abre uma nova.
4. Renomeia a aba.

O custo é a releitura da conversa sem cache na primeira resposta.

## Escolha da conta com mais folga

`folga = 100 − max(5h%, 7d%)`, menos `terminalLoadPenalty` (15) por terminal já aberto na conta. Contas desativadas no cswap ou em 100% ficam de fora. Uso desconhecido conta como 50%.

## Testes

- `npm test`: 21 testes unitários e de scripts (processos Node reais, `settings.json` temporário).
- `out/test/integration/run.js`: abre um VS Code real com perfil temporário, cria um terminal pela extensão, espera a sessão aparecer, faz `/exit` e retoma a sessão via cswap. Não envia prompt ao modelo.

## Fora do escopo desta versão

- Trocar a conta de um processo Claude em execução sem reiniciá-lo (o Claude Code não permite).
- Publicar no Open VSX ou no Marketplace (requer conta de publisher). A distribuição é pelo `.vsix` nas Releases do GitHub.
- Ícone em PNG para loja.
