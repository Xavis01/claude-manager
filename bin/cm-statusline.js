#!/usr/bin/env node
'use strict';
// Claude Code statusLine command. Prints one line:
//   #2 work · ctx 42% · 5h 30% ↻17:09 · 7d 12% · Opus 5.5
// and saves the numbers for the Claude Manager panel.

const c = require('./common');

const RESET = '\x1b[0m';
const DIM = '\x1b[2m';
const COLORS = { ok: '\x1b[32m', warn: '\x1b[33m', bad: '\x1b[31m' };

function pctColor(p) {
  if (p == null) return DIM;
  if (p >= 90) return COLORS.bad;
  if (p >= 70) return COLORS.warn;
  return COLORS.ok;
}

function num(v) {
  return typeof v === 'number' && isFinite(v) ? v : null;
}

// resets_at may come as epoch seconds, epoch ms or an ISO string.
function toEpochMs(v) {
  if (v == null) return null;
  if (typeof v === 'number') return v < 1e12 ? v * 1000 : v;
  const t = Date.parse(v);
  return isNaN(t) ? null : t;
}

function clock(ms) {
  if (!ms) return '';
  const d = new Date(ms);
  return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
}

function contextPct(cw) {
  if (!cw) return null;
  const used = num(cw.used_percentage);
  if (used != null) return used;
  const total = num(cw.total_input_tokens);
  const size = num(cw.context_window_size);
  return total != null && size ? (total * 100) / size : null;
}

function windowInfo(w) {
  if (!w) return null;
  const pct = num(w.used_percentage);
  return pct == null ? null : { pct, resetsAt: toEpochMs(w.resets_at) };
}

function accountLabel(configDir, rec) {
  const cache = c.readJson(c.accountsFile());
  let slot = c.slotFromConfigDir(configDir);
  if (slot == null && cache) {
    slot = c.slotByReset(
      cache.accounts,
      rec && rec.fiveHour ? rec.fiveHour.resetsAt : null,
      rec && rec.sevenDay ? rec.sevenDay.resetsAt : null,
    );
    if (slot == null) slot = cache.activeNumber;
  }
  if (slot == null) return null;
  const acc = cache && cache.accounts && cache.accounts[String(slot)];
  return acc && acc.label ? `#${slot} ${acc.label}` : `#${slot}`;
}

function build(input, configDir) {
  const cw = input.context_window || null;
  const rl = input.rate_limits || {};
  return {
    sessionId: input.session_id,
    configDir: configDir || null,
    model: input.model ? (input.model.display_name || input.model.id) : null,
    contextPct: contextPct(cw),
    contextTokens: cw ? num(cw.total_input_tokens) : null,
    contextSize: cw ? num(cw.context_window_size) : null,
    fiveHour: windowInfo(rl.five_hour),
    sevenDay: windowInfo(rl.seven_day),
    costUsd: input.cost ? num(input.cost.total_cost_usd) : null,
    cwd: input.cwd || (input.workspace && input.workspace.current_dir) || null,
    transcriptPath: input.transcript_path || null,
    updatedAt: Date.now(),
  };
}

function render(rec, label) {
  const parts = [];
  if (label) parts.push(`\x1b[36m${label}${RESET}`);
  if (rec.contextPct != null) {
    parts.push(`ctx ${pctColor(rec.contextPct)}${Math.round(rec.contextPct)}%${RESET}`);
  }
  if (rec.fiveHour) {
    const r = rec.fiveHour.resetsAt ? ` ${DIM}↻${clock(rec.fiveHour.resetsAt)}${RESET}` : '';
    parts.push(`5h ${pctColor(rec.fiveHour.pct)}${Math.round(rec.fiveHour.pct)}%${RESET}${r}`);
  }
  if (rec.sevenDay) {
    parts.push(`7d ${pctColor(rec.sevenDay.pct)}${Math.round(rec.sevenDay.pct)}%${RESET}`);
  }
  if (rec.model) parts.push(`${DIM}${rec.model}${RESET}`);
  return parts.join(` ${DIM}·${RESET} `);
}

async function main() {
  const raw = await c.readStdin(2000);
  let input = {};
  try { input = raw ? JSON.parse(raw) : {}; } catch { input = {}; }
  const configDir = process.env.CLAUDE_CONFIG_DIR || null;
  const rec = build(input, configDir);
  if (rec.sessionId) {
    try { c.writeJsonAtomic(c.statusFile(rec.sessionId), rec); } catch (e) { c.logError('cm-statusline', e); }
  }
  process.stdout.write(render(rec, accountLabel(configDir, rec)) + '\n');
}

if (require.main === module) {
  main().catch((e) => {
    c.logError('cm-statusline', e);
    process.stdout.write('\n');
  });
}

module.exports = { build, render, contextPct, toEpochMs };
