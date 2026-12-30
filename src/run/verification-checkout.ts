import { markScratch, scratchRefusal } from "./scratch-owner.js";
import { requireDiskSpace } from "./disk-space.js";
import { checkNodeRuntimes, childCouldNotStart, monitorsNodeRuntimes, readNodeRuntimes, RuntimeChangedError } from "./node-runtime.js";
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { closeSync, constants, fstatSync, lstatSync, mkdirSync, mkdtempSync, openSync, readFileSync, readdirSync, readlinkSync, realpathSync } from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";
import { shq } from "../adapters/types.js";
import type { Baseline, GateEvidenceOptions } from "../gates/baseline.js";
import { tickmarkrDir } from "../graph/graph.js";
import { addDetachedWorktree, type AdmittedGateInvocation, dependencyLinkRefusal, type GateInvocationClose, inPlainShell, provisionedLinks, rawGitBytes, reflogWitness, removeWorktree, resolvedCapacity, shGit, SUITE_PARENT_ENV, withoutGitReplacements, WORKTREES_DIR } from "./git.js";
import { checkedAuthority } from "./git-trust.js";
import { installerOf, provide } from "./installation.js";
import type { Journal } from "./journal.js";
import { COMMAND_LEASE_TOKEN_ENV, commandLeaseEnvironment, currentCommandLeaseToken, withCommandLease, withFreshCommandLease } from "./lease.js";
import type { TipVerifyResult, verifyIntegrationTip } from "./merge.js";

const short = (commit: string | undefined) => commit ? commit.slice(0, 12) : "none";

interface CandidateBatteryInput {
  rawS: string;
  state: CandidateCheckoutState;
  closeKey: string;
  jobKey: string;
}

export type CandidateInvocation = Omit<AdmittedGateInvocation, "env"> & {
  env: Pick<NodeJS.ProcessEnv, "GIT_NO_REPLACE_OBJECTS" | "TICKMARKR_TEST_REPORT" | "TICKMARKR_TEST_NONCE">;
};

interface CandidateBattery {
  input: CandidateBatteryInput;
  authorize(invocation: CandidateInvocation): string | Promise<string>;
  close(invocation: CandidateInvocation, witness: string, measured?: GateInvocationClose): void | Promise<void>;
  proceed(row: TipVerifyResult): boolean;
}

