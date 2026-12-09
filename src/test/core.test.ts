import { test } from 'node:test';
import * as assert from 'node:assert/strict';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { applyLiveUsage, bestReading, busiestPct, labelFor, newAlerts, parseCswapList, pickBest } from '../core/accounts';
import { deriveState, isLive, latestByTerm, markTerminalEnded, mergeSession, readSessions, slotByReset, slotFromConfigDir, cleanup } from '../core/sessions';
import { TitleCache, pickTitle, scanChunk, titlesIn } from '../core/titles';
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
    { activeNumber: 7, keys: [] },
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
  const list = readSessions({ activeNumber: 1, keys: [] }, dir);
  assert.equal(list.find((s) => s.sessionId === 'a')?.contextPct, 10);
  assert.equal(cleanup(dir, now), 1);
  assert.ok(!fs.existsSync(path.join(dir, 'hooks', 'old.json')));
  fs.rmSync(dir, { recursive: true, force: true });
});

test('i18n fills placeholders and picks Portuguese', () => {
  assert.equal(makeT('pt-br')('headroom', 30), '30% livre');
  assert.equal(makeT('en')('headroom', 30), '30% left');
});

const H = 3600_000;
const KEYS = [
  { number: 1, fiveHourResetsAt: 10 * H, sevenDayResetsAt: 100 * H },
  { number: 3, fiveHourResetsAt: 6 * H, sevenDayResetsAt: 90 * H },
];

test('slotByReset identifies the account from reset times', () => {
  assert.equal(slotByReset(KEYS, { pct: 99, resetsAt: 6 * H + 60_000 }, null), 3);
  assert.equal(slotByReset(KEYS, { pct: 5, resetsAt: 10 * H }, { pct: 1, resetsAt: 100 * H }), 1);
  assert.equal(slotByReset(KEYS, { pct: 5, resetsAt: 50 * H }, null), null);
  // Same 5h reset on two accounts: the weekly one decides.
  const twins = [{ ...KEYS[0] }, { ...KEYS[1], fiveHourResetsAt: 10 * H }];
  assert.equal(slotByReset(twins, { pct: 1, resetsAt: 10 * H }, { pct: 1, resetsAt: 90 * H }), 3);
  assert.equal(slotByReset(twins, { pct: 1, resetsAt: 10 * H }, null), null);
});

test('mergeSession puts a profile-less session on the account its resets match, not the default', () => {
  const v = mergeSession(
    { sessionId: 's', termId: null, configDir: null, cwd: null, state: 'idle', stateAt: 1, lastEvent: 'Stop', updatedAt: 2 },
    { sessionId: 's', configDir: null, model: null, contextPct: null, contextTokens: null, contextSize: null, costUsd: null, cwd: null,
      fiveHour: { pct: 100, resetsAt: 6 * H }, sevenDay: { pct: 55, resetsAt: 90 * H }, updatedAt: 3 },
    { activeNumber: 1, keys: KEYS },
  );
  assert.equal(v?.slot, 3);
});

test('applyLiveUsage lays newer session readings over cswap numbers', () => {
  const now = Date.now();
  const snap = parseCswapList(JSON.stringify({ schemaVersion: 1, activeAccountNumber: 1, accounts: [
    row(1, 10, 5, { usageAgeSeconds: 120 }),
    row(2, 40, 20, { usageAgeSeconds: 0 }),
  ] }), now);
  const resetMs = Date.parse(snap.accounts[0].fiveHour!.resetsAt!);
  const out = applyLiveUsage(snap, [
    { slot: 1, fiveHour: { pct: 27, resetsAt: resetMs }, sevenDay: { pct: 6, resetsAt: null }, limitsAt: now - 10_000 },
    { slot: 1, fiveHour: { pct: 15, resetsAt: resetMs }, sevenDay: null, limitsAt: now - 60_000 },
    { slot: 2, fiveHour: { pct: 90, resetsAt: null }, sevenDay: null, limitsAt: now - 1000 }, // older than cswap's read
  ]);
  assert.equal(out[0].fiveHour?.pct, 27);
  assert.equal(out[0].fiveHour?.clock, '17:09'); // same window: cswap's clock kept
  assert.equal(out[0].sevenDay?.pct, 6);
  assert.equal(out[0].live, true);
  assert.equal(out[1].fiveHour?.pct, 40);
  assert.ok(!out[1].live);
});

