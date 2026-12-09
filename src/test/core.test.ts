import { test } from 'node:test';
import * as assert from 'node:assert/strict';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { busiestPct, labelFor, newAlerts, parseCswapList, pickBest } from '../core/accounts';
import { deriveState, latestByTerm, mergeSession, readSessions, slotFromConfigDir, cleanup } from '../core/sessions';
import { makeT } from '../core/i18n';

const FUTURE = new Date(Date.now() + 3600_000).toISOString();
const PAST = new Date(Date.now() - 3600_000).toISOString();

function row(n: number, p5: number | null, p7: number | null, extra: any = {}) {
  return {
    number: n,
    email: `user${n}@example.com`,
    active: n === 1,
    usageStatus: 'ok',
    usage: {
      fiveHour: { pct: p5, resetsAt: FUTURE, clock: '17:09', countdown: '1h' },
      sevenDay: { pct: p7, resetsAt: FUTURE, clock: 'Dec 15', countdown: '5d' },
    },
    plan: { label: 'Pro' },
    ...extra,
  };
}

function snapshot(rows: any[]) {
  return parseCswapList(JSON.stringify({ schemaVersion: 1, activeAccountNumber: 1, accounts: rows }));
}

test('parseCswapList reads accounts, aliases and plan', () => {
  const s = snapshot([row(1, 5, 1), row(2, 50, 20, { alias: 'work', disabled: true })]);
  assert.equal(s.activeNumber, 1);
  assert.equal(s.accounts.length, 2);
  assert.equal(s.accounts[0].label, 'user1');
  assert.equal(s.accounts[1].label, 'work');
  assert.equal(s.accounts[1].disabled, true);
  assert.equal(s.accounts[0].plan, 'Pro');
  assert.equal(s.accounts[0].fiveHour?.pct, 5);
});

test('parseCswapList falls back to lastGoodUsage and marks it stale', () => {
  const r = row(3, null, null);
  delete (r as any).usage;
  (r as any).usageStatus = 'unavailable';
  (r as any).lastGoodUsage = { fiveHour: { pct: 40, resetsAt: FUTURE } };
  const s = snapshot([r]);
  assert.equal(s.accounts[0].stale, true);
  assert.equal(s.accounts[0].fiveHour?.pct, 40);
});

test('parseCswapList reports an error payload', () => {
  const s = parseCswapList(JSON.stringify({ schemaVersion: 1, error: { message: 'boom' } }));
  assert.equal(s.error, 'boom');
  assert.equal(s.accounts.length, 0);
});

test('labelFor', () => {
  assert.equal(labelFor('a.b@x.com', null), 'a.b');
  assert.equal(labelFor('a.b@x.com', 'dev'), 'dev');
});

test('busiestPct ignores windows that already reset', () => {
  const s = snapshot([row(1, 95, 10)]);
  const a = s.accounts[0];
  assert.equal(busiestPct(a), 95);
  a.fiveHour!.resetsAt = PAST;
  assert.equal(busiestPct(a), 10);
});

test('pickBest prefers headroom, skips full and disabled accounts', () => {
  const s = snapshot([row(1, 80, 10), row(2, 20, 30), row(3, 100, 5), row(4, 0, 0, { disabled: true })]);
  assert.equal(pickBest(s.accounts, new Map(), 15)?.number, 2);
});

test('pickBest spreads terminals with the load penalty', () => {
  const s = snapshot([row(1, 10, 10), row(2, 20, 20)]);
  assert.equal(pickBest(s.accounts, new Map(), 15)?.number, 1);
  assert.equal(pickBest(s.accounts, new Map([[1, 1]]), 15)?.number, 2);
});

test('pickBest returns null when every account is at a limit', () => {
  const s = snapshot([row(1, 100, 10), row(2, 30, 100)]);
  assert.equal(pickBest(s.accounts, new Map(), 15), null);
});

