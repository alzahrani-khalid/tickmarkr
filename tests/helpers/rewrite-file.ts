import { statSync, writeFileSync } from "node:fs";

/**
 * Write a file again, at another time than its last write. Linux gives two writes within one tick of its clock the same time, and a
 * reader that goes by a file's time and size cannot tell a rewrite of the same size from no write at all.
 */
export function rewriteFile(path: string, text: string | Buffer): void {
  const time = (): bigint => statSync(path, { bigint: true }).mtimeNs, before = time();
  do writeFileSync(path, text); while (time() === before);
}
