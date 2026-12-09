// Launches an installed VS Code (or a fork such as Antigravity) with a
// throwaway profile and runs suite.ts inside it:
//   CODE_EXE="C:/.../Code.exe" node out/test/integration/run.js
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { runTests } from '@vscode/test-electron';

async function main() {
  const root = path.resolve(__dirname, '..', '..', '..');
  const exe = process.env.CODE_EXE;
  if (!exe) throw new Error('set CODE_EXE to the editor executable');
  const userData = fs.mkdtempSync(path.join(os.tmpdir(), 'cm-it-profile-'));
  try {
    await runTests({
      vscodeExecutablePath: exe,
      extensionDevelopmentPath: root,
      extensionTestsPath: path.join(__dirname, 'suite'),
      launchArgs: ['--disable-extensions', '--user-data-dir', userData, '--new-window', root],
    });
  } finally {
    fs.rmSync(userData, { recursive: true, force: true });
  }
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