test('applyLiveUsage follows a window that reset since cswap read it', () => {
  const now = Date.now();
  const snap = parseCswapList(JSON.stringify({ schemaVersion: 1, activeAccountNumber: 1, accounts: [row(1, 100, 5, { usageAgeSeconds: 600 })] }), now);
  const newReset = new Date(now + 4 * H);
  const out = applyLiveUsage(snap, [{ slot: 1, fiveHour: { pct: 3, resetsAt: newReset.getTime() }, sevenDay: null, limitsAt: now }]);
  assert.equal(out[0].fiveHour?.pct, 3);
  assert.equal(out[0].fiveHour?.resetsAt, newReset.toISOString());
  assert.equal(out[0].fiveHour?.clock, `${String(newReset.getHours()).padStart(2, '0')}:${String(newReset.getMinutes()).padStart(2, '0')}`);
});

test('applyLiveUsage ignores a session still reporting a window that already reset', () => {
  const now = Date.now();
  const snap = parseCswapList(JSON.stringify({ schemaVersion: 1, activeAccountNumber: 1, accounts: [row(3, 2, 55, { usageAgeSeconds: 30 })] }), now);
  const out = applyLiveUsage(snap, [
    { slot: 3, fiveHour: { pct: 99, resetsAt: now - 5 * 60_000 }, sevenDay: null, limitsAt: now },
  ], now);
  assert.equal(out[0].fiveHour?.pct, 2);
  assert.ok(!out[0].live);
});

test('isLive goes by the statusline heartbeat when ours is installed', () => {
  const now = 10 * H;
  const v: any = { state: 'idle', limitsAt: now - 20_000, updatedAt: now - 20_000, endReason: null };
  assert.equal(isLive(v, now, true), true);
  assert.equal(isLive({ ...v, limitsAt: now - 5 * 60_000 }, now, true), false); // killed terminal
  assert.equal(isLive({ ...v, limitsAt: 0 }, now, true), false); // never reported a status
  assert.equal(isLive({ ...v, state: 'ended', endReason: 'prompt_input_exit' }, now, true), false);
  // Our "terminal closed" guess loses to a fresh heartbeat (window reload keeps processes).
  assert.equal(isLive({ ...v, state: 'ended', endReason: 'terminal_closed' }, now, true), true);
  // No heartbeat to go by: the old 12 h limit.
  assert.equal(isLive({ ...v, limitsAt: 0, updatedAt: now - 3 * H }, now, false), true);
  assert.equal(isLive({ ...v, limitsAt: 0, updatedAt: now - 13 * H }, now, false), false);
});

test('markTerminalEnded ends only the open sessions of that terminal', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cm-test-'));
  fs.mkdirSync(path.join(dir, 'hooks'));
  const w = (id: string, rec: any) => fs.writeFileSync(path.join(dir, 'hooks', id + '.json'), JSON.stringify({ sessionId: id, ...rec }));
  w('a', { termId: 't1', state: 'idle', stateAt: 1, updatedAt: 1 });
  w('b', { termId: 't1', state: 'ended', stateAt: 1, updatedAt: 1, endReason: 'clear' });
  w('c', { termId: 't2', state: 'working', stateAt: 1, updatedAt: 1 });
  assert.equal(markTerminalEnded('t1', dir, 99), 1);
  const read = (id: string) => JSON.parse(fs.readFileSync(path.join(dir, 'hooks', id + '.json'), 'utf8'));
  assert.equal(read('a').state, 'ended');
  assert.equal(read('a').endReason, 'terminal_closed');
  assert.equal(read('b').endReason, 'clear');
  assert.equal(read('c').state, 'working');
  fs.rmSync(dir, { recursive: true, force: true });
});

