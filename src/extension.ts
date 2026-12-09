import * as vscode from 'vscode';
import * as fs from 'fs';
import * as path from 'path';
import { execFile } from 'child_process';
import {
  Account, AccountsSnapshot, accountKeys, applyLiveUsage, busiestPct, newAlerts, parseCswapList, pickBest,
} from './core/accounts';
import {
  MatchContext, SessionState, SessionView, cleanup, isLive, latestByTerm, markTerminalEnded, readSessions,
  writeAccountsCache,
} from './core/sessions';
import { T, makeT, stringsFor } from './core/i18n';
import { TerminalManager } from './terminals';
import { TitleCache } from './core/titles';
import { PanelMessage, PanelProvider } from './panel';

// bin/setup.js is plain JS shared with the command line; out/ and bin/ are siblings.
// eslint-disable-next-line @typescript-eslint/no-var-requires
const setup = require('../bin/setup.js') as {
  install(o: { sourceDir: string; forceStatusLine?: boolean }): { settingsPath: string; statusLine: string };
  uninstall(): { settingsPath: string };
  status(): {
    settingsPath: string; readable: boolean; error?: string; hooksInstalled?: boolean;
    statusLine?: 'none' | 'ours' | 'other'; scriptsInstalled?: boolean;
  };
  refreshScripts(sourceDir: string): void;
};

const CSWAP_URL = 'https://github.com/realiti4/claude-swap#installation';
const SESSION_TICK_MS = 2000;

function cfg() {
  return vscode.workspace.getConfiguration('claudeManager');
}

function language(): string {
  const l = cfg().get<string>('language', 'auto');
  return l === 'auto' ? vscode.env.language : l;
}

function sleep(ms: number) {
  return new Promise((r) => setTimeout(r, ms));
}

function round(n: number | null | undefined): string {
  return n == null ? '–' : String(Math.round(n));
}

export class Controller implements vscode.Disposable {
  private t: T = makeT(language());
  private snapshot: AccountsSnapshot = { activeNumber: null, accounts: [], fetchedAt: 0 };
  private sessions: SessionView[] = [];
  /** cswap's accounts, with newer usage from running sessions laid over them. */
  private live: Account[] = [];
  byTerm = new Map<string, SessionView>();
  private prevStates = new Map<string, SessionState>();
  private seenAlerts = new Set<string>();
  private inflight?: Promise<void>;
  private cswapMissing = false;
  private cswapMissingShown = false;
  private setupState = setup.status();
  private titles = new TitleCache();
  private lastRendered = '';
  private pollTimer?: NodeJS.Timeout;
  private tickTimer?: NodeJS.Timeout;
  private subs: vscode.Disposable[] = [];
  readonly terminals: TerminalManager;
  readonly panel: PanelProvider;
  private statusItem: vscode.StatusBarItem;