// Isolate the battery so cancellation can stop its control flow as well as its shell children.
// The child uses the same verifier and capacity; only the daemon writes lifecycle verdict rows.
export async function cancellableTipBattery(
  intWt: string, commands: Record<string, string>, runDir: string,
  baseline: Baseline | undefined, signal: AbortSignal, evidence: GateEvidenceOptions = {}, deferVerdicts = false,
  candidate?: CandidateBattery,
): Promise<Awaited<ReturnType<typeof verifyIntegrationTip>>> {
  signal.throwIfAborted();
  checkNodeRuntimes();
  const extension = import.meta.url.endsWith(".ts") ? "ts" : "js";
  const script = `
    import childProcess from 'node:child_process';
    import { syncBuiltinESMExports } from 'node:module';
    const shells = new Set();
    const candidateMode = ${candidate !== undefined};
    let cancelled = false;
    const spawn = childProcess.spawn;
    childProcess.spawn = (...args) => {
      // Preserve the owning daemon's census identity across this implementation subprocess.
      if (args[2]?.env && !candidateMode) args[2] = { ...args[2], env: { ...args[2].env, ${JSON.stringify(SUITE_PARENT_ENV)}: ${JSON.stringify(String(process.pid))} } };
      const child = spawn(...args);
      if (child.pid && args[2]?.detached) shells.add(child.pid);
      child.once('close', () => {
        if (candidateMode && child.pid && args[2]?.detached) {
          try { process.kill(-child.pid, 0); return; }
          catch (error) { if (error.code !== 'ESRCH') return; }
        }
        shells.delete(child.pid);
      });
      return child;
    };
    syncBuiltinESMExports();
    const stop = () => {
      if (cancelled) return;
      cancelled = true;
      for (const pid of shells) {
        try { process.kill(-pid, 'SIGKILL'); }
        catch (error) { if (error.code !== 'ESRCH') { console.error(error); process.exit(1); } }
      }
      // Reap the shell pipes before exiting; no verifier continuation may start another gate.
      childProcess.spawn = () => { throw new Error('tip verify cancelled'); };
      syncBuiltinESMExports();
      const limit = Date.now() + 1000;
      const reaped = () => {
        if (candidateMode) for (const pid of shells) {
          try { process.kill(-pid, 0); }
          catch (error) { if (error.code === 'ESRCH') shells.delete(pid); }
        }
        if (!shells.size || (candidateMode && Date.now() >= limit)) process.exit(143);
        setTimeout(reaped, 10);
      };
      reaped();
    };
    process.on('SIGTERM', stop);
    if (candidateMode) process.once('disconnect', stop);
    const { verifyIntegrationTip } = await import(${JSON.stringify(new URL(`./merge.${extension}`, import.meta.url).href)});
    const { runWithVerificationBudget, withPlainShell } = await import(${JSON.stringify(new URL(`./git.${extension}`, import.meta.url).href)});
    const { runWithCommandLease } = await import(${JSON.stringify(new URL(`./lease.${extension}`, import.meta.url).href)});
    let sequence = 0;
    const grants = new Map();
    const commandCapacities = new Map();
    process.on('message', (message) => {
      if (message.type === 'lease-grant' || message.type === 'witness-response' || message.type === 'runtime-response') {
        grants.get(message.id)?.(message); grants.delete(message.id);
      }
    });
    const lease = async (command, execute) => {
      const id = ++sequence;
      const grant = new Promise(resolve => grants.set(id, resolve));
      process.send({ type: 'lease-acquire', id, command });
      const { capacity, token, error } = await grant;
      if (error) throw new Error(error);
      commandCapacities.set(command, capacity);
      try { return await runWithVerificationBudget(capacity, () => execute(token)); }
      finally { process.send({ type: 'lease-release', id }); }
    };
    let input = ''; for await (const chunk of process.stdin) input += chunk;
    const { intWt, commands, runDir, baseline, capacity, evidence, deferVerdicts, candidate, runtimes, plainShell } = JSON.parse(input);
    const request = async (type, fields) => {
      const id = ++sequence;
      const grant = new Promise(resolve => grants.set(id, resolve));
      process.send({ type, id, ...fields });
      const response = await grant;
      if (response.error) throw new Error(response.error);
      return response;
    };
    const checkRuntime = runtimes ? async launchFailed => { await request('runtime-check', { launchFailed }); } : undefined;
    const inputs = invocation => {
      const { GIT_NO_REPLACE_OBJECTS, TICKMARKR_TEST_REPORT, TICKMARKR_TEST_NONCE } = invocation.env;
      return { ...invocation, env: { GIT_NO_REPLACE_OBJECTS, TICKMARKR_TEST_REPORT, TICKMARKR_TEST_NONCE } };
    };
    try {
      if (candidate) {
        const { candidateCheckoutWitness } = await import(${JSON.stringify(import.meta.url)});
        const checkout = candidateCheckoutWitness(intWt, candidate.rawS, candidate.state);
        evidence.invocationHook = {
          closeKey: candidate.closeKey, jobKey: candidate.jobKey, requireQuiescence: true,
          async authorize(invocation) {
            checkout.check();
            return (await request('witness-open', { invocation: inputs(invocation) })).witness;
          },
          checkOpening() { checkout.check(); },
          releaseGroup(pid) { shells.delete(pid); },
          async checkClosing(invocation, witness, measured) {
            checkout.check();
            await request('witness-close', { invocation: inputs(invocation), witness, measured });
          },
        };
      }
      const proceed = candidate ? async row => (await request('witness-proceed', { row })).proceed : undefined;
      const { withNodeRuntimeObservations } = await import(${JSON.stringify(new URL(`./node-runtime.${extension}`, import.meta.url).href)});
      const battery = () => runWithVerificationBudget(capacity, () => runWithCommandLease(lease, () =>
        verifyIntegrationTip(intWt, commands, runDir, baseline, evidence, { deferVerdicts, candidate: Boolean(candidate), proceed, checkRuntime })));
      const verify = () => plainShell ? withPlainShell(battery) : battery();
      const result = await (runtimes ? withNodeRuntimeObservations(verify, { seed: { cwd: intWt, runtimes } }) : verify());
      if (!cancelled) process.stdout.write(JSON.stringify(candidate ? result : result.map(row => ({ ...row, capacity: [...commandCapacities].reverse().find(([command]) => command === row.cmd || command.startsWith(row.cmd + " "))?.[1] ?? capacity }))));
    } catch (error) { if (!cancelled) throw error; }
    finally {
      if (candidate) process.off('disconnect', stop);
      if (candidate && !cancelled) for (const pid of shells) {
        try { process.kill(-pid, 'SIGKILL'); }
        catch (error) { if (error.code !== 'ESRCH') throw error; }
      }
      if (process.connected) process.disconnect();
    }
  `;
  const env = commandLeaseEnvironment(candidate ? { ...process.env, GIT_NO_REPLACE_OBJECTS: "1" } : process.env);
  // A token inherited from the launching process does not reserve this candidate's scheduler.
  // Keep an active caller reservation when forwarding the child's acquisition request.
  const inheritedToken = process.env[COMMAND_LEASE_TOKEN_ENV];
  const inheritedCommandLease = candidate !== undefined && Boolean(inheritedToken)
    && env[COMMAND_LEASE_TOKEN_ENV] === inheritedToken;
  const reserveCommand = inheritedCommandLease ? withFreshCommandLease : withCommandLease;
  if (inheritedCommandLease) delete env[COMMAND_LEASE_TOKEN_ENV];
  const runtimes = monitorsNodeRuntimes() ? readNodeRuntimes(intWt) : undefined;
  const child = spawn(process.execPath, [
    ...(extension === "ts" ? ["--import", createRequire(import.meta.url).resolve("tsx")] : []),
    "--input-type=module", "-e", script,
  ], { env, stdio: ["pipe", "pipe", "pipe", "ipc"], detached: true });
  const releases = new Map<number, () => void>();
  const leases = new Set<Promise<unknown>>();
  let closed = false;
  const reply = (message: object) => { if (!closed && child.connected) child.send(message, () => {}); };
  child.on("message", (message: { type: string; id: number; command: string; invocation: CandidateInvocation; witness: string; measured?: GateInvocationClose; row: TipVerifyResult; launchFailed?: boolean }) => {
    if (message.type === "runtime-check") {
      try {
        checkNodeRuntimes(message.launchFailed === true);
        reply({ type: "runtime-response", id: message.id });
      } catch (error) {
        reply({ type: "runtime-response", id: message.id, error: String(error) });
      }
      return;
    }
    if (candidate && ["witness-open", "witness-close", "witness-proceed"].includes(message.type)) {
      const exchange = async () => {
        try {
          signal.throwIfAborted();
          let witness: string | undefined;
          let proceed: boolean | undefined;
          if (message.type === "witness-open") witness = await candidate.authorize(message.invocation);
          else if (message.type === "witness-close") await candidate.close(message.invocation, message.witness, message.measured);
          else proceed = candidate.proceed(message.row);
          reply({ type: "witness-response", id: message.id, witness, proceed });
        } catch (error) {
          reply({ type: "witness-response", id: message.id, error: String(error) });
        }
      };
      void exchange();
      return;
    }
    if (message.type === "lease-release") { releases.get(message.id)?.(); releases.delete(message.id); }
    if (message.type !== "lease-acquire") return;
    const held = reserveCommand(message.command, async () => {
      if (closed || signal.aborted) return;
      const released = new Promise<void>((resolve) => releases.set(message.id, resolve));
      reply({ type: "lease-grant", id: message.id, capacity: resolvedCapacity(), token: currentCommandLeaseToken() });
      await released;
    });
    leases.add(held);
    void held.catch(error => {
      if (candidate || error instanceof RuntimeChangedError) reply({ type: "lease-grant", id: message.id, error: String(error) });
    }).finally(() => leases.delete(held));
  });
  let output = "";
  let errors = "";
  child.stdout!.on("data", (chunk) => { output += chunk; });
  child.stderr!.on("data", (chunk) => { errors += chunk; });
  const cancel = () => { child.kill("SIGTERM"); };
  let launchError: Error | undefined;
  const finished = new Promise<void>((resolve, reject) => {
    child.once("error", error => { launchError = error; });
    child.once("close", (code) => {
      closed = true;
      for (const release of releases.values()) release();
      releases.clear();
      if (launchError) reject(launchError);
      else if (signal.aborted && (code === 143 || code === null)) reject(signal.reason);
      else if (code !== 0) reject(new Error(`tip verifier exited ${code}: ${errors}`));
      else resolve();
    });
  });
  signal.addEventListener("abort", cancel, { once: true });
  child.stdin!.on("error", () => { /* exit/abort is reported by finished */ });
  child.stdin!.end(JSON.stringify({ intWt, commands, runDir, baseline, capacity: resolvedCapacity(), evidence, deferVerdicts, candidate: candidate?.input, runtimes, plainShell: inPlainShell() }));
  try {
    if (signal.aborted) cancel();
    await finished;
    if (candidate) signal.throwIfAborted();
    checkNodeRuntimes();
    return JSON.parse(output);
  } catch (error) {
    checkNodeRuntimes(childCouldNotStart(error));
    throw error;
  } finally {
    signal.removeEventListener("abort", cancel);
    await Promise.allSettled(leases);
  }
}

