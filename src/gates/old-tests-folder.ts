import { existsSync, realpathSync } from "node:fs";
import { dirname, isAbsolute, join, relative, sep } from "node:path";
import { shq } from "../adapters/types.js";
import { namedByScript, namedRunner, needsBuild, runsFile } from "./named-tests.js";
import { packageFolders } from "./package-folders.js";
import { manages, program, withoutAssigns } from "./program-words.js";
import { commandsOf, directCommands, directParts, isVitestTestCommand, reachesVitest, scriptInvocation, shellTokens, testProgram } from "./test-manifest.js";

export interface FolderReplay {
  folder: string;
  command: string;
  vitest: boolean;
  first?: { command: string; words: string[] };
}

const inside = (path: string): boolean => path !== ".." && !path.startsWith(`..${sep}`) && !isAbsolute(path);
export const inTestFolder = (file: string, cwd: string, folder: string): boolean => inside(relative(folder, join(cwd, file)));

/** Recognize direct runners for replay and file selection. A mention in another program’s arguments does not start a runner. */
export function directRunner(line: string, folder: string): "vitest" | ReturnType<typeof namedRunner> {
  const parsed = testProgram(line, folder);
  if (parsed?.shape !== "alone" || /[$`]/.test(line) || directCommands(line).some(({ filed }) => filed)) return undefined;
  const { name, rest, sure } = program(parsed.words);
  const runner = namedRunner(line, folder);
  if (!sure) return undefined;
  if (/^vitest(?:\.mjs)?$/.test(name) || (parsed.words.some((word) => /(?:^|\/)vitest(?:\.mjs)?$/.test(word))
    && isVitestTestCommand(line, folder))) return "vitest";
  if (runner === "node --test" && /^(?:node|tsx)$/.test(name) && rest.includes("--test")) return runner;
  if (runner === "jest" && /^(?:jest(?:\.js)?|react-scripts)$/.test(name)) return runner;
  if (runner === "mocha" && /^(?:_?mocha|ts-mocha)(?:\.js)?$/.test(name)) return runner;
  return undefined;
}

/** Use the package's bin directory first, then any hoisted packages within the checkout. */
function bins(folder: string, root: string): string[] {
  const all: string[] = [];
  for (let dir = realpathSync(folder); inside(relative(root, dir)); dir = dirname(dir)) {
    all.push(join(dir, "node_modules/.bin"));
    if (dir === root) break;
  }
  return all;
}

/** The runner of a single script in a subfolder, or a command to use when replay cannot follow the script. */
export function folderReplay(command: string, cwd: string, followRoot = true): { replay?: FolderReplay; instead?: string } | undefined {
  const parts = directParts(command) ?? [command];
  const last = parts.at(-1)!;
  const direct = directCommands(last), tail = direct.at(-1);
  if (!tail) return undefined;
  const words = withoutAssigns(tail.words);
  if (!manages(words[0] ?? "")) return undefined;
  const prefix = parts.slice(0, -1);
  const dirs = prefix.length || direct.length > 1 ? commandsOf(prefix.length ? prefix.join(" && ") : command, cwd, false, [], true) : [];
  // Only a cd in the outer shell changes where the last command is started.
  const outer = dirs.filter(({ words, through }) => !through.length && words[0] === "cd").at(-1)?.folder ?? cwd;
  const choices = packageFolders(words, outer, true);
  if (outer === cwd && choices === undefined) {
    // The root script can be how the command with the cd was selected.
    const root = followRoot && !prefix.length && direct.length === 1 && !tail.lost && !tail.filed
      ? scriptInvocation(last, cwd) : undefined;
    return root && !root.rest.length && !root.before && !root.after && !root.environment.length && root.body !== last
      ? folderReplay(root.body, cwd, false) : undefined;
  }

  const all = commandsOf(command, cwd, false, [], true);
  const known = new Set(all.flatMap(({ raw, folder }) => {
    const path = relative(cwd, folder), runner = directRunner(raw.join(" "), folder);
    if (!path || !inside(path) || !runner) return [];
    const start = runner === "node --test" ? runner : `npx ${runner}${runner === "vitest" ? " run" : ""}`;
    return [`cd ${/^[\w./-]+$/.test(path) ? path : shq(path)} && ${start}`];
  }));
  const hint = known.size === 1 ? { instead: [...known][0]! } : {};
  if (tail.lost || tail.filed || direct.length !== 1 || /[$`]/.test(last) || choices?.length === 0) return hint;

  const selected = choices?.[0];
  const folder = selected?.folder ?? outer, path = relative(cwd, folder);
  if (!path || !inside(path) || !existsSync(folder) || !inside(relative(realpathSync(cwd), realpathSync(folder)))) return hint;
  const script = scriptInvocation(selected?.command ?? last, folder);
  if (!script || script.body.includes("\n") || directCommands(script.body).length !== 1
    || testProgram(script.body, folder)?.shape !== "alone") return hint;
  const line = [...tail.raw.slice(0, tail.words.length - words.length), script.body, ...script.rest].join(" ");
  const runner = directRunner(line, folder);
  // A second script or a shell wrapper is outside the direct runner contract.
  if (!runner || scriptInvocation(script.body, folder) || (script.post && script.hooks !== false)) return hint;

  const binDirs = bins(folder, realpathSync(cwd));
  const search = binDirs.map(shq).join(":");
  const hook = typeof script.before === "string" && script.hooks !== false ? script.before : undefined;
  const before = (prefix.length ? dirs : []).filter(({ words }) => words[0] !== "cd");
  const prelude = [
    ...(before.length ? [`(${prefix.join(" && ")})`] : []),
    ...(hook === undefined ? [] : [`(cd ${shq(folder)} && export PATH=${search}:"$PATH" && ${hook})`]),
  ];
  // Vitest's manifest reads an explicit binary path when the package uses the hoisted copy.
  const binary = runner === "vitest"
    ? binDirs.map((dir) => join(dir, "vitest")).find(existsSync) : undefined;
  const tokens = shellTokens(line);
  const at = binary ? tokens.findIndex((word) => /^(?:vitest|'vitest'|"vitest")$/.test(word)) : -1;
  if (at >= 0 && binary) {
    const start = tail.raw.length - words.length + (testProgram(script.body, folder)?.environment.length ?? 0);
    tokens.splice(start, at - start + 1, shq(binary));
  }
  const hookCommands = hook === undefined ? [] : commandsOf(hook, folder, false, [], true);
  const first = prelude.length ? { command: prelude.join(" && "), words: [...before, ...hookCommands].map(({ words }) => words.join(" ")) } : undefined;
  return { replay: { folder, command: tokens.join(" "), vitest: runner === "vitest", first }, ...hint };
}