  constructor(private ctx: vscode.ExtensionContext) {
    this.terminals = new TerminalManager(() => cfg().get<string>('cswapPath', 'cswap'), ctx.workspaceState);
    this.panel = new PanelProvider(ctx.extensionUri, (m) => this.onPanelMessage(m));
    this.statusItem = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Left, 50);
    this.statusItem.command = 'workbench.view.extension.claudeManager';
    this.subs.push(
      this.terminals,
      this.statusItem,
      vscode.window.registerWebviewViewProvider(PanelProvider.viewId, this.panel),
      this.terminals.onDidChange(() => this.render()),
      this.terminals.onDidClose((termId) => {
        if (markTerminalEnded(termId)) this.tickSessions();
      }),
      vscode.window.onDidChangeActiveTerminal(() => this.render()),
      vscode.workspace.onDidChangeConfiguration((e) => {
        if (!e.affectsConfiguration('claudeManager')) return;
        this.t = makeT(language());
        this.startPolling();
        this.render(true);
      }),
    );
  }

  dispose(): void {
    if (this.pollTimer) clearInterval(this.pollTimer);
    if (this.tickTimer) clearInterval(this.tickTimer);
    this.subs.forEach((d) => d.dispose());
  }

  start(): void {
    try { cleanup(); } catch { /* best effort */ }
    // Keep the installed hook scripts in step with this version of the extension.
    if (this.setupState.scriptsInstalled) {
      try { setup.refreshScripts(this.binDir()); } catch { /* keep the old copy */ }
    }
    this.startPolling();
    this.tickTimer = setInterval(() => this.tickSessions(), SESSION_TICK_MS);
    this.tickSessions();
    void this.refreshAccounts();
    void this.maybePromptSetup();
  }

  private binDir(): string {
    return path.join(this.ctx.extensionPath, 'bin');
  }

  private startPolling(): void {
    if (this.pollTimer) clearInterval(this.pollTimer);
    const secs = Math.max(30, cfg().get<number>('pollSeconds', 90));
    this.pollTimer = setInterval(() => void this.refreshAccounts(), secs * 1000);
  }

  // ---- cswap -------------------------------------------------------------

  private runCswap(args: string[], timeout = 90_000): Promise<string> {
    const exe = cfg().get<string>('cswapPath', 'cswap');
    return new Promise((resolve, reject) => {
      execFile(exe, args, { timeout, windowsHide: true, maxBuffer: 8 << 20 }, (err, stdout, stderr) => {
        // On a handled error cswap still prints a JSON payload: let the parser report it.
        if (err && !stdout) {
          reject(Object.assign(err, { stderr: String(stderr || '') }));
          return;
        }
        resolve(String(stdout));
      });
    });
  }

  /** Reads usage with cswap. Calls made while a read is running share it. */
  refreshAccounts(): Promise<void> {
    if (!this.inflight) {
      this.inflight = this.doRefreshAccounts().finally(() => { this.inflight = undefined; });
    }
    return this.inflight;
  }

  private async doRefreshAccounts(): Promise<void> {
    try {
      const text = await this.runCswap(['list', '--json']);
      this.cswapMissing = false;
      this.snapshot = parseCswapList(text);
      try {
        writeAccountsCache(this.snapshot.activeNumber, this.snapshot.accounts, accountKeys(this.snapshot.accounts));
      } catch { /* statusline falls back to #slot */ }
      this.live = applyLiveUsage(this.snapshot, this.sessions);
      this.checkAlerts();
    } catch (e: any) {
      if (e && e.code === 'ENOENT') {
        this.cswapMissing = true;
        if (!this.cswapMissingShown) {
          this.cswapMissingShown = true;
          void vscode.window.showErrorMessage(this.t('cswapMissing'), this.t('installHelp')).then((r) => {
            if (r) void vscode.env.openExternal(vscode.Uri.parse(CSWAP_URL));
          });
        }
      } else {
        const detail = (e && (e.stderr || e.message)) || String(e);
        this.snapshot = { ...this.snapshot, error: String(detail).trim().split('\n').slice(-1)[0] };
      }
    } finally {
      this.render();
    }
  }

  private checkAlerts(): void {
    const threshold = cfg().get<number>('alertPercent', 85);
    for (const a of newAlerts(this.live, threshold, this.seenAlerts)) {
      this.seenAlerts.add(a.key);
      void vscode.window.showWarningMessage(
        this.t('alert', a.account.number, a.account.label, Math.round(a.pct), a.window),
      );
    }
  }

  // ---- sessions ----------------------------------------------------------

  private matchContext(): MatchContext {
    return { activeNumber: this.snapshot.activeNumber, keys: accountKeys(this.snapshot.accounts) };
  }

  private tickSessions(): void {
    this.sessions = readSessions(this.matchContext());
    this.byTerm = latestByTerm(this.sessions);
    this.live = applyLiveUsage(this.snapshot, this.sessions);
    this.checkAlerts();
    const notify = cfg().get<boolean>('notifyWhenDone', true);
    for (const m of this.terminals.list()) {
      const v = this.byTerm.get(m.termId);
      if (!v) continue;
      if (v.slot != null && v.slot !== m.slot && v.state !== 'ended') this.terminals.setSlot(m.termId, v.slot);
      const prev = this.prevStates.get(m.termId);
      this.prevStates.set(m.termId, v.state);
      if (!notify || prev === undefined || prev === v.state) continue;
      const looking = vscode.window.state.focused && vscode.window.activeTerminal === m.terminal;
      if (looking) continue;
      let msg: string | null = null;
      if (v.state === 'waiting') msg = this.t('waitingNotice', m.terminal.name);
      else if (prev === 'working' && v.state === 'idle') msg = this.t('doneNotice', m.terminal.name);
      if (msg) {
        void vscode.window.showInformationMessage(msg, this.t('show')).then((r) => {
          if (r) m.terminal.show();
        });
      }
    }
    this.render();
  }

  waitForEnded(sessionId: string, timeoutMs: number): Promise<boolean> {
    return new Promise((resolve) => {
      const started = Date.now();
      const check = () => {
        const s = readSessions(this.matchContext()).find((x) => x.sessionId === sessionId);
        if (s && s.state === 'ended') return resolve(true);
        if (Date.now() - started > timeoutMs) return resolve(false);
        setTimeout(check, 400);
      };
      check();
    });
  }

  // ---- actions -----------------------------------------------------------

  private accountName(a: Account): string {
    return this.t('terminalName', a.number, a.label);
  }

  private account(slot: number): Account | undefined {
    return this.live.find((a) => a.number === slot);
  }

  private best(): Account | null {
    return pickBest(
      this.live,
      this.terminals.countPerAccount(),
      cfg().get<number>('terminalLoadPenalty', 15),
    );
  }

  async pickAccount(excludeSlot?: number): Promise<Account | undefined> {
    if (!this.snapshot.fetchedAt) await this.refreshAccounts();
    const best = this.best();
    const counts = this.terminals.countPerAccount();
    const items = this.live
      .filter((a) => a.number !== excludeSlot)
      .map((a) => {
        const used = busiestPct(a);
        const bits = [
          `5h ${round(a.fiveHour?.pct)}%`,
          `7d ${round(a.sevenDay?.pct)}%`,
          a.plan || '',
          counts.get(a.number) ? this.t('terminalsOnAccount', counts.get(a.number)!) : '',
          a.disabled ? this.t('disabled') : '',
        ].filter(Boolean);
        return {
          label: `${best && best.number === a.number ? '$(star-full) ' : ''}#${a.number} ${a.label}`,
          description: bits.join(' · '),
          detail: used != null ? this.t('headroom', round(100 - used)) : undefined,
          account: a,
        };
      });
    if (!items.length) {
      void vscode.window.showWarningMessage(this.t('noAccounts'));
      return undefined;
    }
    const pick = await vscode.window.showQuickPick(items, { placeHolder: this.t('pickAccount') });
    return pick?.account;
  }

  async newTerminal(slot?: number): Promise<void> {
    let acc = slot != null ? this.account(slot) : await this.pickAccount();
    if (!acc && slot != null) {
      // cswap may know an account the last poll didn't (just added): open it anyway.
      this.terminals.create(slot, this.t('terminalName', slot, ''));
      return;
    }
    if (!acc) return;
    this.terminals.create(acc.number, this.accountName(acc));
  }

  async bestFresh(): Promise<Account | null> {
    if (!this.snapshot.fetchedAt) await this.refreshAccounts();
    const acc = this.best();
    if (!acc) void vscode.window.showWarningMessage(this.t('noAccountAvailable'));
    return acc;
  }

  async newTerminalBest(): Promise<void> {
    if (!this.snapshot.fetchedAt) await this.refreshAccounts();
    const acc = this.best();
    if (!acc) {
      void vscode.window.showWarningMessage(this.t('noAccountAvailable'));
      return;
    }
    this.terminals.create(acc.number, this.accountName(acc));
  }

  private async pickManagedTerminal(): Promise<string | undefined> {
    const activeId = this.terminals.idOf(vscode.window.activeTerminal);
    if (activeId) return activeId;
    const items = this.terminals.list().map((m) => ({ label: m.terminal.name, termId: m.termId }));
    if (!items.length) {
      void vscode.window.showWarningMessage(this.t('notManaged'));
      return undefined;
    }
    if (items.length === 1) return items[0].termId;
    return (await vscode.window.showQuickPick(items, { placeHolder: this.t('pickTerminal') }))?.termId;
  }

  async moveTerminal(termId?: string, toSlot?: number): Promise<void> {
    termId = termId || (await this.pickManagedTerminal());
    if (!termId) return;
    const m = this.terminals.get(termId);
    if (!m) {
      void vscode.window.showWarningMessage(this.t('notManaged'));
      return;
    }
    const view = this.byTerm.get(termId);
    if (!view) {
      void vscode.window.showWarningMessage(this.t('noSessionYet'));
      return;
    }
    const currentSlot = view.slot ?? m.slot;
    const target = toSlot != null ? this.account(toSlot) : await this.pickAccount(currentSlot);
    if (!target) return;
    if (target.number === currentSlot && view.state !== 'ended') {
      void vscode.window.showInformationMessage(this.t('sameAccount'));
      return;
    }
    if (view.state === 'working' || view.state === 'waiting') {
      const ok = await vscode.window.showWarningMessage(
        this.t('confirmMoveBusy', this.t(`state_${view.state}` as any)),
        { modal: true },
        this.t('moveAnyway'),
      );
      if (!ok) return;
    }

    // An empty conversation is never saved, so there is nothing to resume: start fresh.
    const canResume = !view.transcriptPath || fs.existsSync(view.transcriptPath);
    const cmd = this.terminals.runCommand(target.number, canResume ? view.sessionId : undefined);
    m.terminal.show();
    if (view.state !== 'ended') {
      if (view.state === 'working' || view.state === 'waiting') {
        m.terminal.sendText('\x1b', false); // Esc: stop the turn / close the prompt
        await sleep(600);
      }
      m.terminal.sendText('/exit', true);
      const ended = await this.waitForEnded(view.sessionId, 20_000);
      if (!ended) {
        void vscode.window.showErrorMessage(this.t('moveTimeout', cmd));
        return;
      }
      await sleep(1200); // let the shell print its prompt
    }
    m.terminal.sendText(cmd, true);
    this.terminals.setSlot(termId, target.number);
    this.prevStates.delete(termId);
    if (vscode.window.activeTerminal === m.terminal) {
      await vscode.commands.executeCommand('workbench.action.terminal.renameWithArg', {
        name: this.accountName(target),
      });
    }
    void vscode.window.showInformationMessage(this.t('moved', target.number));
  }

  /**
   * A terminal of ours that came back from a reload without its environment
   * shows up as an "other" session that still knows its termId. Let the user
   * point at the terminal it runs in; hovering a choice brings it up.
   */
  async linkTerminal(termId: string, slot: number | null): Promise<void> {
    const managed = new Set(this.terminals.list().map((m) => m.terminal));
    const candidates = vscode.window.terminals.filter((t) => !managed.has(t));
    if (!candidates.length) {
      void vscode.window.showInformationMessage(this.t('noTerminalToLink'));
      return;
    }
    const qp = vscode.window.createQuickPick<vscode.QuickPickItem & { terminal: vscode.Terminal }>();
    qp.placeholder = this.t('pickTerminalToLink');
    qp.items = candidates.map((t, i) => ({ label: t.name, description: `${i + 1}`, terminal: t }));
    qp.onDidChangeActive((items) => items[0] && items[0].terminal.show(true));
    const picked = await new Promise<vscode.Terminal | undefined>((resolve) => {
      qp.onDidAccept(() => { resolve(qp.selectedItems[0]?.terminal); qp.hide(); });
      qp.onDidHide(() => resolve(undefined));
      qp.show();
    });
    qp.dispose();
    if (!picked) return;
    const v = this.byTerm.get(termId);
    this.terminals.adoptAs(picked, termId, (v && v.slot) ?? slot ?? 0);
    this.prevStates.delete(termId);
    this.render(true);
  }

  compact(termId: string): void {
    const m = this.terminals.get(termId);
    if (!m) return;
    const v = this.byTerm.get(termId);
    if (v && (v.state === 'working' || v.state === 'waiting')) {
      void vscode.window.showInformationMessage(this.t('busy'));
      return;
    }
    m.terminal.show();
    m.terminal.sendText('/compact', true);
  }

  async runSetup(): Promise<void> {
    try {
      const st = setup.status();
      let force = false;
      if (st.statusLine === 'other') {
        const r = await vscode.window.showWarningMessage(
          this.t('setupOtherStatusLine'), { modal: true },
          this.t('replaceStatusLine'), this.t('keepStatusLine'),
        );
        if (!r) return;
        force = r === this.t('replaceStatusLine');
      }
      setup.install({ sourceDir: this.binDir(), forceStatusLine: force });
      this.setupState = setup.status();
      void vscode.window.showInformationMessage(this.t('setupDone'));
    } catch (e: any) {
      void vscode.window.showErrorMessage(this.t('setupFailed', e?.message || String(e)));
    }
    this.render(true);
  }

  removeSetup(): void {
    try {
      const r = setup.uninstall();
      this.setupState = setup.status();
      void vscode.window.showInformationMessage(this.t('setupRemoved', r.settingsPath));
    } catch (e: any) {
      void vscode.window.showErrorMessage(this.t('setupFailed', e?.message || String(e)));
    }
    this.render(true);
  }

  private async maybePromptSetup(): Promise<void> {
    if (this.setupState.hooksInstalled) return;
    if (this.ctx.globalState.get<boolean>('setupDismissed')) return;
    const r = await vscode.window.showInformationMessage(
      this.t('setupPrompt', this.setupState.settingsPath), this.t('setupNow'), this.t('later'),
    );
    if (r === this.t('setupNow')) await this.runSetup();
    else if (r === this.t('later')) await this.ctx.globalState.update('setupDismissed', true);
  }

  addAccount(): void {
    const exe = cfg().get<string>('cswapPath', 'cswap');
    const t = vscode.window.createTerminal({
      name: 'cswap login',
      shellPath: exe,
      shellArgs: ['login'],
      iconPath: new vscode.ThemeIcon('account'),
    });
    t.show();
    const sub = vscode.window.onDidCloseTerminal((closed) => {
      if (closed !== t) return;
      sub.dispose();
      void this.refreshAccounts();
    });
    this.subs.push(sub);
  }

  private onPanelMessage(m: PanelMessage): void {
    switch (m.type) {
      case 'new': void this.newTerminal(m.slot); break;
      case 'newBest': void this.newTerminalBest(); break;
      case 'focus': this.terminals.get(m.termId)?.terminal.show(); break;
      case 'move': void this.moveTerminal(m.termId, m.slot); break;
      case 'compact': this.compact(m.termId); break;
      case 'link': void this.linkTerminal(m.termId, m.slot); break;
      case 'setup': void this.runSetup(); break;
      case 'refresh': void this.refreshAccounts(); break;
      case 'addAccount': this.addAccount(); break;
    }
  }

  // ---- view --------------------------------------------------------------

  render(force = false): void {
    const now = Date.now();
    const counts = this.terminals.countPerAccount();
    const best = this.best();
    const managedIds = new Set(this.terminals.list().map((x) => x.termId));
    // Our statusline refreshes every 30 s, which tells live sessions from dead ones.
    const heartbeat = this.setupState.statusLine === 'ours';
    const activeTerminal = vscode.window.activeTerminal;
    const state = {
      lang: language(),
      strings: stringsFor(language()),
      setup: this.setupState,
      cswapMissing: this.cswapMissing,
      error: this.snapshot.error || null,
      fetchedAt: this.snapshot.fetchedAt,
      bestNumber: best ? best.number : null,
      accounts: this.live.map((a) => ({
        ...a,
        busiest: busiestPct(a, now),
        openTerminals: counts.get(a.number) || 0,
      })),
      terminals: this.terminals.list().map((m) => {
        const v = this.byTerm.get(m.termId);
        return {
          termId: m.termId,
          name: m.terminal.name,
          slot: v && v.slot != null && v.state !== 'ended' ? v.slot : m.slot,
          state: v ? v.state : null,
          contextPct: v ? v.contextPct : null,
          contextTokens: v ? v.contextTokens : null,
          model: v ? v.model : null,
          cwd: v && v.cwd ? path.basename(v.cwd) : null,
          ...this.convo(v && v.state !== 'ended' ? v : null),
          active: m.terminal === activeTerminal,
        };
      }),
      others: this.sessions
        .filter((s) => !(s.termId && managedIds.has(s.termId)))
        .filter((s) => isLive(s, now, heartbeat))
        .sort((a, b) => b.updatedAt - a.updatedAt)
        .map((s) => ({
          sessionId: s.sessionId,
          termId: s.termId,
          ...this.convo(s),
          slot: s.slot,
          state: s.state,
          contextPct: s.contextPct,
          model: s.model,
          cwd: s.cwd ? path.basename(s.cwd) : null,
        })),
    };
    const json = JSON.stringify(state);
    if (!force && json === this.lastRendered) return;
    this.lastRendered = json;
    this.panel.update(state);
    this.renderStatusBar();
  }

  private convo(v: SessionView | null): { title: string | null; firstPrompt: string | null; lastPrompt: string | null } {
    const c = v ? this.titles.conversation(v.sessionId, v.transcriptPath) : null;
    return { title: c ? c.title : null, firstPrompt: c ? c.firstPrompt : null, lastPrompt: c ? c.lastPrompt : null };
  }

  private renderStatusBar(): void {
    const accs = this.live;
    if (!accs.length) {
      this.statusItem.hide();
      return;
    }
    this.statusItem.text = '$(sparkle) ' + accs
      .filter((a) => !a.disabled)
      .map((a) => `#${a.number} ${round(a.fiveHour?.pct)}%`)
      .join('  ');
    const md = new vscode.MarkdownString();
    for (const a of accs) {
      md.appendMarkdown(
        `**#${a.number} ${a.label}**${a.plan ? ` · ${a.plan}` : ''}  \n` +
        `5h ${round(a.fiveHour?.pct)}%${a.fiveHour?.clock ? ` · ${this.t('resets', a.fiveHour.clock)}` : ''}  \n` +
        `7d ${round(a.sevenDay?.pct)}%${a.sevenDay?.clock ? ` · ${this.t('resets', a.sevenDay.clock)}` : ''}\n\n`,
      );
    }
    this.statusItem.tooltip = md;
    this.statusItem.show();
  }
}

