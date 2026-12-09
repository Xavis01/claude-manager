#!/usr/bin/env node
'use strict';
// Installs (or removes) the Claude Manager hook and statusline into Claude
// Code's user settings. Used by the extension's "Set up Claude Code" command
// and runnable by hand:
//
//   node bin/setup.js install | uninstall | status
//
// Rules:
// - the scripts are copied to ~/.claude-manager/bin so the settings keep
//   working when the extension updates or moves;
// - settings.json is backed up before every write;
// - an existing statusLine that is not ours is never overwritten;
// - only hook entries that point at cm-hook.js are ever removed.

const fs = require('fs');
const os = require('os');
const path = require('path');
const c = require('./common');

const HOOK_EVENTS = ['SessionStart', 'UserPromptSubmit', 'Stop', 'Notification', 'SessionEnd'];
const SCRIPTS = ['common.js', 'cm-hook.js', 'cm-statusline.js'];
const HOOK_MARK = 'cm-hook.js';
const STATUS_MARK = 'cm-statusline.js';

function settingsPath() {
  if (process.env.CLAUDE_MANAGER_SETTINGS) return process.env.CLAUDE_MANAGER_SETTINGS;
  const dir = process.env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), '.claude');
  return path.join(dir, 'settings.json');
}

function installedBinDir() { return path.join(c.baseDir(), 'bin'); }
function previousStatusLineFile() { return path.join(c.baseDir(), 'previous-statusline.json'); }

function fwd(p) { return p.replace(/\\/g, '/'); }

function hookCommand() { return `node "${fwd(path.join(installedBinDir(), 'cm-hook.js'))}"`; }
function statusCommand() { return `node "${fwd(path.join(installedBinDir(), 'cm-statusline.js'))}"`; }

function readSettings(file) {
  if (!fs.existsSync(file)) return {};
  const text = fs.readFileSync(file, 'utf8').replace(/^﻿/, '');
  if (!text.trim()) return {};
  return JSON.parse(text); // throws on invalid JSON: we never write over a file we can't read
}

function writeSettings(file, data) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  if (fs.existsSync(file)) {
    const stamp = new Date().toISOString().replace(/[:.]/g, '-');
    fs.copyFileSync(file, `${file}.cm-backup-${stamp}`);
  }
  fs.writeFileSync(file, JSON.stringify(data, null, 2) + '\n');
}

function isOurHookGroup(group) {
  return Array.isArray(group && group.hooks) &&
    group.hooks.some((h) => typeof h.command === 'string' && h.command.includes(HOOK_MARK));
}

function isOurStatusLine(sl) {
  return sl && typeof sl.command === 'string' && sl.command.includes(STATUS_MARK);
}

function copyScripts(sourceDir) {
  const dest = installedBinDir();
  fs.mkdirSync(dest, { recursive: true });
  for (const name of SCRIPTS) {
    fs.copyFileSync(path.join(sourceDir, name), path.join(dest, name));
  }
}

function status() {
  const file = settingsPath();
  let s;
  try { s = readSettings(file); } catch (e) {
    return { settingsPath: file, readable: false, error: String(e.message || e) };
  }
  const hooks = s.hooks || {};
  const missing = HOOK_EVENTS.filter((ev) => !(hooks[ev] || []).some(isOurHookGroup));
  const sl = s.statusLine;
  return {
    settingsPath: file,
    readable: true,
    hooksInstalled: missing.length === 0,
    missingHooks: missing,
    statusLine: !sl ? 'none' : isOurStatusLine(sl) ? 'ours' : 'other',
    scriptsInstalled: SCRIPTS.every((n) => fs.existsSync(path.join(installedBinDir(), n))),
  };
}

function install(opts = {}) {
  const sourceDir = opts.sourceDir || __dirname;
  copyScripts(sourceDir);
  const file = settingsPath();
  const s = readSettings(file);

  s.hooks = s.hooks || {};
  for (const ev of HOOK_EVENTS) {
    const groups = (s.hooks[ev] || []).filter((g) => !isOurHookGroup(g));
    groups.push({ hooks: [{ type: 'command', command: hookCommand(), timeout: 10 }] });
    s.hooks[ev] = groups;
  }

  let statusLine = 'ours';
  if (s.statusLine && !isOurStatusLine(s.statusLine) && opts.forceStatusLine) {
    // Keep the user's own status line so uninstall can give it back.
    c.writeJsonAtomic(previousStatusLineFile(), s.statusLine);
  }
  if (!s.statusLine || isOurStatusLine(s.statusLine) || opts.forceStatusLine) {
    s.statusLine = { type: 'command', command: statusCommand(), padding: 0, refreshInterval: 30 };
  } else {
    statusLine = 'other';
  }

  writeSettings(file, s);
  return { settingsPath: file, statusLine };
}

function uninstall() {
  const file = settingsPath();
  const s = readSettings(file);
  if (s.hooks) {
    for (const ev of Object.keys(s.hooks)) {
      if (!Array.isArray(s.hooks[ev])) continue;
      const kept = s.hooks[ev].filter((g) => !isOurHookGroup(g));
      if (kept.length) s.hooks[ev] = kept; else delete s.hooks[ev];
    }
    if (!Object.keys(s.hooks).length) delete s.hooks;
  }
  if (isOurStatusLine(s.statusLine)) {
    const prev = c.readJson(previousStatusLineFile());
    if (prev) s.statusLine = prev; else delete s.statusLine;
    try { fs.unlinkSync(previousStatusLineFile()); } catch { /* none saved */ }
  }
  writeSettings(file, s);
  return { settingsPath: file };
}

if (require.main === module) {
  const cmd = process.argv[2] || 'status';
  try {
    const fn = { install, uninstall, status }[cmd];
    if (!fn) throw new Error(`unknown command "${cmd}" (use install, uninstall or status)`);
    const res = fn({ forceStatusLine: process.argv.includes('--force-statusline') });
    process.stdout.write(JSON.stringify(res, null, 2) + '\n');
  } catch (e) {
    process.stderr.write(`claude-manager setup: ${e.message || e}\n`);
    process.exit(1);
  }
}

// Updates the installed copies of the scripts without touching settings.json.
function refreshScripts(sourceDir) {
  copyScripts(sourceDir || __dirname);
}

module.exports = { install, uninstall, status, refreshScripts, settingsPath, HOOK_EVENTS };