export const inFolder = ({ folder, command }: FolderReplay): string => `cd ${shq(folder)} && ${command}`;
const localPath = (file: string, cwd: string, folder: string): string => relative(folder, join(cwd, file));

export function namedForReplay(command: string, cwd: string): ((path: string) => boolean) | undefined {
  const replay = folderReplay(command, cwd)?.replay;
  if (replay && !replay.vitest) return namedByScript(inFolder(replay), cwd);
  return reachesVitest(command, cwd) ? undefined : namedByScript(command, cwd);
}

export function selectReplayFiles(command: string, cwd: string, files: readonly string[]) {
  const folder = folderReplay(command, cwd);
  if (!folder) return { command, cwd, files };
  const replay = folder.replay;
  if (!replay) return { command, cwd, files: [] };
  const within = files.filter((file) => inTestFolder(file, cwd, replay.folder));
  return replay.vitest
    ? { command: replay.command, cwd: replay.folder, files: within.map((file) => localPath(file, cwd, replay.folder)) }
    : { command: inFolder(replay), cwd, files: within };
}

export async function folderFiles(replay: FolderReplay, cwd: string, files: readonly string[], list: (command: string, dir: string) => Promise<string[] | null>): Promise<string[]> {
  const within = files.filter((file) => inTestFolder(file, cwd, replay.folder));
  if (!within.length) return [];
  const local = (file: string) => localPath(file, cwd, replay.folder);
  if (replay.vitest) {
    const all = await list(replay.command, replay.folder);
    return within.filter((file) => all?.includes(local(file)));
  }
  const runner = namedRunner(replay.command, replay.folder);
  return runner ? within.filter((file) => runsFile(runner, replay.command, local(file), replay.folder)) : [];
}

export function mayBuildReplayFile(command: string, cwd: string, file: string, replay?: FolderReplay): boolean {
  if (replay) {
    const runner = namedRunner(replay.command, replay.folder);
    return !!runner && inTestFolder(file, cwd, replay.folder) && needsBuild(runner, replay.command, localPath(file, cwd, replay.folder), replay.folder);
  }
  const runner = reachesVitest(command, cwd) ? undefined : namedRunner(command, cwd);
  return !!runner && needsBuild(runner, command, file, cwd);
}
