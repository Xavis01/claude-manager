// What each Claude Code session is doing, from the files the hook and the
// statusline scripts write under ~/.claude-manager. No vscode import.

import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

export type SessionState = 'idle' | 'working' | 'waiting' | 'ended';

export interface HookRecord {
  sessionId: string;
  termId: string | null;
  configDir: string | null;
  cwd: string | null;
  transcriptPath?: string | null;
  state: SessionState;
  stateAt: number;
  lastEvent: string;
  updatedAt: number;
  startedAt?: number;
  endReason?: string | null;
}

export interface StatusRecord {
  sessionId: string;
  configDir: string | null;
  model: string | null;
  contextPct: number | null;
  contextTokens: number | null;
  contextSize: number | null;
  costUsd: number | null;
  cwd: string | null;
  transcriptPath?: string | null;
  fiveHour?: LimitReading | null;
  sevenDay?: LimitReading | null;
  updatedAt: number;
}

/** An account-wide usage window as Claude Code reports it to the statusline. */
export interface LimitReading {
  pct: number;
  /** Epoch ms. */
  resetsAt: number | null;
}

/** What is needed to tell which account a session runs on. */
export interface AccountKey {
  number: number;
  fiveHourResetsAt: number | null;
  sevenDayResetsAt: number | null;
}

export interface MatchContext {
  activeNumber: number | null;
  keys: AccountKey[];
}

export interface SessionView {
  sessionId: string;
  termId: string | null;
  /** cswap slot of the account, null when unknown. */
  slot: number | null;
  state: SessionState;
  stateAt: number;
  model: string | null;
  contextPct: number | null;
  contextTokens: number | null;
  cwd: string | null;
  /** Where Claude Code keeps the conversation; it only exists once there is a message. */
  transcriptPath: string | null;
  /** Why the session ended, when it did (Claude's reason, or "terminal_closed"). */
  endReason?: string | null;
  /** Account usage this session last saw, and when (statusline time). */
  fiveHour: LimitReading | null;
  sevenDay: LimitReading | null;
  limitsAt: number;
  updatedAt: number;
}

export function baseDir(): string {
  return process.env.CLAUDE_MANAGER_HOME || path.join(os.homedir(), '.claude-manager');
}

export function slotFromConfigDir(configDir: string | null | undefined): number | null {
  if (!configDir) return null;
  const m = /^(\d+)-/.exec(path.basename(configDir.replace(/[\\/]+$/, '')));
  return m ? Number(m[1]) : null;
}

const RESET_TOLERANCE_MS = 3 * 60 * 1000;

/**
 * Which account a session without a cswap profile runs on. Such a session uses
 * whatever the default login was when it started, which may not be today's
 * default. Every account's windows reset at their own time, so the reset
 * times Claude Code reports to the statusline identify the account.
 * Returns null when nothing or more than one account matches.
 */
export function slotByReset(keys: AccountKey[], five: LimitReading | null | undefined, seven: LimitReading | null | undefined): number | null {
  const near = (a: number | null, b: number | null | undefined) =>
    a != null && b != null && Math.abs(a - b) <= RESET_TOLERANCE_MS;
  let found = five && five.resetsAt != null ? keys.filter((k) => near(k.fiveHourResetsAt, five.resetsAt)) : [];
  if (found.length > 1 && seven && seven.resetsAt != null) {
    found = found.filter((k) => near(k.sevenDayResetsAt, seven.resetsAt));
  }
  if (!found.length && seven && seven.resetsAt != null) {
    found = keys.filter((k) => near(k.sevenDayResetsAt, seven.resetsAt));
  }
  return found.length === 1 ? found[0].number : null;
}

/**
 * The hook marks a session "waiting" on a permission prompt but gets no event
 * when you answer it. The statusline runs again on the next assistant
 * message, so a statusline update after the prompt means work resumed.
 */
export function deriveState(h: HookRecord | null, s: StatusRecord | null): SessionState {
  if (!h) return 'idle';
  if (h.state === 'waiting' && s && s.updatedAt > h.stateAt + 1500) return 'working';
  return h.state;
}

export function mergeSession(
  h: HookRecord | null,
  s: StatusRecord | null,
  ctx: MatchContext,
): SessionView | null {
  const sessionId = (h && h.sessionId) || (s && s.sessionId);
  if (!sessionId) return null;
  const configDir = (h && h.configDir) ?? (s && s.configDir) ?? null;
  const slot = configDir
    ? slotFromConfigDir(configDir)
    : (slotByReset(ctx.keys, s && s.fiveHour, s && s.sevenDay) ?? ctx.activeNumber);
  return {
    sessionId,
    termId: h ? h.termId : null,
    slot,
    state: deriveState(h, s),
    stateAt: h ? h.stateAt : (s ? s.updatedAt : 0),
    model: s ? s.model : null,
    contextPct: s ? s.contextPct : null,
    contextTokens: s ? s.contextTokens : null,
    cwd: (s && s.cwd) || (h && h.cwd) || null,
    transcriptPath: (h && h.transcriptPath) || (s && s.transcriptPath) || null,
    endReason: (h && h.endReason) || null,
    fiveHour: (s && s.fiveHour) || null,
    sevenDay: (s && s.sevenDay) || null,
    limitsAt: s ? s.updatedAt : 0,
    updatedAt: Math.max(h ? h.updatedAt : 0, s ? s.updatedAt : 0),
  };
}

