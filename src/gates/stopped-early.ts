/** What a runner prints when it stops at a failure and leaves the rest out, each as the real tool prints it, and what makes it run on. */
const STOPS: ReadonlyArray<readonly [line: RegExp, remedy?: string]> = [
  [/^\s*ERR_PNPM_RECURSIVE_RUN_FIRST_FAIL\b(?:[^`]*(?=: `))?/, "--no-bail"], // pnpm -r, by itself. The script stands behind it, with whatever it holds.
  [/^Tasks not run because their dependencies failed or --nx-bail=true:/, "--no-bail"], // Lerna, by itself, and Nx
  [/^!+ (?:\S+ )?Interrupted: \d+ errors? during collection !+$/, "--continue-on-collection-errors"], // pytest, by itself
  [/^!+ (?:\S+ )?stopping after \d+ failures !+$/, "no -x or --maxfail"],
  [/^Bailed out after \d+ failures?$/, "no --bail"], // Bun
  [/^\s*`--fail-fast` is on\. .*skipped\.$/, "no --fail-fast"], // AVA
  [/^\s*Testing stopped early after \d+ maximum allowed failures?\.$/, "no --max-failures or -x"], // Playwright
  // v2.59.0: no option helps these. Nothing runs, or nothing more, until that one failure is gone.
  [/^0 examples, 0 failures, \d+ errors? occurred outside of examples/], // RSpec, when a file does not load
  [/^error: .*([Ee]xited with unexpected signal code \d+)/], // Swift, when a test brings the run down
];
interface Silent { name: string; words: readonly RegExp[]; option: RegExp; passed: RegExp; failed: RegExp; prints?: "both" | "many"; errors?: true }
/** Its name in a command, also with a path before it or a version behind it. */
const program = (name: string) => new RegExp(`(?:^|[/\\\\])${name}(?:@[^/\\\\\\s]+)?$`);
const PHP = { option: /^--stop-on-(?:failure|error|defect)$/, passed: /^\s*(?:OK\b|Tests:.* passed)/, failed: /^\s*(?:FAILURES!|ERRORS!|Tests:.* failed)/ };
const PYTHON = { passed: /^OK\b/, failed: /^FAILED \(/, errors: true } as const;
/** These say nothing. The option has to be in the command, in the form that the runner reads. A number after it is a limit.
 * One line tells how a run ended. Mocha prints both, the passed ones first, and Go prints many. Python prints it with the errors. */
const SILENT: readonly Silent[] = [
  { name: "mocha", words: [program("(?:ts-|electron-|_)?mocha(?:\\.m?js)?")], option: /^(?:--bail(?:=true)?|-b)$/, passed: /^\s*\d+ passing\b/, failed: /^\s*(\d+) failing\b/, prints: "both" },
  { name: "deno test", words: [program("deno"), /^test$/], option: /^--fail-fast(?:=(\d+))?$/, passed: /^ok \| \d+ passed/, failed: /^FAILED \| .*?\b(\d+) failed/ },
  { name: "go test", words: [program("go"), /^test$/], option: /^--?failfast(?:=(?:1|t|T|true|TRUE|True))?$/, passed: /^ok\s/, failed: /^(?:--- )?FAIL\b/, prints: "many" },
  { name: "rspec", words: [program("rspec")], option: /^--fail-fast(?:=(\d+))?$/, passed: /^\d+ examples?, 0 failures/, failed: /^\d+ examples?, ([1-9]\d*) failures?/ },
  { name: "phpunit", words: [program("phpunit")], ...PHP },
  { name: "pest", words: [program("pest")], ...PHP },
  { name: "artisan test", words: [program("artisan"), /^test$/], ...PHP },
  { name: "unittest", words: [/^unittest$/], option: /^(?:--failfast|-[bcqv]*f[bcqv]*)$/, ...PYTHON },
  { name: "manage.py test", words: [program("manage\\.py"), /^test$/], option: /^--failfast$/, ...PYTHON },
];
const VITEST = [program("vitest(?:\\.mjs)?")];
/** A package manager repeats a script before it runs it, unless it is told to be silent. */
const REPEATED = /^(?:> |\$ |Task \S+ )/;

/** `remedy`: the option that lets the command run on. A chain of commands has none. */
export interface StoppedEarly { line: string; remedy?: string }
/** A command that another one starts in the end, through the project's scripts. `filed`: its output goes to a file, or all that it prints. */
interface Command { words: readonly string[]; filed: "output" | "all" | undefined }
type Read = (command: string) => Command[];

/** The words behind the runner's own, for each command that is this runner's. `shown`: it prints how it ended. */
function commandsWith(commands: readonly Command[], runner: readonly RegExp[], errors = false): { words: readonly string[]; shown: boolean }[] {
  return commands.flatMap(({ words, filed }) => {
    let at = 0;
    for (const word of runner) {
      const next = words.findIndex((other, i) => i >= at && word.test(other));
      if (next < 0) return [];
      at = next + 1;
    }
    const own = words.slice(at);
    return [{ words: own, shown: (!filed || (errors && filed === "output")) && !/ (?:--reporters?|--format|-R|-f)[= ]\S*(?:json|junit|xunit|tap|html|blob)/.test(` ${own.join(" ")}`) }];
  });
}
/** What the runs printed, for each command. They stand in the order of the commands. Where more was printed than there are commands to
 * print it, each could be the one. */
const printedBy = <T,>(own: ReturnType<typeof commandsWith>, printed: readonly T[], many = false): { words: readonly string[]; printed: readonly T[] }[] => {
  const shown = own.filter((one) => one.shown);
  return many || printed.length > shown.length ? own.map(({ words }) => ({ words, printed })) : shown.map(({ words }, i) => ({ words, printed: printed.slice(i, i + 1) }));
};

/** How each run of the runner ended, in their order: the number of its failures. */
function endings({ passed, failed, prints }: Silent, lines: readonly string[]): number[] {
  const ends: number[] = [];
  for (const line of lines) {
    const found = failed.exec(line);
    if (!found && !passed.test(line)) continue;
    const failures = found ? Number(found[1] ?? 1) : 0;
    if (ends.length && (prints === "many" || (prints === "both" && found))) ends[ends.length - 1] = Math.max(ends.at(-1)!, failures);
    else ends.push(failures);
  }
  return ends;
}

/** `only`: nothing else ran, so this command is the one that failed, whatever it printed. */
function silent(commands: readonly Command[], lines: readonly string[], only: boolean): StoppedEarly | undefined {
  for (const runner of SILENT) {
    const ends = endings(runner, lines), own = commandsWith(commands, runner.words, runner.errors);
    for (const { words, printed } of only && !ends.length ? own.map(({ words }) => ({ words, printed: [Infinity] })) : printedBy(own, ends, runner.prints === "many")) {
      const found = words.map((word) => runner.option.exec(word)).find((word) => word !== null);
      const failures = Math.max(0, ...printed);
      // It never ran, it passed, or it ran to its end below its limit.
      if (!found || !failures || (found[1] !== undefined && failures < Number(found[1]))) continue;
      return { line: `${runner.name} ${found[0]}`, remedy: "no option that stops at a failure" };
    }
  }
  return undefined;
}

/** Vitest 1 and 2 with --bail: the tests that never ran are missing from the sum. */
function oldVitest(commands: readonly Command[], lines: readonly string[]): StoppedEarly | undefined {
  const sums = lines.flatMap((line) => {
    const tests = /^\s*Tests {2}(.+) \((\d+)\)$/.exec(line);
    return tests ? [{ line: line.trim(), short: tests[1]!.split(" | ").reduce((sum, part) => sum + Number.parseInt(part, 10), 0) < Number(tests[2]) }] : [];
  });
  for (const { words, printed } of printedBy(commandsWith(commands, VITEST), sums)) {
    const stop = printed.find(({ short }) => short);
    if (stop && words.some((word) => /^--bail(?:=|$)/.test(word))) return { line: stop.line, remedy: "no --bail" };
  }
  return undefined;
}

/** Jest gives the suites that it ran. The ones it was told to skip are no others. */
function jest(lines: readonly string[]): StoppedEarly | undefined {
  for (const line of lines) {
    const suites = /^Test Suites: (.*), (\d+) of (\d+) total$/.exec(line);
    if (suites && Number(suites[2]) + Number(/(\d+) skipped/.exec(suites[1]!)?.[1] ?? 0) < Number(suites[3])) return { line, remedy: "no --bail" };
  }
  return undefined;
}

/** v2.59.0: these build everything before the first test, so what does not compile leaves all tests out. */
const BUILT_FIRST: ReadonlyArray<readonly [words: readonly RegExp[], line: RegExp]> = [
  [[program("cargo"), /^(?:test|t|nextest)$/], /^error: could not compile `.*/],
  [[program("swift"), /^test$/], /^error: (?:Build failed|fatalError)$/],
];
function notBuilt(commands: readonly Command[], lines: readonly string[]): StoppedEarly | undefined {
  for (const [words, failed] of BUILT_FIRST) {
    const line = commandsWith(commands, words).length ? lines.find((one) => failed.test(one)) : undefined;
    if (line !== undefined) return { line };
  }
  return undefined;
}

/** Cargo stops by itself, at the target it names. Where it runs on, it lists each failed target once more at its end. */
function cargo(lines: readonly string[]): StoppedEarly | undefined {
  const stops: { target: string; line: string }[] = [];
  let list = false;
  for (const line of lines) {
    const stop = /^error: (?:doctest|test|bench) failed, to rerun pass `(.+)`$/.exec(line);
    const listed: RegExpExecArray | null = list ? /^\s+`(.+)`$/.exec(line) : null;
    list = listed !== null || /^error: \d+ targets? failed:$/.test(line);
    const at = listed ? stops.map(({ target }) => target).lastIndexOf(listed[1]!) : -1;
    if (stop) stops.push({ target: stop[1]!, line });
    else if (at >= 0) stops.splice(at, 1);
  }
  return stops[0] && { line: stops[0].line, remedy: "--no-fail-fast" };
}

/** Turborepo gives numbers alone: a task that neither passed nor failed was not run. */
function turborepo(lines: readonly string[]): StoppedEarly | undefined {
  let tasks: RegExpExecArray | undefined;
  for (const line of lines) {
    tasks = /^\s*Tasks:\s+(\d+) successful, (\d+) total$/.exec(line) ?? tasks;
    if (!tasks || !/^\s*Failed:\s+\S+#\S/.test(line)) continue;
    if (Number(tasks[1]) + line.split(",").length < Number(tasks[2])) return { line: tasks[0].trim(), remedy: "--continue" };
    tasks = undefined;
  }
  return undefined;
}

/**
 * Queue row 639: whether the command stopped at a failure, so that the rest never ran. Where that failure is an old one, nothing is known
 * of the rest: a new failure can stand there. `output` are the runner's own lines, without colours and the name of a package before them.
 */
export function stoppedEarly(command: string, output: readonly string[], read: Read): StoppedEarly | undefined {
  const lines = output.map((line) => line.replace(/\r$/, ""));
  for (const line of lines) {
    for (const [stop, remedy] of STOPS) {
      const said = stop.exec(line);
      if (said) return { line: (said[1] ?? said[0]).trim(), ...(remedy === undefined ? {} : { remedy }) };
    }
  }
  const own = jest(lines) ?? cargo(lines) ?? turborepo(lines) ?? notBuilt([read(command), ...lines.filter((line) => REPEATED.test(line)).map((line) => read(line.replace(REPEATED, "")))].flat(), lines);
  if (own) return own;
  // Where a package manager repeats the scripts, each has the lines behind it: npm runs one for each workspace.
  const each: { commands: Command[]; lines: string[] }[] = [];
  for (const line of lines) {
    if (REPEATED.test(line)) each.push({ commands: read(line.replace(REPEATED, "")), lines: [] });
    else each.at(-1)?.lines.push(line);
  }
  const all = read(command), text = ({ words }: Command): string => words.join("\0");
  const repeated = new Set(all.length > 1 ? each.flatMap(({ commands }) => commands.map(text)) : []);
  const others = { commands: all.filter((other) => !repeated.has(text(other))), lines, only: all.length === 1 };
  for (const one of [others, ...each.map((script) => ({ ...script, only: false }))]) {
    const stop = silent(one.commands, one.lines, one.only) ?? oldVitest(one.commands, one.lines);
    if (stop) return stop;
  }
  return undefined;
}

/** The remedy, for a red and for a base that stopped. */
export const runToTheEnd = (gate: string, { remedy }: StoppedEarly): string => remedy === undefined
  ? `tickmarkr goes on behind a failed part only where that is safe. Repair that failure first, or leave out what need not run here: in the project's own script, or as gates.${gate} in .tickmarkr/config.yaml.`
  : `Let the command run to its end (${remedy}): in the project's own script, or as gates.${gate} in .tickmarkr/config.yaml.`;
/** What a red says where only old failures are left. */
export const stoppedEarlyDetails = (gate: string, code: number, stop: StoppedEarly): string =>
  `exit ${code}; every failure is recorded in the baseline, but the command stopped there and left the rest out, so a new failure can stand behind it: ${stop.line}\n${runToTheEnd(gate, stop)}`;
/** Where the base stopped, so that its list of old failures can lack some. */
export const stoppedBaseDetails = (gate: string, stop: StoppedEarly): string =>
  `The base's command stopped at a failure and left the rest out, so nothing says whether this failure is an old one: ${stop.line}\n${runToTheEnd(gate, stop)}`;
/** Vitest 3 and later tell their reporter. */
export const VITEST_STOP: StoppedEarly = { line: "Vitest stopped, as with --bail", remedy: "no --bail" };
