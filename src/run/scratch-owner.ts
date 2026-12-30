import { createHash } from "node:crypto";
import { tmpdir } from "node:os";
import { closeSync, constants, fstatSync, lstatSync, openSync, readdirSync, readFileSync, readlinkSync, readSync, realpathSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { qualifiedId } from "../board/host.js";
import { checkoutIncarnation, gitSync, isGiven, rawGitBytes } from "./git.js";
import { trustedCommonDir } from "./git-trust.js";
import { readHostIdentity } from "./host-identity.js";
import { isGivenCopy, isGivenModule } from "./local-files.js";
import { isPidLive, localReader } from "./lock.js";

export type ScratchKind = "baseline-recapture" | "focused-checkout" | "tip-verify" | "candidate-verify" | "verify-base";
const OWNER = "tickmarkr-scratch.json";

/** Never follow an owner symlink or block on a pipe left under the expected name. */
function smallFile(path: string): string {
  const fd = openSync(path, constants.O_RDONLY | constants.O_NONBLOCK | constants.O_NOFOLLOW);
  try {
    const st = fstatSync(fd);
    if (!st.isFile() || st.size > 32_768) throw new Error("invalid checkout metadata");
    return readFileSync(fd, "utf8");
  } finally { closeSync(fd); }
}

/** A worktree's private Git directory survives a crash and goes away with
 * the checkout. A marker inside the checked-out tree could come from Git. */
export function checkoutAdmin(repo: string, dir: string): string {
  if (!lstatSync(dir).isDirectory()) throw new Error("expected a checkout directory");
  const root = realpathSync(dir);
  const link = join(root, ".git");
  const match = /^gitdir: (.+)\n?$/.exec(smallFile(link));
  if (!match) throw new Error("missing linked checkout registration");
  const admin = resolve(root, match[1]!);
  const store = trustedCommonDir(repo);
  if (dirname(admin) !== join(store, "worktrees") || realpathSync(admin) !== admin
    || resolve(admin, smallFile(join(admin, "gitdir")).trimEnd()) !== link
    || resolve(admin, smallFile(join(admin, "commondir")).trimEnd()) !== store
    || trustedCommonDir(dir) !== store) throw new Error("checkout registration changed");
  return admin;
}

export function markScratch(repo: string, dir: string, kind: ScratchKind, head: string,
  owner = { pid: process.pid, host: readHostIdentity().id }): void {
  const admin = checkoutAdmin(repo, dir);
  writeFileSync(join(admin, OWNER), JSON.stringify({
    version: 1, repo: realpathSync(repo), checkout: checkoutIncarnation(dir), kind,
    pid: owner.pid, host: owner.host, head,
  }), { flag: "wx", mode: 0o600 });
}

export function readOnlyGit(dir: string, ...args: string[]): string {
  const env: NodeJS.ProcessEnv = { ...process.env, GIT_NO_REPLACE_OBJECTS: "1", GIT_NO_LAZY_FETCH: "1" };
  for (const key of ["GIT_DIR", "GIT_COMMON_DIR", "GIT_WORK_TREE", "GIT_INDEX_FILE", "GIT_PREFIX"]) delete env[key];
  const result = gitSync(dir, ["--no-optional-locks", "-c", "core.fsmonitor=false", ...args], { env });
  if (result.status !== 0 || result.error) throw new Error(result.stderr || "could not read checkout state");
  return result.stdout;
}

/** The installed packages that the harness gave this folder of the checkout, and nothing else. */
const given = (repo: string, dir: string, folder: string): boolean => { try { return isGiven(repo, dir, folder); } catch { return false; } };

/** Git status includes ignored files. Only the harness's dependency links and
 * its copies of the main checkout's ignored files are disposable. A link target
 * is never traversed or counted. */
export function checkoutChanges(repo: string, dir: string): string[] {
  const status = readOnlyGit(dir, "status", "--porcelain=v1", "-z", "--untracked-files=all", "--ignored=matching");
  const rows: string[] = [];
  const fields = status.split("\0");
  for (let i = 0; i < fields.length; ++i) {
    const row = fields[i]!;
    if (!row) continue;
    const [, modules] = /^(?:!!|\?\?) ((?:.+\/)?node_modules)\/?$/.exec(row) ?? [];
    if (modules !== undefined && given(repo, dir, modules.slice(0, -"/node_modules".length))) continue;
    if (row.startsWith("!! ") && isGivenCopy(dir, row.slice(3))) continue;
    rows.push(row);
    if (/[RC]/.test(row.slice(0, 2))) ++i;
  }
  return rows;
}

export function scratchRefusal(repo: string, dir: string, kind: ScratchKind, namedPid?: number): string | undefined {
  try {
    const admin = checkoutAdmin(repo, dir);
    const owner = JSON.parse(smallFile(join(admin, OWNER)));
    const reader = localReader();
    if (owner.version !== 1 || owner.kind !== kind || owner.repo !== realpathSync(repo)
      || !owner.checkout || owner.checkout !== checkoutIncarnation(dir)
      || !Number.isSafeInteger(owner.pid) || owner.pid <= 0 || owner.pid > 0x7fffffff
      || (namedPid !== undefined && owner.pid !== namedPid)
      || reader.state !== "identified" || qualifiedId(owner.host) !== reader.id) return "ownership unverified";
    if (isPidLive(owner.pid)) return "owner is live";
    if (!/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(owner.head)
      || smallFile(join(admin, "HEAD")).trimEnd() !== owner.head
      || readOnlyGit(dir, "rev-parse", "--verify", "HEAD").trim() !== owner.head) return "checkout HEAD changed";
    // Gates build inside these checkouts, so ignored output is theirs. Anything else unexpected is kept.
    const rows = checkoutChanges(repo, dir);
    const ignored = rows.filter(row => row.startsWith("!! "));
    if (rows.length > ignored.length) return "unpreserved checkout changes";
    if (lstatSync(join(admin, "locked"), { throwIfNoEntry: false })) return "Git worktree locked";
    assertStoredFiles(repo, dir, owner.head, owner.head, new Set(ignored.map(row => row.slice(3))));
  } catch { return "missing or unreadable ownership evidence"; }
}

// GATE-FIX-4 defect 1 (false-RED on macOS): os.tmpdir() returns /var/folders/…, a symlink into
// /private/var — so a baseline captured under the repo path and a head battery run under the tmp
// path disagree on every path-bearing fingerprint, and verify reds a green diff. graph.ts's
// saveGraph carries the standing precedent ("never os.tmpdir()" — rename(2) atomicity there, path
// identity here): tmpdir is fine for verify's disposable state, but only through realpathSync so
// every path verify hands to gates is already canonical. Exported for the unit test that pins the
// realpath (CI cannot rely on the macOS symlink).
export function verifyStateDir(cwd: string): string {
  return join(realpathSync(tmpdir()), "tickmarkr-verify", createHash("sha256").update(cwd).digest("hex").slice(0, 12));
}

/** Status alone misses assume-unchanged entries, sparse/ignored content,
 * nested gitlinks and filters that normalize user edits. Compare the real
 * files and the separate index to immutable objects before removal. */
export function assertStoredFiles(repo: string, dir: string, working: string, index: string, ignored: ReadonlySet<string> = new Set()): void {
  const changed = () => new Error("checkout bytes are not completely preserved");
  const entries = (ref: string) => {
    const bytes = rawGitBytes(dir, ["ls-tree", "-r", "-z", ref]);
    const text = bytes.toString();
    if (!Buffer.from(text).equals(bytes)) throw changed();
    const map = new Map<string, string>();
    for (const row of text.split("\0").filter(Boolean)) {
      const match = /^(?:(?:100644|100755|120000) blob|160000 commit) (?:[a-f0-9]{40}|[a-f0-9]{64})\t.+$/s.test(row) ? /^(\d+) \w+ (\w+)\t(.+)$/s.exec(row) : null;
      if (!match) throw changed();
      map.set(match[3]!, match[1] + " " + match[2]);
    }
    return map;
  };
  const tree = entries(working);
  const staged = index === working ? tree : entries(index);
  const expect = Buffer.from([...staged].map(([path, blob]) => `${blob} 0\t${path}\0`).join(""));
  if (!expect.equals(rawGitBytes(dir, ["ls-files", "--stage", "-z"]))) throw changed();

  const buf = Buffer.allocUnsafe(64 * 1024);
  const scan = (parent: string): void => {
    for (const name of readdirSync(join(dir, parent))) {
      const path = parent ? parent + "/" + name : name;
      if (path === ".git") continue;
      const file = join(dir, path);
      const stat = lstatSync(file);
      if (ignored.has(stat.isDirectory() ? path + "/" : path)) continue;
      const blob = tree.get(path);
      if (name === "node_modules" && !blob && given(repo, dir, parent)) continue;
      // Git says nothing of the files in the folder of a submodule.
      if (blob?.startsWith("160000 ") && stat.isDirectory() && isGivenModule(repo, dir, path, gitSync)) { tree.delete(path); continue; }
      if (!blob && isGivenCopy(dir, path)) continue;
      if (stat.isDirectory()) { scan(path); continue; }
      if (!blob) throw changed();
      const [mode, oid] = blob.split(" ");
      const hash = createHash(oid!.length === 40 ? "sha1" : "sha256");
      if (stat.isSymbolicLink() && mode === "120000") {
        const bytes = readlinkSync(file, { encoding: "buffer" });
        hash.update(`blob ${bytes.length}\0`).update(bytes);
      } else if (stat.isFile() && mode === (stat.mode & 0o100 ? "100755" : "100644")) {
        const fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
        try {
          const actual = fstatSync(fd);
          if (!actual.isFile() || actual.ino !== stat.ino || actual.dev !== stat.dev) throw changed();
          hash.update(`blob ${actual.size}\0`);
          for (let n; (n = readSync(fd, buf)) > 0;) hash.update(buf.subarray(0, n));
        } finally { closeSync(fd); }
      } else throw changed();
      if (hash.digest("hex") !== oid) throw changed();
      tree.delete(path);
    }
  };
  scan("");
  if (tree.size) throw changed();
}