/** C: a fresh detached checkout of `expected` whose HEAD reflog is established and validated before the battery. */
export async function openVerificationCheckout(repo: string, expected: string, created: (dir: string) => void, candidateSignal?: AbortSignal, installSignal = candidateSignal):
Promise<{ ok: true; dir: string; h0: string[] } | { ok: false; leg: "setup" | "witness"; details: string; infra?: true }> {
  const parent = join(tickmarkrDir(repo), WORKTREES_DIR);
  requireDiskSpace(parent, "verify");
  const prefix = candidateSignal ? "candidate-verify-" : "tip-verify-";
  mkdirSync(parent, { recursive: true });
  // A killed daemon never reaches the caller's finally; sweep checkouts whose owner is dead.
  for (const entry of readdirSync(parent)) {
    candidateSignal?.throwIfAborted();
    const owner = entry.startsWith(prefix) && /^(\d+)-\w{6}$/.exec(entry.slice(prefix.length))?.[1];
    const stale = join(parent, entry);
    if (!owner || scratchRefusal(repo, stale, candidateSignal ? "candidate-verify" : "tip-verify", Number(owner))) continue;
    try { await removeWorktree(repo, stale, { registeredOnly: true }); }
    catch (error) {
      // queue row 283: a permission loss on a dead owner's checkout (macOS folder access) skips that entry; it never
      // blocks this checkout, which takes a fresh name, and the next sweep retries it. Any other failure stays fatal.
      if (!tipCleanupPermissionDenied(error, stale)) throw error;
    }
  }
  candidateSignal?.throwIfAborted();
  const dir = mkdtempSync(join(parent, `${prefix}${process.pid}-`));
  created(dir);
  const add = () => addDetachedWorktree(repo, dir, expected, undefined, { logHead: true, ...(candidateSignal ? { signal: candidateSignal } : {}) });
  const added = await (candidateSignal ? withoutGitReplacements(add) : add());
  candidateSignal?.throwIfAborted();
  if (added.code !== 0) return { ok: false, leg: "setup", infra: true, details: `verification checkout setup failed (add: ${(added.stderr || added.stdout).trim()})` };
  markScratch(repo, dir, candidateSignal ? "candidate-verify" : "tip-verify", expected);
  const provided = await provide(repo, dir, installerOf(repo, undefined, installSignal));
  installSignal?.throwIfAborted();
  if (!provided.ok) return { ok: false, leg: "setup", infra: true, details: `verification checkout setup failed (packages: ${provided.error})` };
  const h0 = await (candidateSignal ? withoutGitReplacements(() => reflogWitness(dir, "HEAD")) : reflogWitness(dir, "HEAD"));
  if (h0.code !== 0 || h0.lines[0] !== expected) {
    const why = h0.code !== 0 ? `exit ${h0.code}` : h0.lines.length === 0 ? "no reflog" : `newest is ${short(h0.lines[0])}`;
    return { ok: false, leg: "witness", details: `verification checkout witness unavailable: ${why}` };
  }
  return { ok: true, dir, h0: h0.lines };
}

