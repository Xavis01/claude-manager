// Runs inside a real VS Code extension host (see run.ts). It opens a Claude
// terminal through the extension, checks the session reports back to it,
// then exercises the "move" mechanics: /exit, wait for SessionEnd, resume the
// same session with cswap. No prompt is sent, so no model usage is spent.
import * as vscode from 'vscode';
import * as assert from 'assert';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function until<T>(what: string, fn: () => T | undefined | null | false, timeoutMs: number): Promise<T> {
  const start = Date.now();
  for (;;) {
    const v = fn();
    if (v) return v as T;
    if (Date.now() - start > timeoutMs) throw new Error(`timed out waiting for ${what}`);
    await sleep(500);
  }
}

function hookRecords(): any[] {
  const dir = path.join(os.homedir(), '.claude-manager', 'hooks');
  return fs.readdirSync(dir)
    .filter((n) => n.endsWith('.json'))
    .map((n) => { try { return JSON.parse(fs.readFileSync(path.join(dir, n), 'utf8')); } catch { return null; } })
    .filter(Boolean);
}

export async function run(): Promise<void> {
  const log: string[] = [];
  const say = (s: string) => { log.push(s); console.log(`[it] ${s}`); };
  const slot = Number(process.env.CM_IT_SLOT || 1);
  let terminal: vscode.Terminal | undefined;
  try {
    const ext = vscode.extensions.getExtension('xavis01.claude-manager');
    assert.ok(ext, 'extension not found');
    const api: any = await ext!.activate();
    const c = api.controller;
    say('activated');

    const cmds = await vscode.commands.getCommands(true);
    for (const id of ['claudeManager.newTerminal', 'claudeManager.newTerminalBest', 'claudeManager.moveTerminal',
      'claudeManager.refresh', 'claudeManager.setup', 'claudeManager.removeSetup', 'claudeManager.addAccount']) {
      assert.ok(cmds.includes(id), `command ${id} missing`);
    }
    say('commands registered');

    await c.refreshAccounts();
    const snap = c.snapshot;
    assert.ok(!snap.error, `cswap error: ${snap.error}`);
    assert.ok(snap.accounts.some((a: any) => a.number === slot), `account ${slot} not listed by cswap`);
    say(`cswap lists ${snap.accounts.length} account(s)`);

    await vscode.commands.executeCommand('workbench.view.extension.claudeManager');
    say('panel opened');

    terminal = c.terminals.create(slot, 'Claude IT', { cwd: process.env.CM_IT_CWD || os.homedir() });
    const termId: string = await until('terminal adoption', () => c.terminals.idOf(terminal), 5000);
    say(`terminal ${termId}`);

    const first: any = await until('SessionStart from the new terminal', () => {
      const v = c.byTerm.get(termId);
      return v && v.state === 'idle' ? v : null;
    }, 60_000);
    say(`session ${first.sessionId} started, slot ${first.slot}`);
    assert.equal(first.slot, slot);

    terminal!.show();
    // A local bash-mode command gives the session content without a model call.
    terminal!.sendText('!echo claude-manager-test', true);
    await until('transcript on disk', () => first.transcriptPath && fs.existsSync(first.transcriptPath), 20_000);
    say('transcript written');
    await sleep(1000);
    terminal!.sendText('/exit', true);
    assert.ok(await c.waitForEnded(first.sessionId, 20_000), '/exit did not end the session');
    say('session ended after /exit');

    await sleep(1500);
    const before = Date.now();
    terminal!.sendText(c.terminals.runCommand(slot, first.sessionId), true);
    const resumed: any = await until('resumed SessionStart', () =>
      hookRecords().find((r) => r.termId === termId && r.lastEvent === 'SessionStart' && r.updatedAt >= before), 90_000);
    say(`resumed: session ${resumed.sessionId}, source ${resumed.source}`);
    assert.equal(resumed.source, 'resume');

    terminal!.sendText('/exit', true);
    await c.waitForEnded(resumed.sessionId, 20_000);
    say('PASS');
  } catch (e: any) {
    say(`FAIL: ${e && e.stack ? e.stack : e}`);
    if (terminal) {
      // Dump what the terminal shows, through the clipboard.
      terminal.show();
      await sleep(500);
      await vscode.commands.executeCommand('workbench.action.terminal.selectAll');
      await vscode.commands.executeCommand('workbench.action.terminal.copySelection');
      say('--- terminal ---\n' + (await vscode.env.clipboard.readText()));
    }
    throw e;
  } finally {
    terminal?.dispose();
    fs.writeFileSync(path.join(os.tmpdir(), 'claude-manager-it.log'), log.join('\n') + '\n');
  }
}