/** For each terminal, its most recently active session. */
export function latestByTerm(sessions: SessionView[]): Map<string, SessionView> {
  const out = new Map<string, SessionView>();
  for (const s of sessions) {
    if (!s.termId) continue;
    const cur = out.get(s.termId);
    if (!cur || s.updatedAt > cur.updatedAt) out.set(s.termId, s);
  }
  return out;
}

function readDir(dir: string): Map<string, any> {
  const out = new Map<string, any>();
  let names: string[];
  try { names = fs.readdirSync(dir); } catch { return out; }
  for (const n of names) {
    if (!n.endsWith('.json')) continue;
    try {
      const rec = JSON.parse(fs.readFileSync(path.join(dir, n), 'utf8'));
      if (rec && rec.sessionId) out.set(rec.sessionId, rec);
    } catch { /* being written, or broken: skip this round */ }
  }
  return out;
}

export function readSessions(ctx: MatchContext, dir = baseDir()): SessionView[] {
  const hooks = readDir(path.join(dir, 'hooks'));
  const status = readDir(path.join(dir, 'status'));
  const ids = new Set<string>([...hooks.keys(), ...status.keys()]);
  const out: SessionView[] = [];
  for (const id of ids) {
    const v = mergeSession(hooks.get(id) || null, status.get(id) || null, ctx);
    if (v) out.push(v);
  }
  return out;
}

/**
 * Our statusline is installed with refreshInterval 30, so Claude Code rewrites
 * a live session's status file every 30 s even while it sits idle. A status
 * older than this means the process is gone (terminal killed, window closed:
 * neither runs the SessionEnd hook).
 */
export const HEARTBEAT_MAX_AGE_MS = 90_000;
/** Without a heartbeat to go by, how long a session that never ended still counts. */
export const NO_HEARTBEAT_MAX_AGE_MS = 12 * 3600 * 1000;

/**
 * Whether a session still runs. `heartbeat` says our statusline is installed;
 * when it is not (no statusline, or someone else's), only the hook records
 * are left and the old time limit applies.
 */
export function isLive(v: SessionView, now: number, heartbeat: boolean): boolean {
  const beating = heartbeat && v.limitsAt > 0 && now - v.limitsAt < HEARTBEAT_MAX_AGE_MS;
  // "terminal closed" is our guess, not Claude's word: a heartbeat overrules it.
  if (v.state === 'ended') return v.endReason === 'terminal_closed' && beating;
  if (heartbeat) return beating;
  return now - v.updatedAt < NO_HEARTBEAT_MAX_AGE_MS;
}

/**
 * Marks the sessions of a closed terminal as ended. Closing a terminal kills
 * Claude without running its SessionEnd hook, so the record would otherwise
 * stay "idle" or "working" for good. Returns how many records it changed.
 */
export function markTerminalEnded(termId: string, dir = baseDir(), now = Date.now()): number {
  const hooksDir = path.join(dir, 'hooks');
  let changed = 0;
  for (const [id, rec] of readDir(hooksDir)) {
    if (rec.termId !== termId || rec.state === 'ended') continue;
    const file = path.join(hooksDir, id.replace(/[^A-Za-z0-9_.-]/g, '_') + '.json');
    const next = { ...rec, state: 'ended', stateAt: now, lastEvent: 'TerminalClosed', endReason: 'terminal_closed', updatedAt: now };
    try {
      const tmp = `${file}.${process.pid}.${now}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify(next));
      fs.renameSync(tmp, file);
      changed++;
    } catch { /* a hook is writing it right now: the next close or cleanup gets it */ }
  }
  return changed;
}

/** Deletes records of sessions that ended over a day ago or went quiet for a week. */
export function cleanup(dir = baseDir(), now = Date.now()): number {
  const DAY = 24 * 3600 * 1000;
  let removed = 0;
  const hooks = readDir(path.join(dir, 'hooks'));
  for (const sub of ['hooks', 'status']) {
    const d = path.join(dir, sub);
    let names: string[];
    try { names = fs.readdirSync(d); } catch { continue; }
    for (const n of names) {
      const file = path.join(d, n);
      try {
        const st = fs.statSync(file);
        const id = n.replace(/\.json$/, '');
        const h = hooks.get(id);
        const ended = h && h.state === 'ended' && now - h.updatedAt > DAY;
        if (n.endsWith('.tmp') ? now - st.mtimeMs > 60_000 : (ended || now - st.mtimeMs > 7 * DAY)) {
          fs.unlinkSync(file);
          removed++;
        }
      } catch { /* ignore */ }
    }
  }
  return removed;
}

/** Account labels for the statusline script (it can't run cswap itself: too slow). */
export function writeAccountsCache(
  activeNumber: number | null,
  accounts: Array<{ number: number; label: string }>,
  keys: AccountKey[] = [],
  dir = baseDir(),
): void {
  const byNumber = new Map(keys.map((k) => [k.number, k]));
  const data = {
    activeNumber,
    accounts: Object.fromEntries(accounts.map((a) => {
      const k = byNumber.get(a.number);
      return [String(a.number), {
        label: a.label,
        fiveHourResetsAt: k ? k.fiveHourResetsAt : null,
        sevenDayResetsAt: k ? k.sevenDayResetsAt : null,
      }];
    })),
    updatedAt: Date.now(),
  };
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, 'accounts.json');
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(data));
  fs.renameSync(tmp, file);
}
