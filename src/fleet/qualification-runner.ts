import { isUtf8 } from "node:buffer";
import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, isAbsolute, join, sep } from "node:path";
import { classifyProbeReply, offlineAdapters } from "../adapters/registry.js";
import { resolveProbedSeatPermission, seatReadEnvironment, withSeatPermission } from "../adapters/seat-permissions.js";
import type { WorkerAdapter } from "../adapters/types.js";
import { sealHerdrEnv } from "../drivers/subprocess.js";
import type { Effort } from "../graph/schema.js";
import { executionSignal } from "../run/execution-budget.js";
import { ROUTING_ENV_SEAMS } from "../route/router.js";
import { type Answer, challengePrompt, score } from "./qualification-challenge.js";

export const TIMEOUT_MS = 60_000;
export type Outcome = Answer | "failed" | "timeout" | "overflow" | "incorrect";

// Unlike a login shell, resolve exactly the PATH inventory fingerprinted.
// No shell startup files, exported functions, inherited checkout or seat grants.
export function readEnvironment() {
  const env = sealHerdrEnv(seatReadEnvironment());
  for (const key of Object.keys(env)) {
    if (/^(?:GIT_|BASH_FUNC_|TICKMARKR_)/.test(key) || ["BASH_ENV", "ENV", "OLDPWD", "PWD", ...ROUTING_ENV_SEAMS].includes(key)) delete env[key];
  }
  env.PATH = (env.PATH ?? "").split(delimiter).filter(isAbsolute).join(delimiter);
  return env;
}

// One launch, no fallback or retry. Bound both pipes while receiving, not
// after an unbounded capture. Never render or persist the CLI's diagnostics.
export async function readCommand(command: string, cwd: string, timeout: number, limit: number): Promise<{ stdout: string; validUtf8: boolean } | "failed" | "timeout" | "overflow"> {
  const signal = executionSignal();
  signal?.throwIfAborted();
  return new Promise((resolve, reject) => {
    const start = performance.now();
    const child = spawn("/bin/bash", ["--noprofile", "--norc", "-p", "-c", command], {
      cwd, detached: true, stdio: ["ignore", "pipe", "pipe"], env: readEnvironment(),
    });
    let stopped = false;
    const stop = (reason: "failed" | "timeout" | "overflow") => {
      if (stopped) return;
      stopped = true;
      clearTimeout(timer);
      signal?.removeEventListener("abort", abort);
      if (child.pid) {
        try { process.kill(-child.pid, "SIGKILL"); } catch { child.kill("SIGKILL"); }
      }
      child.stdout.destroy(); child.stderr.destroy();
      resolve(reason);
    };
    const abort = () => { reject(signal!.reason); stop("failed"); };
    signal?.addEventListener("abort", abort, { once: true });
    const timer = setTimeout(() => stop("timeout"), timeout);
    const out: Buffer[] = [], err: Buffer[] = [];
    function collect(stream: typeof child.stdout, chunks: Buffer[], limit: number) {
      stream.on("data", (chunk: Buffer) => {
        limit -= chunk.length;
        if (limit < 0) stop("overflow");
        else chunks.push(chunk);
      });
      stream.once("error", () => stop("failed"));
    }
    collect(child.stdout, out, limit);
    collect(child.stderr, err, 64 * 1024);
    child.once("error", () => stop("failed"));
    child.once("close", code => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", abort);
      if (stopped) return;
      if (performance.now() - start >= timeout) return resolve("timeout");
      const bytes = Buffer.concat(out);
      const stdout = bytes.toString(), stderr = Buffer.concat(err).toString();
      if (code !== 0 || !classifyProbeReply(code, stdout, stderr).authed) return resolve("failed");
      resolve({ stdout, validUtf8: isUtf8(bytes) });
    });
  });
}

export async function challenge(repo: string, adapter: WorkerAdapter, model: string, effort: Effort | undefined, timeout: number): Promise<Outcome> {
  if (process.env.VITEST && !offlineAdapters([adapter]).length) return "failed";
  // Use the existing confined read profile as a transport only. This does not
  // appoint a consultant, pass worker grants, or enable confinement globally.
  const request = { adapter: adapter.id, role: "consult", launchMode: "headless" } as const;
  const profile = resolveProbedSeatPermission(request);
  if (profile.state !== "confined" || profile.requirement !== "R") return "failed";
  const base = realpathSync(tmpdir()), root = realpathSync(repo);
  if (base === root || base.startsWith(root + sep)) return "failed";
  const cwd = mkdtempSync(join(base, "tickmarkr-qualify-"));
  try {
    // Codex exec requires a git root. An empty independent store, no clone,
    // worktree, hooks, remote or inherited project configuration.
    mkdirSync(join(cwd, ".git", "refs"), { recursive: true });
    mkdirSync(join(cwd, ".git", "objects"));
    writeFileSync(join(cwd, ".git", "HEAD"), "ref: refs/heads/synthetic\n");
    const nonce = randomBytes(16).toString("hex"), promptFile = join(cwd, "challenge.md");
    writeFileSync(promptFile, challengePrompt(nonce), { mode: 0o600 });
    const command = withSeatPermission({ ...request, profile, invocation: { cwd, promptFile } },
      () => adapter.headlessCommand(promptFile, model, effort));
    const result = await readCommand(command, cwd, timeout, 2048);
    return typeof result === "string" ? result : score(result.stdout, nonce) ?? "incorrect";
  } finally { rmSync(cwd, { recursive: true, force: true }); }
}
