import { randomUUID } from "node:crypto";
import { closeSync, constants, fstatSync, fsyncSync, linkSync, openSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";

/** Even a dangling symlink is an occupied publication slot. Never wait on a
 * pipe or read a replacement as if it were the previously measured input. */
export function readRunFile(path: string): Buffer {
  const fd = openSync(path, constants.O_RDONLY | constants.O_NONBLOCK | constants.O_NOFOLLOW);
  try {
    if (!fstatSync(fd).isFile()) throw new Error(`expected a regular run file at ${path}`);
    return readFileSync(fd);
  } finally { closeSync(fd); }
}

/** The graph lock serializes publishers. A new file is create-only. A
 * recapture can replace only the exact material the owner retained first. */
export function publishRunFile(path: string, content: Buffer | string, previous?: Buffer): void {
  const staged = `${path}.${randomUUID()}.tmp`;
  const fd = openSync(staged, "wx", 0o600);
  let moved = false;
  try {
    try {
      writeFileSync(fd, content);
      fsyncSync(fd);
    } finally { closeSync(fd); }
    if (previous === undefined) linkSync(staged, path);
    else {
      if (!readRunFile(path).equals(previous)) throw new Error(`run file changed during capture. Kept ${path}. Inspect it before resuming.`);
      renameSync(staged, path);
      moved = true;
    }
    const directory = openSync(dirname(path), "r");
    try { fsyncSync(directory); } finally { closeSync(directory); }
  } finally {
    if (!moved) unlinkSync(staged);
  }
}
