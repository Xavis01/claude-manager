// What a conversation is about, read from Claude Code's transcripts. No vscode import.
//
// The transcript (.jsonl) gets title lines as the conversation goes:
// {"type":"custom-title","customTitle":...} when you name it (/rename, or a
// branch), {"type":"ai-title","aiTitle":...} when Claude Code names it, which
// it skips for very short chats ("oi"). The newest line of each kind wins, and
// a custom title beats an AI one. Your messages are "user" lines; tool results,
// meta lines and slash-command echoes are "user" lines too and are skipped.
// ("last-prompt" lines exist but are cut at 200 characters.)
//
// Transcripts grow to many MB, so the start is read once for the first
// message, the end for the rest, and after that only what was appended.

import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

const HEAD_BYTES = 512 * 1024;
const TAIL_BYTES = 256 * 1024;
/** Longest message text kept: the panel shows it whole when expanded. */
export const MAX_PROMPT_CHARS = 4000;

export interface Titles {
  custom: string | null;
  ai: string | null;
}

export interface ChunkInfo extends Titles {
  firstPrompt: string | null;
  lastPrompt: string | null;
}

export interface Conversation {
  /** The name to show: your title, else Claude Code's, else your first message. */
  title: string | null;
  firstPrompt: string | null;
  lastPrompt: string | null;
}

const SKIP_PREFIXES = ['<command-', '<local-command-', '<bash-', '<task-notification', '<system-reminder', 'Caveat:'];

/** The text you typed, from a transcript record; null when it is not a typed message. */
export function promptText(rec: any): string | null {
  if (!rec || rec.type !== 'user' || rec.isMeta || rec.isSidechain || rec.isCompactSummary) return null;
  const c = rec.message && rec.message.content;
  let text: string;
  if (typeof c === 'string') text = c;
  else if (Array.isArray(c)) text = c.filter((x) => x && x.type === 'text' && typeof x.text === 'string').map((x) => x.text).join('\n');
  else return null;
  text = text.trim();
  if (!text || SKIP_PREFIXES.some((p) => text.startsWith(p))) return null;
  return text.length > MAX_PROMPT_CHARS ? text.slice(0, MAX_PROMPT_CHARS) + '…' : text;
}

/** Titles and the first and last typed message in a chunk of JSONL text. */
export function scanChunk(text: string): ChunkInfo {
  const out: ChunkInfo = { custom: null, ai: null, firstPrompt: null, lastPrompt: null };
  for (const line of text.split('\n')) {
    const isTitle = line.indexOf('title"') >= 0;
    const isUser = line.indexOf('"user"') >= 0;
    if (!isTitle && !isUser) continue;
    let rec: any;
    try { rec = JSON.parse(line); } catch { continue; } // a line cut by the read window
    if (rec.type === 'custom-title' && typeof rec.customTitle === 'string' && rec.customTitle.trim()) {
      out.custom = rec.customTitle.trim();
    } else if (rec.type === 'ai-title' && typeof rec.aiTitle === 'string' && rec.aiTitle.trim()) {
      out.ai = rec.aiTitle.trim();
    } else {
      const p = promptText(rec);
      if (p) {
        if (out.firstPrompt == null) out.firstPrompt = p;
        out.lastPrompt = p;
      }
    }
  }
  return out;
}

/** Newest custom and AI titles in a chunk (kept for callers that only want titles). */
export function titlesIn(text: string): Titles {
  const c = scanChunk(text);
  return { custom: c.custom, ai: c.ai };
}

export function pickTitle(t: Titles, firstPrompt: string | null = null): string | null {
  return t.custom || t.ai || (firstPrompt ? firstPrompt.replace(/\s+/g, ' ') : null);
}

function readRange(file: string, start: number, end: number): string {
  const fd = fs.openSync(file, 'r');
  try {
    const buf = Buffer.alloc(end - start);
    const n = fs.readSync(fd, buf, 0, buf.length, start);
    return buf.toString('utf8', 0, n);
  } finally {
    fs.closeSync(fd);
  }
}

interface Entry { size: number; mtimeMs: number; info: ChunkInfo }

function merge(older: ChunkInfo, newer: ChunkInfo): ChunkInfo {
  return {
    custom: newer.custom || older.custom,
    ai: newer.ai || older.ai,
    firstPrompt: older.firstPrompt || newer.firstPrompt,
    lastPrompt: newer.lastPrompt || older.lastPrompt,
  };
}

/** Keeps each transcript's conversation info and rereads only what was appended. */
export class TitleCache {
  private byFile = new Map<string, Entry>();
  private pathById = new Map<string, string>();

  constructor(private projectDirs: () => string[] = defaultProjectDirs) {}

  /** Where a session's transcript is, when the records don't say. */
  find(sessionId: string): string | null {
    const known = this.pathById.get(sessionId);
    if (known) return known;
    for (const dir of this.projectDirs()) {
      let subs: string[];
      try { subs = fs.readdirSync(dir); } catch { continue; }
      for (const sub of subs) {
        const f = path.join(dir, sub, sessionId + '.jsonl');
        if (fs.existsSync(f)) {
          this.pathById.set(sessionId, f);
          return f;
        }
      }
    }
    return null; // a brand new session has no file yet: look again on a later tick
  }

  conversation(sessionId: string, transcriptPath: string | null): Conversation | null {
    const file = transcriptPath && fs.existsSync(transcriptPath) ? transcriptPath : this.find(sessionId);
    if (!file) return null;
    let st: fs.Stats;
    try { st = fs.statSync(file); } catch { return null; }
    const prev = this.byFile.get(file);
    let info: ChunkInfo;
    if (prev && prev.size === st.size && prev.mtimeMs === st.mtimeMs) {
      info = prev.info;
    } else {
      try {
        if (prev && st.size > prev.size) {
          // Appended: read the new part, from a little before to catch a cut line.
          info = merge(prev.info, scanChunk(readRange(file, Math.max(0, prev.size - 8192), st.size)));
        } else if (st.size <= HEAD_BYTES + TAIL_BYTES) {
          info = scanChunk(readRange(file, 0, st.size));
        } else {
          const tail = scanChunk(readRange(file, st.size - TAIL_BYTES, st.size));
          // The newest title or message sits further back (tool output and
          // images fill the end): read it all, once. Appends are read after.
          info = (tail.custom || tail.ai) && tail.lastPrompt
            ? merge(scanChunk(readRange(file, 0, HEAD_BYTES)), tail)
            : scanChunk(readRange(file, 0, st.size));
        }
        this.byFile.set(file, { size: st.size, mtimeMs: st.mtimeMs, info });
      } catch {
        if (!prev) return null;
        info = prev.info;
      }
    }
    return { title: pickTitle(info, info.firstPrompt), firstPrompt: info.firstPrompt, lastPrompt: info.lastPrompt };
  }

  title(sessionId: string, transcriptPath: string | null): string | null {
    const c = this.conversation(sessionId, transcriptPath);
    return c ? c.title : null;
  }
}

/** ~/.claude/projects plus every claude-swap profile's projects folder. */
export function defaultProjectDirs(): string[] {
  const home = os.homedir();
  const dirs = [path.join(process.env.CLAUDE_CONFIG_DIR || path.join(home, '.claude'), 'projects')];
  const profiles = path.join(home, '.claude-swap-backup', 'sessions');
  try {
    for (const p of fs.readdirSync(profiles)) dirs.push(path.join(profiles, p, 'projects'));
  } catch { /* no cswap profiles */ }
  return dirs;
}
