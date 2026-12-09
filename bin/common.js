'use strict';
// Shared helpers for the scripts Claude Code runs (hook + statusline).
// Plain Node, no dependencies: these run on every hook event, so they must
// start fast, never print to stdout by accident, and never throw.

const fs = require('fs');
const os = require('os');
const path = require('path');

function baseDir() {
  return process.env.CLAUDE_MANAGER_HOME || path.join(os.homedir(), '.claude-manager');
}

function hooksDir() { return path.join(baseDir(), 'hooks'); }
function statusDir() { return path.join(baseDir(), 'status'); }
function accountsFile() { return path.join(baseDir(), 'accounts.json'); }

function safeName(id) {
  return String(id).replace(/[^A-Za-z0-9_.-]/g, '_');
}

function hookFile(sessionId) { return path.join(hooksDir(), safeName(sessionId) + '.json'); }
function statusFile(sessionId) { return path.join(statusDir(), safeName(sessionId) + '.json'); }

function readJson(file) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return null;
  }
}

// Write to a temp file and rename, so a reader never sees half a file.
function writeJsonAtomic(file, data) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(data));
  try {
    fs.renameSync(tmp, file);
  } catch (e) {
    // Windows can refuse a rename over a file another process has open.
    // One retry after a short pause, then give up quietly.
    try {
      const until = Date.now() + 30;
      while (Date.now() < until) { /* spin */ }
      fs.renameSync(tmp, file);
    } catch {
      try { fs.unlinkSync(tmp); } catch { /* ignore */ }
    }
  }
}

function readStdin(timeoutMs) {
  return new Promise((resolve) => {
    let data = '';
    let done = false;
    const finish = () => { if (!done) { done = true; resolve(data); } };
    const timer = setTimeout(finish, timeoutMs);
    process.stdin.setEncoding('utf8');
    process.stdin.on('data', (chunk) => { data += chunk; });
    process.stdin.on('end', () => { clearTimeout(timer); finish(); });
    process.stdin.on('error', () => { clearTimeout(timer); finish(); });
  });
}

function logError(where, err) {
  try {
    fs.mkdirSync(baseDir(), { recursive: true });
    const line = `${new Date().toISOString()} ${where}: ${err && err.stack ? err.stack : err}\n`;
    fs.appendFileSync(path.join(baseDir(), 'errors.log'), line);
  } catch { /* nothing left to do */ }
}

// cswap session profiles live in .../sessions/<slot>-<email>/ : the slot
// number is the account. No CLAUDE_CONFIG_DIR means the default login.
function slotFromConfigDir(configDir) {
  if (!configDir) return null;
  const m = /^(\d+)-/.exec(path.basename(configDir.replace(/[\\/]+$/, '')));
  return m ? Number(m[1]) : null;
}

// A session with no cswap profile runs on whatever the default login was when
// it started. Each account's windows reset at their own time, so the reset
// times Claude Code reports identify the account. `accounts` is the cache the
// extension writes: { "<slot>": { fiveHourResetsAt, sevenDayResetsAt } }.
const RESET_TOLERANCE_MS = 3 * 60 * 1000;

function slotByReset(accounts, fiveResetMs, sevenResetMs) {
  const entries = Object.entries(accounts || {}).map(([n, a]) => ({ n: Number(n), a: a || {} }));
  const near = (x, y) => x != null && y != null && Math.abs(x - y) <= RESET_TOLERANCE_MS;
  let found = fiveResetMs != null ? entries.filter((e) => near(e.a.fiveHourResetsAt, fiveResetMs)) : [];
  if (found.length > 1 && sevenResetMs != null) found = found.filter((e) => near(e.a.sevenDayResetsAt, sevenResetMs));
  if (!found.length && sevenResetMs != null) found = entries.filter((e) => near(e.a.sevenDayResetsAt, sevenResetMs));
  return found.length === 1 ? found[0].n : null;
}

module.exports = {
  slotByReset,
  baseDir, hooksDir, statusDir, accountsFile, hookFile, statusFile,
  readJson, writeJsonAtomic, readStdin, logError, slotFromConfigDir, safeName,
};
