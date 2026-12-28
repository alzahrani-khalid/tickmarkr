import { closeSync, lstatSync, openSync, readdirSync, readSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { claudeSlug } from "../adapters/claude-code.js";

// Queue row 609: Claude Code keeps one folder of session files in the user's home for each folder it worked in. A task's
// checkout is gone after its run, and its folder stays. The user's own sessions lie beside it, so a folder counts as a
// task's only when all of it does.

const HEAD_BYTES = 256 * 1024;
const ID = "[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}";
const FLOW = "wf_[\\w-]+";
const oneOf = (...shapes: string[]) => new RegExp(`^${ID}(?:${shapes.join("|")})$`);
/** The files and folders that Claude Code itself keeps of a session, by their path. Any other one may be somebody's own. */
const FILES = oneOf("\\.jsonl", "/(?:custom-title|precompact)\\.json",
  `/subagents/(?:workflows/${FLOW}/)?(?:agent-[0-9a-f]{7,}\\.(?:jsonl|meta\\.json|prefix\\.json)|journal\\.jsonl)`, "/subagents/model-calls/calls\\.jsonl(?:\\.record)?",
  `/workflows/${FLOW}\\.json`, `/workflows/scripts/[\\w.-]+-${FLOW}\\.js`,
  `/tool-results/(?:b[a-z0-9]{8}\\.txt|uncut-[0-9a-f]+\\.txt|toolu_\\w+\\.\\w+|image-[0-9a-f]+\\.\\w+|pdf-${ID}/page-\\d+\\.\\w+|hook-${ID}-[\\w-]+\\.txt|(?:webfetch|mcp-[\\w.-]+)-\\d{10,}(?:-\\w+)?\\.\\w+)`);
const FOLDERS = oneOf("", `/subagents(?:/model-calls|/workflows(?:/${FLOW})?)?`, "/workflows(?:/scripts)?", `/tool-results(?:/pdf-${ID})?`);

/** The folder a session was started in, as its first records say it. */
function startedIn(file: string): string | undefined {
  const fd = openSync(file, "r");
  try {
    const head = Buffer.alloc(HEAD_BYTES);
    const lines = head.toString("utf8", 0, readSync(fd, head, 0, HEAD_BYTES, 0)).split("\n");
    for (const line of lines) {
      try {
        const { cwd } = JSON.parse(line) as { cwd?: unknown };
        if (typeof cwd === "string") return cwd;
      } catch { /* the last line of the head is cut */ }
    }
    return undefined;
  } finally { closeSync(fd); }
}

/** Size and last change of everything below `part` of `folder`. Throws at a link, since what it leads to is not a session's, and
 * at anything else that is not of a session. */
function measure(folder: string, part = ""): { bytes: number; changedMs: number } {
  const path = join(folder, part), stat = lstatSync(path);
  if (!stat.isFile() && !stat.isDirectory()) throw new Error("holds a link");
  if (part && !(stat.isFile() ? FILES : FOLDERS).test(part)) throw new Error(`holds more than sessions: ${part}`);
  if (stat.isFile()) return { bytes: stat.size, changedMs: stat.mtimeMs };
  return readdirSync(path).map((name) => measure(folder, part ? `${part}/${name}` : name)).reduce((sum, part) =>
    ({ bytes: sum.bytes + part.bytes, changedMs: Math.max(sum.changedMs, part.changedMs) }), { bytes: 0, changedMs: stat.mtimeMs });
}

export const claudeSessions = (checkout: string): string => join(homedir(), ".claude", "projects", claudeSlug(checkout));

/**
 * What `folder` holds when every session in it was started in `checkout` and nothing else lies there. Undefined when
 * there is none. Throws with the reason when the folder is not that checkout's alone.
 */
export function sessionsOf(checkout: string, folder = claudeSessions(checkout)): { bytes: number; changedMs: number } | undefined {
  const stat = lstatSync(folder, { throwIfNoEntry: false });
  if (!stat) return undefined;
  if (!stat.isDirectory()) throw new Error("holds a link");
  const names = readdirSync(folder);
  if (!names.length) return undefined;
  const size = measure(folder);
  for (const session of new Set(names.map((name) => name.replace(/\.jsonl$/, "")))) {
    if (!names.includes(`${session}.jsonl`)) throw new Error(`holds more than sessions: ${session}`);
    if (startedIn(join(folder, `${session}.jsonl`)) !== checkout) throw new Error(`holds a session of another folder: ${session}`);
  }
  return size;
}
