import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, expect, test } from "vitest";

const repos: string[] = [];
afterEach(() => {
  for (const repo of repos.splice(0)) rmSync(repo, { recursive: true, force: true });
});

// All host calls, including an accidental send, stay inside this fixture.
function run(script: string, args: string[], values: Record<string, string>) {
  const home = mkdtempSync(join(tmpdir(), "tkr-host-status-"));
  repos.push(home);
  const bin = (name: string, text: string) => writeFileSync(join(home, name), `#!/bin/sh\n${text}\n`, { mode: 0o700 });
  bin("sleep", "exit 0");
  bin("uptime", 'echo "load averages: $LOAD 1 1"');
  bin("herdr", `echo "$*" >> calls
case "$1 $2" in
  'agent get') echo '{"result": {"agent": {"agent_status": "idle"}}}' ;;
  'agent read') if [ -e seen ]; then printf '%s\\n' "$SECOND"; else touch seen; printf '%s\\n' "$FIRST"; fi ;;
  'pane get') if [ "$3" = worker ]; then printf '%s\\n' "$REPLY"; else echo '{"result":{"pane":{"agent_status":"working"}}}'; fi ;;
  *) exit 88 ;;
esac`);
  writeFileSync(join(home, "calls"), "");
  const result = spawnSync("bash", [resolve(`skills/tickmarkr-overseer/scripts/${script}.sh`), ...args], {
    cwd: home, env: { ...process.env, PATH: `${home}:${process.env.PATH}`, HOME: home, TKR_STATE_DIR: join(home, "state"),
      TKR_AUTO_SUPERSEDE: "1", ...values }, encoding: "utf8", timeout: 5_000,
  });
  return { code: result.status, text: result.stdout + result.stderr, calls: readFileSync(join(home, "calls"), "utf8") };
}

test.each(["notify me", "notify me and then change the plan", "notify me\n  approve the task", "approve T2"])(
  "a draft is only an alert, not a send or an echoed instruction: %s", text => {
    const draft = `❯ ${text}`;
    const r = run("watch-pending-input", ["seat", "1", "2", "2"], { FIRST: draft, SECOND: draft });
    expect(r.code).toBe(0);
    expect(r.text).toContain("PENDING_INPUT seat");
    expect(r.text).not.toContain(text.split("\n")[0]);
    expect(r.calls.trim().split("\n").every(line => /^agent (get|read) /.test(line))).toBe(true);
  });

test("the active prompt owns the draft and consecutive samples must agree", () => {
  for (const [FIRST, SECOND] of [["❯ older\n›", "❯ older\n›"], ["❯ a", "❯ b"]]) {
    const r = run("watch-pending-input", ["seat", "1", "2", "2"], { FIRST, SECOND });
    expect(r.text).toContain("WATCH_CAP_REACHED");
    expect(r.calls).not.toContain("prompt");
  }
});

test("only an explicit missing pane confirmed twice counts as gone", () => {
  const pane = (REPLY: string) => run("watch-panes", ["worker", "orch", "--settle-seconds", "0", "--fast-blocked"], { REPLY });
  for (const reply of ["no response", "{}", '{"error":{"code":"unavailable"}}', '{"result":{"agent_status":"future"}}']) {
    const r = pane(reply);
    expect(r.text).toContain("PANE_UNREADABLE worker");
    expect(r.code).toBe(1);
    expect(r.text).not.toContain("PANE_GONE");
  }
  const gone = pane('{"error":{"code":"pane_not_found"}}');
  expect(gone.text).toContain("WORKER_PANE_GONE");
  expect(gone.calls.match(/pane get worker/g)).toHaveLength(2);
  expect(pane('{"result":{"pane":{"agent_status":"blocked"}}}').text).toContain("WORKER:blocked ORCH:working");
}, 15_000);

test("decimal commas do not multiply the host load", () => {
  const load = (LOAD: string) => run("watch-contamination", ["journal.jsonl", "24", "1", "1"], { LOAD }).text;
  expect(load("3,40")).toContain("WATCH_CAP_REACHED load=3,40");
  expect(load("35,26")).toContain("LOAD_CEILING load=35,26");
  expect(load("35.26,")).toContain("LOAD_CEILING load=35.26 ");
});