test('newAlerts fires once per window and reset', () => {
  const s = snapshot([row(1, 90, 10), row(2, 10, 86)]);
  const seen = new Set<string>();
  const first = newAlerts(s.accounts, 85, seen);
  assert.deepEqual(first.map((a) => `${a.account.number}:${a.window}`), ['1:5h', '2:7d']);
  first.forEach((a) => seen.add(a.key));
  assert.equal(newAlerts(s.accounts, 85, seen).length, 0);
});

test('slotFromConfigDir', () => {
  assert.equal(slotFromConfigDir('C:\\Users\\x\\.claude-swap-backup\\sessions\\2-user@example.com'), 2);
  assert.equal(slotFromConfigDir('/home/x/.local/share/claude-swap/sessions/13-a@b.c/'), 13);
  assert.equal(slotFromConfigDir(null), null);
  assert.equal(slotFromConfigDir('/home/x/.claude'), null);
});

test('deriveState: waiting turns into working once the statusline moves on', () => {
  const h: any = { sessionId: 's', state: 'waiting', stateAt: 1000, updatedAt: 1000 };
  assert.equal(deriveState(h, { updatedAt: 1200 } as any), 'waiting');
  assert.equal(deriveState(h, { updatedAt: 5000 } as any), 'working');
  assert.equal(deriveState(null, null), 'idle');
});

test('mergeSession uses the active account when there is no profile dir', () => {
  const v = mergeSession(
    { sessionId: 's', termId: 't', configDir: null, cwd: '/p', state: 'idle', stateAt: 1, lastEvent: 'Stop', updatedAt: 2 },
    { sessionId: 's', configDir: null, model: 'Opus', contextPct: 42, contextTokens: 84000, contextSize: 200000, costUsd: 0, cwd: '/p', updatedAt: 3 },
    7,
  );
  assert.equal(v?.slot, 7);
  assert.equal(v?.contextPct, 42);
  assert.equal(v?.updatedAt, 3);
});

test('latestByTerm keeps the newest session of each terminal', () => {
  const base: any = { slot: 1, state: 'idle', stateAt: 0, model: null, contextPct: null, contextTokens: null, cwd: null };
  const m = latestByTerm([
    { ...base, sessionId: 'a', termId: 't1', updatedAt: 1 },
    { ...base, sessionId: 'b', termId: 't1', updatedAt: 5 },
    { ...base, sessionId: 'c', termId: null, updatedAt: 9 },
  ]);
  assert.equal(m.get('t1')?.sessionId, 'b');
  assert.equal(m.size, 1);
});

test('readSessions and cleanup work on a real directory', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cm-test-'));
  fs.mkdirSync(path.join(dir, 'hooks'));
  fs.mkdirSync(path.join(dir, 'status'));
  const now = Date.now();
  fs.writeFileSync(path.join(dir, 'hooks', 'a.json'), JSON.stringify({ sessionId: 'a', termId: 't', state: 'working', stateAt: now, updatedAt: now }));
  fs.writeFileSync(path.join(dir, 'status', 'a.json'), JSON.stringify({ sessionId: 'a', contextPct: 10, updatedAt: now }));
  fs.writeFileSync(path.join(dir, 'hooks', 'old.json'), JSON.stringify({ sessionId: 'old', state: 'ended', stateAt: 0, updatedAt: now - 3 * 86400_000 }));
  fs.writeFileSync(path.join(dir, 'hooks', 'broken.json'), '{not json');
  const list = readSessions(1, dir);
  assert.equal(list.find((s) => s.sessionId === 'a')?.contextPct, 10);
  assert.equal(cleanup(dir, now), 1);
  assert.ok(!fs.existsSync(path.join(dir, 'hooks', 'old.json')));
  fs.rmSync(dir, { recursive: true, force: true });
});

test('i18n fills placeholders and picks Portuguese', () => {
  assert.equal(makeT('pt-br')('headroom', 30), '30% livre');
  assert.equal(makeT('en')('headroom', 30), '30% left');
});
