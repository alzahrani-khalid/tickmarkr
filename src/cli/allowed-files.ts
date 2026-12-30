import { gitSync } from "../run/git.js";
import { readFilesValue } from "./files-flag.js";

/** v3.1.0: `--files src` and `--files src,tests` mean what they say. As a glob, `src` covers no file in that folder, and each change in it was red. */
export function allowedFiles(given: readonly string[], cwd: string, commits: readonly string[]): string[] {
  const kind = (path: string): string | undefined => commits.map((commit) => gitSync(cwd, ["cat-file", "-t", `${commit}:${path}`]).stdout.trim()).find(Boolean);
  const one = (value: string): string[] => {
    const path = value.trim().replace(/^(?:\.\/)+/, "").replace(/\/+$/, "");
    if (path === "" || path === ".") return value.trim() ? ["**"] : [];
    const is = kind(path);
    return is === "tree" ? [`${path}/**`] : is ? [path] : value.includes(",") ? readFilesValue(value).flatMap((part) => part === value ? [part] : one(part.trim())) : [value];
  };
  return given.flatMap(one);
}