/** K: C's HEAD still detached at `expected` under the same reflog, and its index and tracked files equal expected's tree. */
export async function checkoutChange(dir: string, expected: string, h0: string[]): Promise<string | undefined> {
  if ((await shGit("git symbolic-ref -q HEAD", dir)).code !== 1) return "HEAD symbolic";
  const head = await shGit("git rev-parse HEAD", dir);
  if (head.code !== 0 || head.stdout.trim() !== expected) return `HEAD moved to ${short(head.code === 0 ? head.stdout.trim() : undefined)}`;
  const witness = await reflogWitness(dir, "HEAD");
  if (witness.code !== 0 || witness.lines.join("\n") !== h0.join("\n")) return "HEAD reflog changed";
  const status = await shGit("git status --porcelain=v1 --untracked-files=no --ignore-submodules=none", dir);
  if (status.code !== 0 || status.stdout.trim() !== "") return `tracked content: ${(status.stdout || status.stderr).trimEnd() || `exit ${status.code}`}`;
  return undefined;
}

export async function closeVerificationCheckout(repo: string, checkout: string, journal: Journal): Promise<boolean> {
  try { await removeWorktree(repo, checkout); return false; }
  catch (error) {
    if (!tipCleanupPermissionDenied(error, checkout)) throw error;
    journal.append("tip-verify-cancelled", undefined, { reason: "cleanup-permission", checkout, details: error.message });
    return true;
  }
}

