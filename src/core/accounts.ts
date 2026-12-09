// Accounts as claude-swap reports them (`cswap list --json`, schemaVersion 1).
// Pure functions only: no vscode import, so they can be unit tested.

export interface UsageWindow {
  pct: number | null;
  resetsAt: string | null;
  clock: string | null;
  countdown: string | null;
}

export interface Account {
  number: number;
  email: string;
  alias: string | null;
  label: string;
  active: boolean;
  disabled: boolean;
  usageStatus: string;
  plan: string | null;
  fiveHour: UsageWindow | null;
  sevenDay: UsageWindow | null;
  /** True when the numbers are the last known ones, too old for cswap to act on. */
  stale: boolean;
  usableAt: string | null;
  usageAgeSeconds: number | null;
  /** True when the numbers come from a running session, newer than cswap's reading. */
  live?: boolean;
}

export interface AccountsSnapshot {
  activeNumber: number | null;
  accounts: Account[];
  fetchedAt: number;
  error?: string;
}

function toWindow(w: any): UsageWindow | null {
  if (!w || typeof w !== 'object') return null;
  return {
    pct: typeof w.pct === 'number' ? w.pct : null,
    resetsAt: typeof w.resetsAt === 'string' ? w.resetsAt : null,
    clock: typeof w.clock === 'string' ? w.clock : null,
    countdown: typeof w.countdown === 'string' ? w.countdown : null,
  };
}

/** Short name shown in the UI: the cswap alias, else the part of the email before '@'. */
export function labelFor(email: string, alias: string | null): string {
  if (alias) return alias;
  const at = email.indexOf('@');
  return at > 0 ? email.slice(0, at) : email;
}

export function parseCswapList(text: string, now = Date.now()): AccountsSnapshot {
  const data = JSON.parse(text);
  if (data && data.error) {
    const msg = typeof data.error === 'string' ? data.error : (data.error.message || JSON.stringify(data.error));
    return { activeNumber: null, accounts: [], fetchedAt: now, error: msg };
  }
  const rows: any[] = Array.isArray(data && data.accounts) ? data.accounts : [];
  const accounts: Account[] = rows.map((r) => {
    const fresh = r.usage && typeof r.usage === 'object';
    const usage = fresh ? r.usage : (r.lastGoodUsage || null);
    const email = String(r.email || '');
    const alias = typeof r.alias === 'string' && r.alias ? r.alias : null;
    return {
      number: Number(r.number),
      email,
      alias,
      label: labelFor(email, alias),
      active: !!r.active,
      disabled: !!r.disabled,
      usageStatus: String(r.usageStatus || 'unknown'),
      plan: r.plan && r.plan.label ? String(r.plan.label) : null,
      fiveHour: usage ? toWindow(usage.fiveHour) : null,
      sevenDay: usage ? toWindow(usage.sevenDay) : null,
      stale: !fresh && !!usage,
      usableAt: typeof r.usableAt === 'string' ? r.usableAt : null,
      usageAgeSeconds: typeof r.usageAgeSeconds === 'number'
        ? r.usageAgeSeconds
        : (typeof r.lastGoodAgeSeconds === 'number' ? r.lastGoodAgeSeconds : null),
    };
  }).filter((a) => Number.isFinite(a.number));
  const activeNumber = typeof data.activeAccountNumber === 'number' ? data.activeAccountNumber : null;
  return { activeNumber, accounts, fetchedAt: now };
}

/** The fuller of the two windows, ignoring windows whose reset has already passed. */
export function busiestPct(a: Account, now = Date.now()): number | null {
  const vals: number[] = [];
  for (const w of [a.fiveHour, a.sevenDay]) {
    if (!w || w.pct == null) continue;
    if (w.resetsAt && Date.parse(w.resetsAt) <= now) continue; // window already reset
    vals.push(w.pct);
  }
  return vals.length ? Math.max(...vals) : null;
}

/**
 * The account a new terminal should go to: most room left under its fuller
 * window, minus `penalty` points for every Claude terminal already open on it,
 * so new terminals spread out. Accounts at a limit or disabled are skipped.
 * Unknown usage counts as half full.
 */
export function pickBest(
  accounts: Account[],
  openPerAccount: Map<number, number>,
  penalty: number,
  now = Date.now(),
): Account | null {
  let best: Account | null = null;
  let bestScore = -Infinity;
  for (const a of accounts) {
    if (a.disabled) continue;
    if (a.usageStatus !== 'ok' && a.usageStatus !== 'unavailable' && a.usageStatus !== 'unknown') continue;
    const used = busiestPct(a, now);
    if (used != null && used >= 100) continue;
    const headroom = 100 - (used ?? 50);
    const score = headroom - penalty * (openPerAccount.get(a.number) || 0);
    if (score > bestScore) {
      best = a;
      bestScore = score;
    }
  }
  return best;
}

export interface Alert {
  key: string;
  account: Account;
  window: '5h' | '7d';
  pct: number;
}

