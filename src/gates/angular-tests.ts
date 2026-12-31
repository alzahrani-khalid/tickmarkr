import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

type Target = { builder?: unknown; options?: Settings; configurations?: Record<string, Settings | undefined>; defaultConfiguration?: unknown };
type Settings = { watch?: unknown; karmaConfig?: unknown };
type Project = { architect?: Record<string, Target | undefined>; targets?: Record<string, Target | undefined> };

/** Karma ends after one run when its own settings say so. What a file computes, or takes from another file, is not known. */
function karmaMayEnd(path: string): boolean {
  if (!existsSync(path)) return false;
  const text = readFileSync(path, "utf8");
  return /\b(?:require\(|from\s*)["'`]\.{1,2}\//.test(text) || (/\bsingleRun\b/.test(text) && !/\bsingleRun["']?\s*:\s*false\b/.test(text));
}
/**
 * v3.1.3: whether `ng test` waits for changes. Read in the sources of Angular 12 to 21: with the builder `:karma` it always does, also without a terminal
 * and with `CI`, unless `watch` is false. The builder `:unit-test`, for Vitest, ends without a terminal. `words`: what stands behind `ng test`, and
 * `asked`: what `--watch` says there. False where anything is not known.
 */
export function angularWaits(words: readonly string[], asked: boolean | undefined, folder: string): boolean {
  if (asked !== undefined) return asked;
  try {
    const { projects = {} } = JSON.parse(readFileSync(join(folder, "angular.json"), "utf8")) as { projects?: Record<string, Project | undefined> };
    const option = (name: RegExp): string | undefined => words.flatMap((word, i) => name.test(word.split("=")[0]!) ? [word.includes("=") ? word.slice(word.indexOf("=") + 1) : words[i + 1] ?? ""] : []).at(-1);
    const one = option(/^--project$/) ?? words.find((word, i) => i === 0 && !word.startsWith("-")), named = one === undefined ? Object.values(projects) : Object.hasOwn(projects, one) ? [projects[one]] : [];
    return named.map((project) => (project?.architect ?? project?.targets)?.test).some((target) => {
      if (!target || typeof target.builder !== "string") return false;
      const chosen = (option(/^(?:--configuration|-c)$/) ?? (typeof target.defaultConfiguration === "string" ? target.defaultConfiguration : "")).split(",").filter(Boolean);
      const settings: Settings = Object.assign({}, target.options, ...chosen.map((name) => target.configurations?.[name]));
      if (typeof settings.watch === "boolean") return settings.watch;
      const config = option(/^--karma-?[cC]onfig$/) ?? settings.karmaConfig;
      return target.builder.endsWith(":karma") && !(typeof config === "string" && karmaMayEnd(join(folder, config)));
    });
  } catch { return false; }
}