/** Only this checkout's cleanup: dropWorktree reports each failed rm/prune step, separated by "; ". */
function tipCleanupPermissionDenied(error: unknown, checkout: string): error is Error {
  if (!(error instanceof Error) || !error.message.startsWith(`cleanup of ${checkout} through `)) return false;
  const marker = " failed: ";
  const start = error.message.indexOf(marker);
  if (start < 0) return false;
  const steps = error.message.slice(start + marker.length).split(/; (?=git worktree prune(?: \(|:))/u);
  return steps.every(step => {
    const command = step.startsWith(`rm -rf ${shq(checkout)}`) ? `rm -rf ${shq(checkout)}` : "git worktree prune";
    if (!step.startsWith(command)) return false;
    const diagnostic = /^(?: \(-?\d+\))?: ([\s\S]*)$/u.exec(step.slice(command.length))?.[1];
    return diagnostic !== undefined && /Operation not permitted|Permission denied|EPERM|EACCES/u.test(diagnostic);
  });
}


export const EXACT_CANDIDATE_WITNESS = "tickmarkr.raw-tree-exact-entries/v1";
export const sha256 = (bytes: Buffer | string): string => createHash("sha256").update(bytes).digest("hex");

function nulRecords(bytes: Buffer): Buffer[] {
  const records: Buffer[] = [];
  let start = 0;
  for (let end = bytes.indexOf(0); end !== -1; end = bytes.indexOf(0, start)) {
    records.push(bytes.subarray(start, end));
    start = end + 1;
  }
  if (start !== bytes.length) throw new Error("unterminated raw Git record");
  return records;
}

export function regularBytes(path: string): Buffer {
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    if (!fstatSync(fd).isFile()) throw new Error(`not a regular file: ${path}`);
    return readFileSync(fd);
  } finally { closeSync(fd); }
}

export interface CandidateCheckoutState {
  gitdir: string;
  reflog: string;
  index: string;
  dependencyTarget?: string;
}

export interface CandidateCheckoutWitness {
  state: CandidateCheckoutState;
  check(): void;
}

/** Check HEAD and the actual directory entries before trusting any name lookup. Git status and the
 * index stat cache cannot distinguish an omitted entry from a filesystem alias. */
