#!/usr/bin/env node
'use strict';
// Claude Code hook: records what a session is doing so the Claude Manager
// panel can show it. Registered for SessionStart, UserPromptSubmit, Stop,
// Notification and SessionEnd.
//
// It must print NOTHING: stdout of SessionStart and UserPromptSubmit hooks is
// added to Claude's context. Errors go to ~/.claude-manager/errors.log.

const c = require('./common');

const WAITING_TYPES = new Set(['permission_prompt', 'elicitation_dialog', 'elicitation_url_dialog']);

function nextState(prevState, event, input) {
  switch (event) {
    case 'SessionStart': return 'idle';
    case 'UserPromptSubmit': return 'working';
    case 'Stop': return 'idle';
    case 'SessionEnd': return 'ended';
    case 'Notification':
      if (WAITING_TYPES.has(input.notification_type)) return 'waiting';
      if (input.notification_type === 'idle_prompt') return 'idle';
      return prevState || 'idle';
    default: return prevState || 'idle';
  }
}

async function main() {
  const raw = await c.readStdin(3000);
  if (!raw) return;
  const input = JSON.parse(raw);
  // Subagent events would flip the parent session's state back and forth.
  if (input.agent_id) return;
  const sessionId = input.session_id;
  if (!sessionId) return;
  const event = input.hook_event_name || process.argv[2] || '';

  const file = c.hookFile(sessionId);
  const prev = c.readJson(file) || {};
  const state = nextState(prev.state, event, input);
  const now = Date.now();

  const rec = {
    ...prev,
    sessionId,
    termId: process.env.CM_TERM_ID || prev.termId || null,
    configDir: process.env.CLAUDE_CONFIG_DIR || null,
    cwd: input.cwd || prev.cwd || null,
    transcriptPath: input.transcript_path || prev.transcriptPath || null,
    state,
    stateAt: state !== prev.state ? now : (prev.stateAt || now),
    lastEvent: event,
    updatedAt: now,
  };
  if (!prev.startedAt) rec.startedAt = now;
  if (event === 'SessionStart') rec.source = input.source || null;
  if (event === 'SessionEnd') rec.endReason = input.reason || null;
  if (event === 'Notification') rec.notificationType = input.notification_type || null;

  c.writeJsonAtomic(file, rec);
}

if (require.main === module) {
  main().catch((e) => c.logError('cm-hook', e));
}

module.exports = { nextState };
