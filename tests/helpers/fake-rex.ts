import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// A stand-in `rex` command for one test: it answers with the shapes Rex 1.0.1 gives and really starts what it is told
// to start, each in its own process group, so a seat's files, processes and closing are the production ones. State is a
// folder: one file per open pane holding its label, and a log of every call.
export const FAKE_SESSION = "session:fake-1";
export const FAKE_ANCHOR = "block:anchor";
export const until = async (what: () => boolean | Promise<boolean>, ms = 20_000): Promise<void> => {
  const end = Date.now() + ms;
  while (!await what()) {
    if (Date.now() > end) throw new Error("condition not reached");
    await new Promise((r) => setTimeout(r, 25));
  }
};

/** Whether a program of this process group still runs. Linux lists an ended one until its parent has asked for its result. */
export const groupLives = (group: number): boolean => execFileSync("ps", ["-A", "-o", "pgid=,stat="], { encoding: "utf8" }).split("\n")
  .some((line) => { const [id, state = "Z"] = line.trim().split(/\s+/); return Number(id) === group && !state.startsWith("Z"); });

const SCRIPT = String.raw`#!/bin/bash
S='@STATE@'
printf '%s\n' "$*" | head -1 >> "$S/calls"
[ "$1" = "--autostart=false" ] || { echo "Error: autostart" >&2; exit 9; }
shift
verb="$1 $2"; [ "$1" = whoami ] || [ "$1" = split ] && verb="$1"
# "<verb>.fail" holds "<exit> <message>" for every call, "<verb>.once" for the next one.
key=$(printf '%s' "$verb" | tr ' ' '-')
f="$S/$key.once"; [ -f "$f" ] || f="$S/$key.fail"
if [ -f "$f" ]; then
  read -r code how message < "$f"; [ "$f" = "$S/$key.once" ] && rm -f "$f"
  if [ "$how" = before ]; then [ "$code" = hang ] && exec sleep 30; echo "Error: $message" >&2; exit "$code"; fi
fi
gone() { echo "Error: block target \"$1\" not found" >&2; exit 3; }
start() { # label, argv...
  local label=$1; shift
  n=$(ls "$S/started" | wc -l | tr -d ' ')
  id="block:fake-$n"
  set -m
  (cd "$cwd" && exec "$@") > "$S/screen-$n" 2>&1 < /dev/null &
  local pid=$!
  set +m
  echo "$pid" > "$S/started/$n"; printf '%s' "$label" > "$S/panes/$id"; echo "$pid" > "$S/pids/$id"
  ( while kill -0 -- "-$pid" 2>/dev/null; do sleep 0.05; done; [ -f "$S/keep-panes" ] || rm -f "$S/panes/$id" ) > /dev/null 2>&1 < /dev/null &
}
case "$verb" in
whoami) cat "$S/whoami.json"; exit 0 ;;
"window new"|split)
  label=""; cwd=/; [ "$verb" = "window new" ] && label="$5"
  while [ $# -gt 0 ] && [ "$1" != "--" ]; do
    case "$1" in --cwd) cwd="$2"; shift ;; --label) label="$2"; shift ;; esac; shift
  done
  shift
  if [ -f "$S/never-starts" ]; then rm "$S/never-starts"; printf '%s\0' "$@" > "$S/held"; else start "$label" "$@"; fi
  if [ -n "$how" ]; then
    # an answer lost after the start is lost only once the seat has printed something
    [ -n "$n" ] && while [ ! -s "$S/screen-$n" ]; do sleep 0.05; done
    [ "$code" = hang ] && exec sleep 30; echo "Error: $message" >&2; exit "$code"; fi
  echo "{\"window_id\":\"window:$id\",\"block_ids\":[\"$id\"],\"extra\":1}" ;;
"block inspect") id="$5"; [ -f "$S/panes/$id" ] || gone "$id"
  echo "{\"session_id\":\"@SESSION@\",\"block\":{\"block_id\":\"$id\",\"label\":\"$(cat "$S/panes/$id")\"}}" ;;
"block rename") id="$5"; [ -f "$S/panes/$id" ] || gone "$id"; printf '%s' "$6" > "$S/panes/$id" ;;
"block focus") id="$5"; [ -f "$S/panes/$id" ] || gone "$id"; echo "$id" > "$S/focused" ;;
"block close") id="$5"; [ -f "$S/panes/$id" ] || gone "$id"
  [ -f "$S/pids/$id" ] && kill -HUP -- "-$(cat "$S/pids/$id")" 2>/dev/null
  [ -f "$S/keep-panes" ] || rm -f "$S/panes/$id" ;;
*) echo "Error: unknown command" >&2; exit 2 ;;
esac
`;