export function activate(ctx: vscode.ExtensionContext): { controller: Controller } {
  const c = new Controller(ctx);
  ctx.subscriptions.push(c);

  const profile = (pick: () => Promise<Account | null | undefined>): vscode.TerminalProfileProvider => ({
    async provideTerminalProfile() {
      const acc = await pick();
      if (!acc) return undefined;
      return new vscode.TerminalProfile(
        c.terminals.options(acc.number, makeT(language())('terminalName', acc.number, acc.label)),
      );
    },
  });

  ctx.subscriptions.push(
    vscode.commands.registerCommand('claudeManager.newTerminal', (slot?: number) => c.newTerminal(slot)),
    vscode.commands.registerCommand('claudeManager.newTerminalBest', () => c.newTerminalBest()),
    vscode.commands.registerCommand('claudeManager.moveTerminal', (termId?: string, slot?: number) => c.moveTerminal(termId, slot)),
    vscode.commands.registerCommand('claudeManager.refresh', () => c.refreshAccounts()),
    vscode.commands.registerCommand('claudeManager.setup', () => c.runSetup()),
    vscode.commands.registerCommand('claudeManager.removeSetup', () => c.removeSetup()),
    vscode.commands.registerCommand('claudeManager.addAccount', () => c.addAccount()),
    vscode.window.registerTerminalProfileProvider('claudeManager.pick', profile(() => c.pickAccount())),
    vscode.window.registerTerminalProfileProvider('claudeManager.best', profile(() => c.bestFresh())),
  );

  c.start();
  return { controller: c }; // used by the integration test
}

export function deactivate(): void { /* disposables handle it */ }