export function candidateCheckoutWitness(dir: string, rawS: string, opening?: CandidateCheckoutState): CandidateCheckoutWitness {
  if (!/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(rawS)) throw new Error("candidate S must be a full raw object id");
  const root = realpathSync(dir);
  const gitdir = checkedAuthority(root)?.gitdir;
  if (!gitdir || (opening && gitdir !== opening.gitdir)) throw new Error("candidate checkout has no matching Git directory");
  const index = join(gitdir, "index");
  const log = join(gitdir, "logs", "HEAD");
  // One link that a task put there, or all those of the folder.
  const provisioned = (): string | undefined => {
    const links = provisionedLinks(root), one = links.get(join(root, "node_modules"));
    return links.size === 1 && one ? one : links.size ? `${links.size} links ${sha256(Buffer.from(JSON.stringify([...links])))}` : undefined;
  };
  const dependencyTarget = provisioned();
  const head = () => {
    if (!lstatSync(dir).isDirectory() || realpathSync(dir) !== root || checkedAuthority(root)?.gitdir !== gitdir
      || !regularBytes(join(gitdir, "HEAD")).equals(Buffer.from(rawS + "\n"))) {
      throw new Error("candidate checkout no longer has detached HEAD at raw S");
    }
  };
  head();
  const reflog = regularBytes(log);
  if (reflog.toString().trimEnd().split("\n").at(-1)?.split(" ")[1] !== rawS) {
    throw new Error("candidate HEAD reflog does not establish raw S");
  }
  const state = opening ?? { gitdir, reflog: sha256(reflog), index: sha256(regularBytes(index)), dependencyTarget };

  if (rawGitBytes(root, ["cat-file", "-t", rawS]).toString() !== "commit\n") throw new Error("candidate S is not a raw commit");
  const leaves: Buffer[] = [];
  const tree = nulRecords(rawGitBytes(root, ["ls-tree", "-r", "-t", "-z", "--full-tree", rawS])).map(record => {
    const tab = record.indexOf(9);
    const [mode, type, oid] = record.subarray(0, tab).toString("ascii").split(" ");
    const name = record.subarray(tab + 1);
    const path = name.toString("utf8");
    if (tab < 0 || !Buffer.from(path).equals(name)
      || path.split("/").some(part => !part || part === "." || part === ".." || part.toLowerCase() === ".git")
      || !oid || !/^[a-f0-9]+$/.test(oid) || oid.length !== rawS.length) {
      throw new Error("candidate tree has an unrepresentable tracked name or object");
    }
    if (type === "blob" && (mode === "100644" || mode === "100755" || mode === "120000")) {
      leaves.push(Buffer.concat([Buffer.from(`${mode} ${oid} 0\t`), name, Buffer.from([0])]));
    } else if (type === "commit" && mode === "160000") {
      leaves.push(Buffer.concat([Buffer.from(`${mode} ${oid} 0\t`), name, Buffer.from([0])])); // a submodule
    } else if (type !== "tree" || mode !== "040000") {
      throw new Error(`candidate tree has an unsupported tracked entry: ${path}`);
    }
    return { mode, oid, path };
  });
  const expectedIndex = Buffer.concat(leaves);

  const check = () => {
    head();
    if (sha256(regularBytes(log)) !== state.reflog) throw new Error("candidate HEAD reflog changed");
    if (sha256(regularBytes(index)) !== state.index) throw new Error("candidate index changed");
    if (!rawGitBytes(root, ["ls-files", "--stage", "-z"]).equals(expectedIndex)) {
      throw new Error("candidate index differs from raw S");
    }
    const entries = new Map<string, Set<string>>();
    const readDirectory = (path: string) => {
      entries.set(path, new Set(readdirSync(join(root, path), { encoding: "buffer" }).map(name => name.toString("hex"))));
    };
    readDirectory("");
    for (const { mode, oid, path } of tree) {
      const separator = path.lastIndexOf("/");
      const parent = separator === -1 ? "" : path.slice(0, separator);
      const name = path.slice(separator + 1);
      if (!entries.get(parent)?.has(Buffer.from(name).toString("hex"))) {
        throw new Error(`candidate checkout is missing exact tracked entry: ${path}`);
      }
      const file = join(root, path);
      const stat = lstatSync(file);
      if (mode === "040000") {
        if (!stat.isDirectory()) throw new Error(`candidate tracked parent is not a real directory: ${path}`);
        readDirectory(path);
        continue;
      }
      if (mode === "160000") {
        if (!stat.isDirectory()) throw new Error(`candidate submodule is not a real directory: ${path}`);
        continue;
      }
      const typeAndModeMatch = mode === "120000" ? stat.isSymbolicLink()
        : stat.isFile() && (mode === "100755" ? Boolean(stat.mode & 0o100) : !(stat.mode & 0o111));
      if (!typeAndModeMatch) {
        throw new Error(`candidate tracked type or mode changed: ${path}`);
      }
      const bytes = mode === "120000" ? readlinkSync(file, { encoding: "buffer" }) : regularBytes(file);
      const actual = createHash(rawS.length === 40 ? "sha1" : "sha256")
        .update(`blob ${bytes.length}\0`).update(bytes).digest("hex");
      if (actual !== oid) throw new Error(`candidate tracked bytes changed: ${path}`);
    }
    if (state.dependencyTarget !== undefined && provisioned() !== state.dependencyTarget) {
      throw new Error("candidate dependency link changed");
    }
    const refusal = dependencyLinkRefusal(root);
    if (refusal) throw new Error(refusal);
  };
  check();
  return { state, check };
}
