// Conversation titles, read from Claude Code's transcripts. No vscode import.
//
// Claude Code appends title lines to the transcript (.jsonl) as the
// conversation goes: {"type":"custom-title","customTitle":...} when you name
// it (/rename, or a branch), {"type":"ai-title","aiTitle":...} when it names
// it itself. The newest line of each kind wins, and a custom title beats an
// AI one. Transcripts grow to many MB, so only the tail is read, and only
// again when the file changed.

import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

const TAIL_BYTES = 256 * 1024;

export interface Titles {
  custom: string | null;
  ai: string | null;
}

/** Newest custom and AI titles in a chunk of JSONL text. */
export function titlesIn(text: string): Titles {
  const out: Titles = { custom: null, ai: null };
  const lines = text.split('\n');
  for (let i = lines.length - 1; i >= 0 && (out.custom == null || out.ai == null); i--) {
    const line = lines[i];
    if (line.indexOf('title"') < 0) continue;
    let rec: any;
    try { rec = JSON.parse(line); } catch { continue; }
    if (out.custom == null && rec.type === 'custom-title' && typeof rec.customTitle === 'string' && rec.customTitle.trim()) {
      out.custom = rec.customTitle.trim();
    } else if (out.ai == null && rec.type === 'ai-title' && typeof rec.aiTitle === 'string' && rec.aiTitle.trim()) {
      out.ai = rec.aiTitle.trim();
    }
  }
  return out;
}

export function pickTitle(t: Titles): string | null {
  return t.custom || t.ai || null;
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

interface Entry { size: number; mtimeMs: number; titles: Titles; scannedTo: number }

/** Keeps each transcript's titles and rereads only what was appended. */
export class TitleCache {
  private byFile = new Map<string, Entry>();
  private pathById = new Map<string, string | null>();

  constructor(private projectDirs: () => string[] = defaultProjectDirs) {}

  /** Where a session's transcript is, when the records don't say. */
  find(sessionId: string): string | null {
    if (this.pathById.has(sessionId)) return this.pathById.get(sessionId)!;
    let found: string | null = null;
    for (const dir of this.projectDirs()) {
      let subs: string[];
      try { subs = fs.readdirSync(dir); } catch { continue; }
      for (const sub of subs) {
        const f = path.join(dir, sub, sessionId + '.jsonl');
        if (fs.existsSync(f)) { found = f; break; }
      }
      if (found) break;
    }
    // A brand new session has no file yet: look again on a later tick.
    if (found) this.pathById.set(sessionId, found);
    return found;
  }

  title(sessionId: string, transcriptPath: string | null): string | null {
    const file = transcriptPath && fs.existsSync(transcriptPath) ? transcriptPath : this.find(sessionId);
    if (!file) return null;
    let st: fs.Stats;
    try { st = fs.statSync(file); } catch { return null; }
    const prev = this.byFile.get(file);
    if (prev && prev.size === st.size && prev.mtimeMs === st.mtimeMs) return pickTitle(prev.titles);
    try {
      let titles: Titles;
      let from: number;
      if (prev && st.size > prev.size) {
        // Appended: read the new part (from a little before, to catch a cut line).
        from = Math.max(0, prev.scannedTo - 4096);
        const fresh = titlesIn(readRange(file, from, st.size));
        titles = { custom: fresh.custom || prev.titles.custom, ai: fresh.ai || prev.titles.ai };
      } else {
        from = Math.max(0, st.size - TAIL_BYTES);
        titles = titlesIn(readRange(file, from, st.size));
        // Nothing near the end: the titles may sit further back. Read it all once.
        if (from > 0 && !titles.custom && !titles.ai) titles = titlesIn(readRange(file, 0, st.size));
      }
      this.byFile.set(file, { size: st.size, mtimeMs: st.mtimeMs, titles, scannedTo: st.size });
      return pickTitle(titles);
    } catch {
      return prev ? pickTitle(prev.titles) : null;
    }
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
