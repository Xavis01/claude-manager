import * as vscode from 'vscode';
import * as crypto from 'crypto';

// Each Claude terminal carries CM_TERM_ID in its environment. Claude Code
// passes the environment on to its hooks, which is how a session gets tied
// back to the terminal it runs in.

export interface ManagedTerminal {
  termId: string;
  terminal: vscode.Terminal;
  /** Account the terminal was opened (or last moved) on. */
  slot: number;
}

const COLORS = [
  'terminal.ansiCyan', 'terminal.ansiMagenta', 'terminal.ansiYellow',
  'terminal.ansiGreen', 'terminal.ansiBlue', 'terminal.ansiRed',
];

const isWindows = process.platform === 'win32';

function psQuote(s: string): string {
  return `'${s.replace(/'/g, "''")}'`;
}

function shQuote(s: string): string {
  return `'${s.replace(/'/g, `'\\''`)}'`;
}

/** Survives a window reload: termId and account per terminal shell PID. */
const MEMO_KEY = 'claudeManager.terminalsByPid';
type PidMemo = Record<string, { termId: string; slot: number }>;

export class TerminalManager implements vscode.Disposable {
  private byId = new Map<string, ManagedTerminal>();
  private subs: vscode.Disposable[] = [];
  private changed = new vscode.EventEmitter<void>();
  readonly onDidChange = this.changed.event;
  private closed = new vscode.EventEmitter<string>();
  /** A managed terminal went away; carries its termId. */
  readonly onDidClose = this.closed.event;

  constructor(private cswapPath: () => string, private memo?: vscode.Memento) {
    for (const t of vscode.window.terminals) this.adopt(t);
    this.subs.push(
      vscode.window.onDidOpenTerminal((t) => this.adopt(t)),
      vscode.window.onDidCloseTerminal((t) => this.forget(t)),
    );
  }

  dispose(): void {
    this.subs.forEach((d) => d.dispose());
    this.changed.dispose();
    this.closed.dispose();
  }

  private envOf(t: vscode.Terminal): { [k: string]: string | null | undefined } | undefined {
    const o = t.creationOptions as vscode.TerminalOptions;
    return o && typeof o === 'object' && 'env' in o ? o.env : undefined;
  }

  private adopt(t: vscode.Terminal): void {
    const env = this.envOf(t);
    const id = env && env.CM_TERM_ID;
    if (id) {
      if (this.byId.has(id)) return;
      this.byId.set(id, { termId: id, terminal: t, slot: Number(env!.CM_SLOT) || 0 });
      this.remember(t, id);
      this.changed.fire();
      return;
    }
    // After a window reload the editor reconnects the terminal but hands back
    // no creation options, so CM_TERM_ID is lost. Its shell keeps the same
    // PID, which we noted when the terminal was ours.
    void t.processId.then((pid) => {
      const hit = pid != null ? this.pidMemo()[String(pid)] : undefined;
      if (!hit || this.byId.has(hit.termId) || !vscode.window.terminals.includes(t)) return;
      this.byId.set(hit.termId, { termId: hit.termId, terminal: t, slot: hit.slot });
      this.changed.fire();
    }, () => undefined);
  }

  private pidMemo(): PidMemo {
    return (this.memo && this.memo.get<PidMemo>(MEMO_KEY)) || {};
  }

  /** Rewrites the entry of one terminal (null drops it); other entries stay. */
  private updateMemo(termId: string, entry: { termId: string; slot: number } | null): void {
    if (!this.memo) return;
    const memo = { ...this.pidMemo() };
    for (const [pid, v] of Object.entries(memo)) {
      if (v.termId === termId) {
        if (entry) memo[pid] = entry;
        else delete memo[pid];
      }
    }
    void this.memo.update(MEMO_KEY, memo);
  }

  private remember(t: vscode.Terminal, termId: string): void {
    if (!this.memo) return;
    void t.processId.then((pid) => {
      if (pid == null) return;
      const m = this.byId.get(termId);
      const memo = { ...this.pidMemo(), [String(pid)]: { termId, slot: m ? m.slot : 0 } };
      return this.memo!.update(MEMO_KEY, memo);
    }, () => undefined);
  }

  private forget(t: vscode.Terminal): void {
    for (const [id, m] of this.byId) {
      if (m.terminal === t) {
        this.byId.delete(id);
        this.closed.fire(id);
        this.updateMemo(id, null);
        this.changed.fire();
      }
    }
  }

  /** Ties a terminal the extension lost track of back to its termId. */
  adoptAs(t: vscode.Terminal, termId: string, slot: number): void {
    const old = this.byId.get(termId);
    if (old && old.terminal !== t) this.byId.delete(termId);
    this.byId.set(termId, { termId, terminal: t, slot });
    this.remember(t, termId);
    this.changed.fire();
  }

  list(): ManagedTerminal[] {
    return [...this.byId.values()];
  }

  get(termId: string): ManagedTerminal | undefined {
    return this.byId.get(termId);
  }

  idOf(t: vscode.Terminal | undefined): string | undefined {
    if (!t) return undefined;
    for (const [id, m] of this.byId) if (m.terminal === t) return id;
    return undefined;
  }

  setSlot(termId: string, slot: number): void {
    const m = this.byId.get(termId);
    if (m) {
      m.slot = slot;
      this.updateMemo(termId, { termId, slot });
      this.changed.fire();
    }
  }

  countPerAccount(): Map<number, number> {
    const out = new Map<number, number>();
    for (const m of this.byId.values()) out.set(m.slot, (out.get(m.slot) || 0) + 1);
    return out;
  }

  /** The command line that starts Claude on an account, for the current shell. */
  runCommand(slot: number, resumeSessionId?: string): string {
    const extra = resumeSessionId ? ` -- --resume ${resumeSessionId}` : '';
    const exe = this.cswapPath();
    return isWindows ? `& ${psQuote(exe)} run ${slot}${extra}` : `${shQuote(exe)} run ${slot}${extra}`;
  }

  options(slot: number, name: string, opts: { resume?: string; cwd?: string } = {}): vscode.TerminalOptions {
    const termId = crypto.randomUUID();
    const cmd = this.runCommand(slot, opts.resume);
    // The shell stays open after Claude exits, so the terminal can be reused
    // (that is also how "move to another account" restarts Claude in place).
    const shell = isWindows
      ? { shellPath: 'powershell.exe', shellArgs: ['-NoLogo', '-NoExit', '-Command', cmd] }
      : (() => {
          const sh = process.env.SHELL || '/bin/bash';
          return { shellPath: sh, shellArgs: ['-l', '-c', `${cmd}; exec ${shQuote(sh)} -l`] };
        })();
    return {
      name,
      ...shell,
      cwd: opts.cwd || vscode.workspace.workspaceFolders?.[0]?.uri,
      env: { CM_TERM_ID: termId, CM_SLOT: String(slot) },
      iconPath: new vscode.ThemeIcon('sparkle'),
      color: new vscode.ThemeColor(COLORS[(slot - 1 + COLORS.length) % COLORS.length]),
    };
  }

  create(slot: number, name: string, opts: { resume?: string; cwd?: string } = {}): vscode.Terminal {
    const t = vscode.window.createTerminal(this.options(slot, name, opts));
    this.adopt(t);
    t.show();
    return t;
  }
}
