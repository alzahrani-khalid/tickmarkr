import { modelProvider } from "../route/preference.js";
import type { gitSync } from "../run/git.js";

/** An agent that the commits themselves name as their writer. `maker`: whose model it is, where the name says so. */
export interface Writer { name: string; maker?: string }

const OF = "\u0000";
/** Programs that write with models of several makers, so their name does not tell whose it was. Some are first names too, and count only for a bot. */
const PROGRAMS = /^(?:cursor(?: agent)?|copilot|github copilot|copilot[- ]swe[- ]agent|opencode|aider|devin ai|amp|windsurf|cline|roo code|factory droid|droid|omp|openhands)$/i, NAMES = /^(?:devin(?:-ai-integration)?|goose|pi|zed)$/i;

/** The agent behind one `Name <address>`, and nothing for a person. A person can be called Claude, or work at the maker of a model. */
function agentOf(line: string): Writer | undefined {
  const [, name = "", mail = ""] = /^\s*(.*?)\s*<([^>]*)>\s*$/.exec(line) ?? [undefined, line.trim(), ""];
  const address = mail.toLowerCase(), said = name.replace(/\[bot\]$/i, "").trim(), bot = /\[bot\]/i.test(name) || /\[bot\]@/.test(address);
  if (address === "noreply@anthropic.com") return { name: said || "Claude", maker: "anthropic" };
  if (/^(?:noreply|codex)@openai\.com$/.test(address) || /^(?:chatgpt-)?codex(?:$|[- ])/i.test(said)) return { name: said || "Codex", maker: "openai" };
  if (/^(?:gemini-code-assist|google-labs-jules)$/i.test(said)) return { name: said, maker: "google" };
  // aider (claude-opus-5-6): the model stands in brackets.
  const [, inside] = /\(([^()]+)\)$/.exec(said) ?? [];
  const model = (inside ?? said).toLowerCase().replace(/\s+/g, "-").replace(/^.*\//, ""), maker = modelProvider(model); // openrouter/anthropic/claude-…: the last part is the model
  // A family name of a model with nothing behind it, or with a surname, is a person.
  if (maker !== "unknown" && (inside !== undefined || bot || /\d|-(?:code|cli|agent|opus|sonnet|haiku|fable|pro|flash|neon)(?:-|$)/.test(model))) return { name: said, maker };
  const program = said.replace(/\s*\(.*\)$/, "");
  return PROGRAMS.test(program) || (bot && NAMES.test(program)) ? { name: said } : undefined;
}

/** Such a line counts wherever it stands: Git itself reads only the last paragraph, and agents put a line of their own behind it. */
const SAYS = /^\s*(?:co-authored-by|assisted-by|generated-by)\s*:\s*(.+)$/i, CLAUDE_CODE = /^[^\w>]*Generated with \[?Claude Code\b/i;

/**
 * v3.0.1: who wrote `base..head`, as far as its commits say. Agents add a `Co-Authored-By` line, and some commit under their own name.
 * This is a word of whoever committed, so it can only take reviewers away: a commit that names nobody is not proof that a person wrote it.
 */
export function writersOf(cwd: string, base: string, head: string, git: typeof gitSync): Writer[] {
  const said = git(cwd, ["log", "--no-show-signature", "--format=%an <%ae>%n%B%x00", `${base}..${head}`, "--"]);
  if (said.status !== 0) return [];
  const found = new Map<string, Writer>();
  for (const commit of said.stdout.split(OF)) {
    const [author = "", ...message] = commit.trimStart().replace(/^((?:co-authored|assisted|generated)-by\s*:.*)\n[ \t]+(?!(?:co-authored|assisted|generated)-by\s*:)/gim, "$1 ").split("\n");
    for (const line of [author, ...message.flatMap((one) => CLAUDE_CODE.test(one) ? "Claude <noreply@anthropic.com>" : SAYS.exec(one)?.[1] ?? [])]) {
      const writer = agentOf(line);
      if (writer) found.set(`${writer.name}\n${writer.maker ?? ""}`, writer);
    }
  }
  return [...found.values()];
}
