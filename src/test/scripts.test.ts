// End-to-end tests of the scripts Claude Code runs: real node processes,
// a temporary CLAUDE_MANAGER_HOME and a temporary settings.json.
import { test } from 'node:test';
import * as assert from 'node:assert/strict';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { spawnSync } from 'child_process';

const BIN = path.join(__dirname, '..', '..', 'bin');

function tmp(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'cm-scripts-'));
}

function run(script: string, input: object, env: Record<string, string>, args: string[] = []) {
  return spawnSync(process.execPath, [path.join(BIN, script), ...args], {
    input: JSON.stringify(input),
    env: { ...process.env, ...env },
    encoding: 'utf8',
  });
}

test('hook records state transitions, terminal id and account, and prints nothing', () => {
  const home = tmp();
  const env = { CLAUDE_MANAGER_HOME: home, CM_TERM_ID: 'term-1', CLAUDE_CONFIG_DIR: '/x/sessions/2-a@b.c' };
  const file = path.join(home, 'hooks', 'sess-1.json');

  let r = run('cm-hook.js', { session_id: 'sess-1', hook_event_name: 'SessionStart', cwd: '/proj', source: 'startup' }, env);
  assert.equal(r.status, 0);
  assert.equal(r.stdout, '');
  let rec = JSON.parse(fs.readFileSync(file, 'utf8'));
  assert.equal(rec.state, 'idle');
  assert.equal(rec.termId, 'term-1');
  assert.equal(rec.configDir, '/x/sessions/2-a@b.c');

  r = run('cm-hook.js', { session_id: 'sess-1', hook_event_name: 'UserPromptSubmit', prompt: 'hi' }, env);
  assert.equal(r.stdout, '');
  assert.equal(JSON.parse(fs.readFileSync(file, 'utf8')).state, 'working');

  run('cm-hook.js', { session_id: 'sess-1', hook_event_name: 'Notification', notification_type: 'permission_prompt' }, env);
  assert.equal(JSON.parse(fs.readFileSync(file, 'utf8')).state, 'waiting');

  // Subagent events are ignored.
  run('cm-hook.js', { session_id: 'sess-1', hook_event_name: 'Stop', agent_id: 'sub' }, env);
  assert.equal(JSON.parse(fs.readFileSync(file, 'utf8')).state, 'waiting');

  run('cm-hook.js', { session_id: 'sess-1', hook_event_name: 'Stop' }, env);
  assert.equal(JSON.parse(fs.readFileSync(file, 'utf8')).state, 'idle');

  run('cm-hook.js', { session_id: 'sess-1', hook_event_name: 'SessionEnd', reason: 'prompt_input_exit' }, env);
  rec = JSON.parse(fs.readFileSync(file, 'utf8'));
  assert.equal(rec.state, 'ended');
  assert.equal(rec.endReason, 'prompt_input_exit');
  assert.equal(rec.cwd, '/proj');
  fs.rmSync(home, { recursive: true, force: true });
});

test('hook survives garbage input without output', () => {
  const home = tmp();
  const r = spawnSync(process.execPath, [path.join(BIN, 'cm-hook.js')], {
    input: 'not json', env: { ...process.env, CLAUDE_MANAGER_HOME: home }, encoding: 'utf8',
  });
  assert.equal(r.status, 0);
  assert.equal(r.stdout, '');
  assert.ok(fs.existsSync(path.join(home, 'errors.log')));
  fs.rmSync(home, { recursive: true, force: true });
});