test('titles: custom beats AI, newest wins, tail and appends are read', () => {
  assert.deepEqual(titlesIn([
    '{"type":"ai-title","aiTitle":"Old AI"}',
    '{"type":"custom-title","customTitle":"Mine"}',
    '{"type":"ai-title","aiTitle":"New AI"}',
    '{"type":"user","message":"x"}',
    '{"type":"ai-ti', // cut line
  ].join('\n')), { custom: 'Mine', ai: 'New AI' });
  assert.equal(pickTitle({ custom: null, ai: 'A' }), 'A');
  assert.equal(pickTitle({ custom: null, ai: null }), null);

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cm-test-'));
  fs.mkdirSync(path.join(dir, 'proj'));
  const f = path.join(dir, 'proj', 'sid.jsonl');
  fs.writeFileSync(f, '{"type":"ai-title","aiTitle":"First"}\n' + 'x'.repeat(300 * 1024) + '\n');
  const cache = new TitleCache(() => [dir]);
  assert.equal(cache.title('sid', null), 'First'); // found by id, beyond the tail
  fs.appendFileSync(f, '{"type":"custom-title","customTitle":"Renamed"}\n');
  assert.equal(cache.title('sid', f), 'Renamed');
  assert.equal(cache.title('nope', null), null);
  fs.rmSync(dir, { recursive: true, force: true });
});

test('conversation: first and last typed messages, short chat falls back to the first one', () => {
  const lines = [
    '{"type":"user","message":{"role":"user","content":"oi"}}',
    '{"type":"user","isMeta":true,"message":{"role":"user","content":"Caveat: meta"}}',
    '{"type":"user","message":{"role":"user","content":[{"type":"tool_result","content":"x"}]}}',
    '{"type":"user","message":{"role":"user","content":"<command-name>/clear</command-name>"}}',
    '{"type":"assistant","message":{"role":"assistant","content":"Oi!"}}',
    '{"type":"user","message":{"role":"user","content":[{"type":"text","text":"continua as poções"},{"type":"image"}]}}',
  ];
  const c = scanChunk(lines.join('\n'));
  assert.equal(c.firstPrompt, 'oi');
  assert.equal(c.lastPrompt, 'continua as poções');
  assert.equal(pickTitle(c, c.firstPrompt), 'oi');

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cm-test-'));
  fs.mkdirSync(path.join(dir, 'p'));
  const f = path.join(dir, 'p', 'big.jsonl');
  // Bigger than head + tail: first message at the start, last at the end.
  fs.writeFileSync(f, lines[0] + '\n' + ('{"type":"assistant"}\n'.repeat(60000)));
  const cache = new TitleCache(() => [dir]);
  fs.appendFileSync(f, '{"type":"ai-title","aiTitle":"Poções"}\n' + lines[5] + '\n');
  const conv = cache.conversation('big', null);
  assert.deepEqual(conv, { title: 'Poções', firstPrompt: 'oi', lastPrompt: 'continua as poções' });
  fs.appendFileSync(f, '{"type":"user","message":{"role":"user","content":"agora o arco"}}\n');
  assert.equal(cache.conversation('big', f)?.lastPrompt, 'agora o arco');
  fs.rmSync(dir, { recursive: true, force: true });
});

test('applyLiveUsage takes the highest reading of a window, not the latest timestamp', () => {
  const now = Date.now();
  const snap = parseCswapList(JSON.stringify({ schemaVersion: 1, activeAccountNumber: 1, accounts: [row(1, 40, 5, { usageAgeSeconds: 600 })] }), now);
  const reset = Date.parse(snap.accounts[0].fiveHour!.resetsAt!);
  const idle = { slot: 1, fiveHour: { pct: 53, resetsAt: reset }, sevenDay: { pct: 7, resetsAt: null }, limitsAt: now - 1000 };
  const busy = { slot: 1, fiveHour: { pct: 88, resetsAt: reset }, sevenDay: { pct: 12, resetsAt: null }, limitsAt: now - 20_000 };
  for (const order of [[idle, busy], [busy, idle]]) {
    const out = applyLiveUsage(snap, order);
    assert.equal(out[0].fiveHour?.pct, 88);
  }
  assert.equal(bestReading([{ pct: 90, resetsAt: now + 1000 }, { pct: 5, resetsAt: now + 3 * 3600_000 }], now)?.pct, 5); // new window wins
  assert.equal(bestReading([{ pct: 90, resetsAt: now - 1000 }], now), null); // expired
});