export class FakeRex {
  readonly root = realpathSync(mkdtempSync(join(tmpdir(), "fake-rex-")));
  readonly bin = join(this.root, "bin");
  constructor() {
    for (const dir of ["bin", "started", "panes", "pids"]) mkdirSync(join(this.root, dir));
    writeFileSync(join(this.bin, "rex"), SCRIPT.replaceAll("@STATE@", () => this.root).replaceAll("@SESSION@", () => FAKE_SESSION));
    chmodSync(join(this.bin, "rex"), 0o755);
    writeFileSync(join(this.root, "calls"), "");
    writeFileSync(join(this.root, "panes", FAKE_ANCHOR), "shell");
    this.whoami({});
  }
  /** What a process started in the launching pane sees. */
  env(more: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv {
    return { PATH: process.env.PATH, HOME: process.env.HOME, TMPDIR: process.env.TMPDIR, TERM_PROGRAM: "rex", REX_SERVER: "unix:///fake", REX_BLOCK: FAKE_ANCHOR, REX_BIN_DIR: this.bin, ...more };
  }
  whoami(over: Record<string, unknown>): void {
    writeFileSync(join(this.root, "whoami.json"), JSON.stringify({ rex_version: "1.0.1", api_revision: 31, client: "cli", session_id: FAKE_SESSION, window_id: "window:w", block_id: FAKE_ANCHOR, ...over }));
  }
  /** Make a verb ("window-new") fail: `before` it does anything, or `after` it did. "hang" outlives the caller's timeout. */
  fail(verb: string, exit: number | "hang", when: "before" | "after" = "before", once = false): void {
    writeFileSync(join(this.root, `${verb}.${once ? "once" : "fail"}`), `${exit} ${when} planted ${verb} failure\n`);
  }
  heal(verb: string): void { rmSync(join(this.root, `${verb}.fail`), { force: true }); }
  /** Panes stay listed after they are closed. */
  keepPanes(on: boolean): void { if (on) writeFileSync(join(this.root, "keep-panes"), ""); else rmSync(join(this.root, "keep-panes"), { force: true }); }
  /** The next creation only holds its command; `held` returns it. */
  neverStarts(): void { writeFileSync(join(this.root, "never-starts"), ""); }
  held(): string[] { return readFileSync(join(this.root, "held"), "utf8").split("\0").slice(0, -1); }
  addPane(id: string, label: string): void { writeFileSync(join(this.root, "panes", id), label); }
  dropPane(id: string): void { rmSync(join(this.root, "panes", id)); }
  panes(): Record<string, string> {
    return Object.fromEntries(readdirSync(join(this.root, "panes")).sort().map((id) => [id, readFileSync(join(this.root, "panes", id), "utf8")]));
  }
  /** The process group of every command it started. */
  started(): number[] { return readdirSync(join(this.root, "started")).sort((a, b) => Number(a) - Number(b)).map((n) => Number(readFileSync(join(this.root, "started", n), "utf8"))); }
  screen(n: number): string { return readFileSync(join(this.root, `screen-${n}`), "utf8"); }
  focused(): string | undefined { const f = join(this.root, "focused"); return existsSync(f) ? readFileSync(f, "utf8").trim() : undefined; }
  calls(): string[] { return readFileSync(join(this.root, "calls"), "utf8").split("\n").filter(Boolean); }
  dispose(): void {
    for (const pid of this.started()) try { process.kill(-pid, "SIGKILL"); } catch { /* ended */ }
    rmSync(this.root, { recursive: true, force: true });
  }
}
