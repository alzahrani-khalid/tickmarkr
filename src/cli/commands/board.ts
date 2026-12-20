import { parseArgs } from "node:util";
import { readRunBoard, type RunBoard } from "../../board/read.js";
import { readRemoteBoard } from "../board-remote.js";
import { version } from "./version.js";

const refuse = (out: string) => ({ out, code: 1 });
const invalidArgs = "invalid board arguments; see tickmarkr board --help";

/** Stamp snapshots with the package version of the CLI printing the answer. */
async function printBoard(answer: RunBoard, from?: "local" | "remote"): Promise<string> {
  if ("empty" in answer) return JSON.stringify(answer);
  return JSON.stringify({ ...answer, ...(from === undefined ? {} : { from }), cli: await version() });
}

/** The run board as one JSON line for the Claude Code pane. The dispatcher handles help before parsing. */
export async function board(argv: string[]) {
  // R239, PORT-RULES R18: only an inline remote value is allowed, and it passes to the shell whole.
  let remoteSeen = false;
  for (const arg of argv) {
    if (arg === "--") break;
    if (arg === "--remote") return refuse("--remote takes its command in the same argument: --remote=COMMAND");
    if (arg.startsWith("--remote=")) {
      if (remoteSeen) return refuse("--remote may be given once");
      if (!arg.slice("--remote=".length).trim()) return refuse("--remote needs a command");
      remoteSeen = true;
    }
  }

  let parsed;
  try {
    parsed = parseArgs({ args: argv, strict: true, allowPositionals: false, options: {
      json: { type: "boolean" }, root: { type: "string", multiple: true },
      release: { type: "string", multiple: true }, remote: { type: "string" },
    } });
  } catch {
    return refuse(invalidArgs);
  }
  const { values } = parsed;
  if (!values.json) return refuse(invalidArgs);

  const readLocal = () => readRunBoard(process.cwd(), values.root ?? [], values.release ?? [], Date.now() / 1000);
  // R239, PORT-RULES R18, remote-preferred CASE table C1–C7: the remote decision comes first.
  // Never compare host clocks. Only a valid remote empty answer permits a local read.
  if (values.remote === undefined) return printBoard(readLocal());
  const result = await readRemoteBoard(values.remote);
  if (!result.ok) return refuse(`remote board source: ${result.reason}`);
  if (!("empty" in result.board)) return printBoard(result.board, "remote");

  const local = readLocal();
  if (!("empty" in local)) return printBoard(local, "local");
  return JSON.stringify({ version: 1, empty: `${local.empty}; remote: ${result.board.empty}` });
}