test('statusline prints a line and saves context and limits', () => {
  const home = tmp();
  fs.writeFileSync(path.join(home, 'accounts.json'), JSON.stringify({ activeNumber: 1, accounts: { 2: { label: 'work' } } }));
  const r = run('cm-statusline.js', {
    session_id: 'sess-2',
    model: { id: 'claude-opus-5-5', display_name: 'Opus 5.5' },
    context_window: { total_input_tokens: 50000, context_window_size: 200000, used_percentage: 31.2 },
    rate_limits: { five_hour: { used_percentage: 72, resets_at: 1765300000 }, seven_day: { used_percentage: 12 } },
    cost: { total_cost_usd: 1.5 },
    cwd: '/proj',
  }, { CLAUDE_MANAGER_HOME: home, CLAUDE_CONFIG_DIR: '/x/sessions/2-a@b.c' });
  assert.equal(r.status, 0);
  const plain = r.stdout.replace(/\x1b\[[0-9;]*m/g, '');
  assert.match(plain, /#2 work/);
  assert.match(plain, /ctx 31%/);
  assert.match(plain, /5h 72%/);
  assert.match(plain, /7d 12%/);
  assert.match(plain, /Opus 5\.5/);
  const rec = JSON.parse(fs.readFileSync(path.join(home, 'status', 'sess-2.json'), 'utf8'));
  assert.equal(rec.contextPct, 31.2);
  assert.equal(rec.fiveHour.resetsAt, 1765300000 * 1000);
  fs.rmSync(home, { recursive: true, force: true });
});

test('statusline names the account by its reset time when there is no cswap profile', () => {
  const home = tmp();
  fs.writeFileSync(path.join(home, 'accounts.json'), JSON.stringify({
    activeNumber: 1,
    accounts: {
      1: { label: 'me', fiveHourResetsAt: 1765300000000, sevenDayResetsAt: null },
      3: { label: 'other', fiveHourResetsAt: 1765280000000, sevenDayResetsAt: null },
    },
  }));
  const r = run('cm-statusline.js', {
    session_id: 's-reset', rate_limits: { five_hour: { used_percentage: 100, resets_at: 1765280000 } },
  }, { CLAUDE_MANAGER_HOME: home, CLAUDE_CONFIG_DIR: '' });
  assert.match(r.stdout.replace(/\x1b\[[0-9;]*m/g, ''), /#3 other/);
  fs.rmSync(home, { recursive: true, force: true });
});

test('statusline computes context when used_percentage is missing, and survives empty input', () => {
  const home = tmp();
  let r = run('cm-statusline.js', {
    session_id: 's3', context_window: { total_input_tokens: 50000, context_window_size: 200000, used_percentage: null },
  }, { CLAUDE_MANAGER_HOME: home, CLAUDE_CONFIG_DIR: '' });
  assert.match(r.stdout.replace(/\x1b\[[0-9;]*m/g, ''), /ctx 25%/);
  r = spawnSync(process.execPath, [path.join(BIN, 'cm-statusline.js')], {
    input: '', env: { ...process.env, CLAUDE_MANAGER_HOME: home }, encoding: 'utf8',
  });
  assert.equal(r.status, 0);
  fs.rmSync(home, { recursive: true, force: true });
});

test('setup installs next to existing settings, keeps a foreign status line, and uninstalls cleanly', () => {
  const home = tmp();
  const settings = path.join(home, 'settings.json');
  const original = {
    env: { FOO: 'bar' },
    hooks: { Stop: [{ hooks: [{ type: 'command', command: 'echo mine' }] }] },
    statusLine: { type: 'command', command: 'my-status' },
  };
  fs.writeFileSync(settings, JSON.stringify(original, null, 2));
  const env = { CLAUDE_MANAGER_HOME: home, CLAUDE_MANAGER_SETTINGS: settings };

  let r = run('setup.js', {}, env, ['install']);
  assert.equal(r.status, 0, r.stderr);
  let s = JSON.parse(fs.readFileSync(settings, 'utf8'));
  assert.equal(s.env.FOO, 'bar');
  assert.equal(s.statusLine.command, 'my-status');
  assert.equal(s.hooks.Stop.length, 2);
  assert.equal(s.hooks.Stop[0].hooks[0].command, 'echo mine');
  for (const ev of ['SessionStart', 'UserPromptSubmit', 'Stop', 'Notification', 'SessionEnd']) {
    assert.ok(s.hooks[ev].some((g: any) => g.hooks[0].command.includes('cm-hook.js')), ev);
  }
  assert.ok(fs.existsSync(path.join(home, 'bin', 'cm-hook.js')));
  assert.ok(fs.readdirSync(home).some((n) => n.startsWith('settings.json.cm-backup-')));

  // Installing twice does not duplicate.
  run('setup.js', {}, env, ['install']);
  s = JSON.parse(fs.readFileSync(settings, 'utf8'));
  assert.equal(s.hooks.Stop.length, 2);

  // Forcing replaces the status line.
  run('setup.js', {}, env, ['install', '--force-statusline']);
  s = JSON.parse(fs.readFileSync(settings, 'utf8'));
  assert.match(s.statusLine.command, /cm-statusline\.js/);

  r = run('setup.js', {}, env, ['status']);
  const st = JSON.parse(r.stdout);
  assert.equal(st.hooksInstalled, true);
  assert.equal(st.statusLine, 'ours');

  run('setup.js', {}, env, ['uninstall']);
  s = JSON.parse(fs.readFileSync(settings, 'utf8'));
  assert.deepEqual(s.hooks, { Stop: [{ hooks: [{ type: 'command', command: 'echo mine' }] }] });
  assert.deepEqual(s.statusLine, { type: 'command', command: 'my-status' }); // given back
  assert.equal(s.env.FOO, 'bar');
  fs.rmSync(home, { recursive: true, force: true });
});

test('setup refuses to touch a settings file it cannot parse', () => {
  const home = tmp();
  const settings = path.join(home, 'settings.json');
  fs.writeFileSync(settings, '{ "broken": ');
  const r = run('setup.js', {}, { CLAUDE_MANAGER_HOME: home, CLAUDE_MANAGER_SETTINGS: settings }, ['install']);
  assert.notEqual(r.status, 0);
  assert.equal(fs.readFileSync(settings, 'utf8'), '{ "broken": ');
  fs.rmSync(home, { recursive: true, force: true });
});
