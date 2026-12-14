import { randomUUID } from "node:crypto";
import {
  closeSync, constants, fstatSync, linkSync, lstatSync, mkdirSync, openSync, readFileSync,
  readlinkSync, readSync, statfsSync, unlinkSync, writeFileSync, type Stats,
} from "node:fs";
import { hostname } from "node:os";
import { dirname, join } from "node:path";

export interface HostIdentity {
  id: string | null;
  name: string;
}

const TMPFS_MAGIC = 0x01021994;
const PROC_SUPER_MAGIC = 0x9fa0;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

function hasCode(error: unknown, code: string): boolean {
  return (error as NodeJS.ErrnoException).code === code;
}

// A root-owned sticky directory can safely contain a UID-owned child. All
// earlier ancestors must be root-owned and writable only by root.
function trustedDirectory(path: string, sticky = false): Stats {
  const parent = dirname(path);
  if (parent !== path) trustedDirectory(parent);
  const stat = lstatSync(path);
  if (!stat.isDirectory() || stat.uid !== 0
    || ((stat.mode & 0o022) !== 0 && !(sticky && (stat.mode & 0o1000)))) {
    throw new Error("untrusted host identity ancestor");
  }
  return stat;
}

function privateDirectory(path: string, uid: number) {
  const stat = lstatSync(path);
  if (!stat.isDirectory() || stat.uid !== uid || (stat.mode & 0o777) !== 0o700) {
    throw new Error("untrusted host identity directory");
  }
  return stat;
}

interface Store {
  path: string;
  dev: number;
}

function uidDirectory(parent: string, uid: number, create: boolean): Store {
  const path = join(parent, `tickmarkr-${uid}`);
  if (create) {
    try { mkdirSync(path, { mode: 0o700 }); }
    catch (error) { if (!hasCode(error, "EEXIST")) throw error; }
  }
  return { path, dev: privateDirectory(path, uid).dev };
}

function linuxStore(uid: number, create: boolean): Store {
  const runtime = `/run/user/${uid}`;
  let dev: number;
  try {
    trustedDirectory(dirname(runtime));
    dev = privateDirectory(runtime, uid).dev;
  } catch (error) {
    if (!hasCode(error, "ENOENT")) throw error;
    trustedDirectory("/dev/shm", true);
    if (statfsSync("/dev/shm").type !== TMPFS_MAGIC) throw new Error("expected tmpfs");
    const fallback = uidDirectory("/dev/shm", uid, create);
    if (statfsSync(fallback.path).type !== TMPFS_MAGIC) throw new Error("expected tmpfs");
    return fallback;
  }
  if (statfsSync(runtime).type !== TMPFS_MAGIC) throw new Error("expected tmpfs");
  return { path: runtime, dev };
}

function darwinStore(uid: number, create: boolean): Store {
  const temp = "/private/var/tmp";
  const dataDevice = trustedDirectory("/private/var/db").dev;
  if (trustedDirectory(temp, true).dev !== dataDevice) throw new Error("expected the system Data volume");
  const store = uidDirectory(temp, uid, create);
  if (store.dev !== dataDevice) throw new Error("expected the system Data volume");
  return store;
}

function linuxQualifier(): string {
  const bootPath = "/proc/sys/kernel/random/boot_id";
  const namespacePath = "/proc/self/ns/pid";
  trustedDirectory(dirname(bootPath));
  if (statfsSync(bootPath).type !== PROC_SUPER_MAGIC
    || statfsSync(dirname(namespacePath)).type !== PROC_SUPER_MAGIC) throw new Error("expected procfs");
  const fd = openSync(bootPath, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  let boot: string;
  try { boot = readFileSync(fd, "utf8").trim(); }
  finally { closeSync(fd); }
  const namespace = /^pid:\[([1-9][0-9]*)\]$/.exec(readlinkSync(namespacePath));
  if (!UUID.test(boot) || !namespace) throw new Error("unverifiable Linux identity");
  return `linux:${boot.toLowerCase()}:${namespace[1]}:`;
}

function readUuid(path: string, uid: number, dev: number): string {
  const before = lstatSync(path);
  if (!before.isFile() || before.dev !== dev) throw new Error("expected a regular host identity file");
  const fd = openSync(path, constants.O_RDONLY | constants.O_NONBLOCK | constants.O_NOFOLLOW);
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.dev !== before.dev || stat.ino !== before.ino
      || stat.uid !== uid || (stat.mode & 0o077) !== 0 || stat.size !== 36) {
      throw new Error("untrusted host identity file");
    }
    const bytes = Buffer.alloc(37);
    const length = readSync(fd, bytes, 0, bytes.length, 0);
    const uuid = bytes.toString("latin1", 0, length);
    if (length !== 36 || !UUID.test(uuid)) throw new Error("invalid host identity UUID");
    return uuid.toLowerCase();
  } finally { closeSync(fd); }
}

function loadUuid(store: Store, uid: number, create: boolean): string {
  const path = join(store.path, "tickmarkr-host-id");
  try { return readUuid(path, uid, store.dev); }
  catch (error) { if (!create || !hasCode(error, "ENOENT")) throw error; }

  const temp = `${path}.${randomUUID()}.tmp`;
  const fd = openSync(temp, "wx", 0o600);
  try {
    writeFileSync(fd, randomUUID());
    try { linkSync(temp, path); }
    catch (error) { if (!hasCode(error, "EEXIST")) throw error; }
  } finally {
    try { closeSync(fd); }
    finally {
      try { unlinkSync(temp); } catch { /* A private staging file does not affect the winner. */ }
    }
  }
  return readUuid(path, uid, store.dev);
}

function sample(create: boolean): HostIdentity {
  const name = hostname();
  try {
    const uid = process.getuid?.();
    if (uid !== undefined && uid === process.geteuid?.()) {
      if (process.platform === "linux") {
        const qualifier = linuxQualifier();
        const store = linuxStore(uid, create);
        return { id: qualifier + loadUuid(store, uid, create), name };
      }
      if (process.platform === "darwin") {
        const store = darwinStore(uid, create);
        return { id: loadUuid(store, uid, create), name };
      }
    }
  } catch { /* An unverifiable identity cannot establish locality. */ }
  return { id: null, name };
}

/** Read the local identity without creating any files or directories. */
export function readHostIdentity(): HostIdentity {
  return sample(false);
}

/** Sample the daemon's host identity, initializing its local UUID if absent. */
export function ensureHostIdentity(): HostIdentity {
  return sample(true);
}