/** Windows that reached `threshold` and were not reported yet (one alert per window per reset). */
export function newAlerts(accounts: Account[], threshold: number, seen: Set<string>, now = Date.now()): Alert[] {
  const out: Alert[] = [];
  for (const a of accounts) {
    const pairs: Array<['5h' | '7d', UsageWindow | null]> = [['5h', a.fiveHour], ['7d', a.sevenDay]];
    for (const [name, w] of pairs) {
      if (!w || w.pct == null || w.pct < threshold) continue;
      if (w.resetsAt && Date.parse(w.resetsAt) <= now) continue;
      const key = `${a.number}:${name}:${w.resetsAt || ''}`;
      if (seen.has(key)) continue;
      out.push({ key, account: a, window: name, pct: w.pct });
    }
  }
  return out;
}

// ---- live usage from running sessions ------------------------------------

export interface LiveReading {
  slot: number | null;
  fiveHour: { pct: number; resetsAt: number | null } | null;
  sevenDay: { pct: number; resetsAt: number | null } | null;
  limitsAt: number;
}

function ms(iso: string | null): number | null {
  if (!iso) return null;
  const t = Date.parse(iso);
  return isNaN(t) ? null : t;
}

export function accountKeys(accounts: Account[]) {
  return accounts.map((a) => ({
    number: a.number,
    fiveHourResetsAt: ms(a.fiveHour ? a.fiveHour.resetsAt : null),
    sevenDayResetsAt: ms(a.sevenDay ? a.sevenDay.resetsAt : null),
  }));
}

function pad(n: number) { return String(n).padStart(2, '0'); }

function clockFor(resetMs: number, weekly: boolean): string {
  const d = new Date(resetMs);
  const hm = `${pad(d.getHours())}:${pad(d.getMinutes())}`;
  if (!weekly) return hm;
  const mon = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'][d.getMonth()];
  return `${mon} ${d.getDate()} ${hm}`;
}

/**
 * The truest reading of one window across sessions. Each session reports the
 * usage it saw on its own last API call, and the statusline rewrites that
 * every 30 s, so an idle session repeats an old, lower number with a fresh
 * timestamp. Within one window usage only grows: the latest window wins, and
 * within it the highest percentage.
 */
export function bestReading(
  rs: Array<{ pct: number; resetsAt: number | null } | null | undefined>,
  now: number,
): { pct: number; resetsAt: number | null } | null {
  const TOL = 3 * 60 * 1000;
  let best: { pct: number; resetsAt: number | null } | null = null;
  for (const r of rs) {
    if (!r || (r.resetsAt != null && r.resetsAt <= now)) continue;
    if (!best) { best = r; continue; }
    if (r.resetsAt != null && (best.resetsAt == null || r.resetsAt > best.resetsAt + TOL)) { best = r; continue; }
    if (best.resetsAt != null && r.resetsAt != null && r.resetsAt < best.resetsAt - TOL) continue;
    if (r.pct > best.pct) best = r;
  }
  return best;
}

function liveWindow(
  w: UsageWindow | null,
  r: { pct: number; resetsAt: number | null } | null,
  weekly: boolean,
  now: number,
): UsageWindow | null {
  if (!r) return w;
  // A session that has not replied since its window reset still reports the
  // old window: ignore it once that reset has passed, or once cswap already
  // sees a later window.
  if (r.resetsAt != null) {
    if (r.resetsAt <= now) return w;
    const cswapReset = w ? ms(w.resetsAt) : null;
    if (cswapReset != null && r.resetsAt < cswapReset - 3 * 60 * 1000) return w;
  }
  const sameReset = w && r.resetsAt != null && ms(w.resetsAt) != null && Math.abs(ms(w.resetsAt)! - r.resetsAt) < 3 * 60 * 1000;
  // Within one window usage only grows: the higher of the two readings is the newer one.
  if (w && sameReset) return { ...w, pct: Math.max(w.pct ?? 0, r.pct) };
  if (w && r.resetsAt == null) return { ...w, pct: r.pct };
  return {
    pct: r.pct,
    resetsAt: r.resetsAt != null ? new Date(r.resetsAt).toISOString() : (w ? w.resetsAt : null),
    clock: r.resetsAt != null ? clockFor(r.resetsAt, weekly) : (w ? w.clock : null),
    countdown: null,
  };
}

/**
 * Claude Code tells the statusline each account's usage after every reply.
 * Where a running session read its account more recently than cswap did,
 * show that reading: the bars then move as you work instead of every few minutes.
 */
export function applyLiveUsage(snapshot: AccountsSnapshot, readings: LiveReading[], now = Date.now()): Account[] {
  return snapshot.accounts.map((a) => {
    const cswapAt = snapshot.fetchedAt - (a.usageAgeSeconds ?? 0) * 1000;
    const mine = readings.filter((r) => r.slot === a.number && (r.fiveHour || r.sevenDay) && r.limitsAt > cswapAt);
    if (!mine.length) return a;
    const fiveHour = liveWindow(a.fiveHour, bestReading(mine.map((r) => r.fiveHour), now), false, now);
    const sevenDay = liveWindow(a.sevenDay, bestReading(mine.map((r) => r.sevenDay), now), true, now);
    if (fiveHour === a.fiveHour && sevenDay === a.sevenDay) return a; // nothing usable
    return { ...a, fiveHour, sevenDay, stale: false, live: true };
  });
}
