// What the plugin reads of tickmarkr's output, and the only decisions it sends back. It imports nothing, so tickmarkr's own
// test suite runs it against the real `tickmarkr status --json` (tests/pi-roam/panel.test.ts).

/** The version of `tickmarkr status --json` this plugin reads. Another version is shown as unsupported, never guessed at. */
export const SNAPSHOT_VERSION = 1;

/** The seven gates, in the order tickmarkr declares them. */
export const GATES = ["build", "test", "lint", "evidence", "scope", "acceptance", "review"] as const;

export type Verb = "approve" | "waive" | "uphold" | "recheck";

/** A decision tickmarkr offers for a parked task: the exact command it printed. */
export type Choice = { readonly verb: Verb; readonly command: string };

export type Park = {
	readonly task: string;
	readonly kind: string;
	readonly reason: string;
	/** Which park a decision is for. tickmarkr refuses it once a newer one opens. */
	readonly token: string | null;
	/** What the task was when this was read: it changes when the task is compiled into another one, and the token may not. */
	readonly definition: string;
	readonly choices: Choice[];
	/** Why there is nothing to choose, in tickmarkr's words. */
	readonly none: string | null;
};

export type Task = {
	readonly id: string;
	readonly title: string;
	readonly state: string;
	/** One state per gate, in the order of `GATES`. */
	readonly gates: string[];
	readonly phase: string | null;
	readonly blocker: string | null;
	readonly round: number | null;
	readonly budget: number;
};

export type Run = {
	readonly run: string;
	/** Whether the project's tasks are still the ones this run worked on. If not, tickmarkr can name none of them: `tasks` and
	 * `parks` are empty. */
	readonly comparable: boolean;
	readonly lifecycle: string;
	readonly daemon: string;
	readonly green: boolean;
	readonly fatal: boolean;
	readonly tip: string;
	/** Checks still owed; null when tickmarkr cannot say. */
	readonly outstanding: number | null;
	readonly observedAt: number;
	readonly stop: string | null;
	readonly closesAt: number | null;
	readonly tasks: Task[];
	readonly parks: Park[];
};

type Json = { readonly [key: string]: unknown };
const VERBS: readonly string[] = ["approve", "waive", "uphold", "recheck"];

/** The decision `value` names, if it names one. */
export const verbOf = (value: unknown): Verb | undefined =>
	VERBS.includes(value as string) ? (value as Verb) : undefined;

/** Not the shape this plugin reads. */
class Unread extends Error {}
const objectOf = (value: unknown): Json => {
	if (typeof value !== "object" || value === null || Array.isArray(value)) throw new Unread();
	return value as Json;
};
const listOf = <T>(value: unknown, read: (item: Json) => T): T[] => {
	if (!Array.isArray(value)) throw new Unread();
	return value.map((item) => read(objectOf(item)));
};
const text = (value: unknown): string => {
	if (typeof value !== "string") throw new Unread();
	return value;
};
const orNull = <T>(value: unknown, read: (value: unknown) => T): T | null =>
	value === null || value === undefined ? null : read(value);
const flag = (value: unknown): boolean => {
	if (typeof value !== "boolean") throw new Unread();
	return value;
};
const count = (value: unknown): number => {
	if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0) throw new Unread();
	return value;
};
const instant = (value: unknown): number => {
	const at = Date.parse(text(value));
	if (Number.isNaN(at)) throw new Unread();
	return at;
};

/** The run in the output of `tickmarkr status --json`; undefined for anything but a version 1 snapshot. */
export function readSnapshot(output: string): Run | undefined {
	try {
		const all = objectOf(JSON.parse(output));
		if (all.version !== SNAPSHOT_VERSION) return undefined;
		const verdict = objectOf(all.verdict);
		const outstanding = objectOf(verdict.outstanding);
		// Compiled again since: a task's title is the new graph's, its park the old one's. Neither is shown.
		const comparable = flag(all.comparable);
		return {
			run: text(all.runId),
			comparable,
			lifecycle: text(all.lifecycle),
			daemon: text(all.daemon),
			green: flag(verdict.green),
			fatal: flag(verdict.fatal),
			tip: text(verdict.currentTip),
			outstanding: outstanding.known === true ? count(outstanding.debt) : null,
			observedAt: instant(all.observedAt),
			stop: orNull(all.runtimeStop, text),
			closesAt: orNull(all.approvalWindow, (window) => instant(objectOf(window).closesAt)),
			tasks: comparable ? listOf(all.tasks, readTask) : [],
			parks: comparable ? listOf(all.parks, readPark) : [],
		};
	} catch (error) {
		if (error instanceof Unread || error instanceof SyntaxError) return undefined;
		throw error;
	}
}

function readTask(task: Json): Task {
	const gates = objectOf(task.gates);
	const now = objectOf(task.now);
	const tries = objectOf(task.tries);
	return {
		id: text(task.id),
		title: text(task.title),
		state: text(task.state),
		gates: GATES.map((gate) => text(gates[gate])),
		phase: orNull(now.phase, text),
		blocker: orNull(now.blocker, text),
		round: orNull(tries.round, count),
		budget: count(tries.budget),
	};
}

function readPark(park: Json): Park {
	return {
		task: text(park.taskId),
		kind: orNull(park.kind, text) ?? "",
		reason: orNull(park.reason, text) ?? "",
		token: orNull(park.token, text),
		definition: text(park.definition),
		choices: listOf(park.commands, (choice) => {
			const verb = text(choice.verb);
			if (!VERBS.includes(verb)) throw new Unread();
			return { verb: verb as Verb, command: text(choice.command) };
		}),
		none: orNull(park.noDecision, text),
	};
}

/** The words of a command as tickmarkr prints it: plain words, and single quotes. Undefined for anything else. */
function wordsOf(command: string): readonly string[] | undefined {
	const words: string[] = [];
	// One character or one quoted part at a time: a repeated run inside the repeat would take exponential time to refuse.
	const word = /(?:[A-Za-z0-9_@%+=:,./-]|'[^']*'|\\')+(?: |$)/y;
	while (word.lastIndex < command.length) {
		const found = word.exec(command)?.[0];
		if (found === undefined) return undefined;
		words.push(
			found
				.trimEnd()
				.replace(/'([^']*)'|\\(')/g, (_all, quoted: string | undefined, quote: string) => quoted ?? quote),
		);
	}
	return words;
}

/**
 * tickmarkr's arguments for `verb` on a parked task: those of the command it printed for this very park, with who decided
 * and why added, and the task they saw. Undefined when tickmarkr offers no such decision, or when the command is anything but one approval of this
 * task, bound to this park.
 */
export function decisionArgs(
	run: string,
	park: Park,
	verb: Verb,
	decided: { readonly by: string; readonly reason: string },
): readonly string[] | undefined {
	const words = wordsOf(park.choices.find((choice) => choice.verb === verb)?.command ?? "");
	if (park.token === null || words === undefined) return undefined;
	const [name, command, ofRun, ofTask, ...options] = words;
	if (name !== "tickmarkr" || command !== "approve" || ofRun !== run || ofTask !== park.task) return undefined;
	const seen = new Map<string, string>();
	for (let at = 0; at < options.length; at++) {
		const option = options[at]!;
		if (seen.has(option)) return undefined;
		if (option === "--gate" || option === "--park") seen.set(option, options[++at] ?? "");
		else if (option === `--${verb}` && verb !== "approve") seen.set(option, "");
		else return undefined;
	}
	const gate = seen.get("--gate");
	if (seen.get("--park") !== park.token || (verb !== "approve" && !seen.has(`--${verb}`))) return undefined;
	if (gate !== undefined && !(GATES as readonly string[]).includes(gate)) return undefined;
	const reason = decided.reason.trim();
	return [
		"approve",
		run,
		park.task,
		...options,
		"--definition",
		park.definition,
		"--by",
		said(decided.by),
		...(reason === "" ? [] : ["--reason", said(reason)]),
	];
}

/** A person's words as one argument. Bare, these two would ask tickmarkr for its help, which ends well and records nothing. */
const said = (words: string): string => (words === "--help" || words === "-h" ? `"${words}"` : words);

/** What a machine answered to one tickmarkr command. */
export type Answer =
	| { readonly kind: "ran"; readonly code: number; readonly stdout: string; readonly stderr: string }
	/** tickmarkr is not on the machine's path. */
	| { readonly kind: "missing" }
	/** `started`: tickmarkr may have run, and nobody heard how it ended. */
	| { readonly kind: "failed"; readonly why: Failure; readonly started: boolean };

/** Why a machine did not answer: it or the folder could not be reached, or the command took too long or printed too much. */
export type Failure = "unreachable" | "noFolder" | "slow" | "tooMuch";

/** What the pane shows of a folder. */
export type View =
	| { readonly kind: "reading" }
	| { readonly kind: "missing" }
	/** tickmarkr answered in a form this plugin does not read. */
	| { readonly kind: "unsupported" }
	/** No run to show, in tickmarkr's own words. */
	| { readonly kind: "none"; readonly words: string }
	/** Not reached yet; the plugin keeps trying. */
	| { readonly kind: "unreached"; readonly why: Failure }
	/** The newest run. `lost`: why this is an earlier look at it, while the plugin keeps trying. */
	| { readonly kind: "run"; readonly run: Run; readonly lost: Failure | null };

/** Tasks that landed without a passed test check, as in a project that declares it has no tests: green does not say so. */
export const untested = (run: Run): readonly string[] =>
	run.tasks
		.filter((task) => task.state === "merged" && task.gates[GATES.indexOf("test")] !== "passed")
		.map(({ id }) => id);

/** The first line of what a command said, without its `tickmarkr <command>:` prefix. */
export const firstWords = (output: string): string =>
	(output.trim().split("\n")[0] ?? "").replace(/^tickmarkr \w+: /, "").slice(0, 400);

/** The view after `answer`. A run once shown stays, marked as an earlier look, until the machine answers again. */
export function nextView(before: View, answer: Answer): View {
	switch (answer.kind) {
		case "missing":
			return { kind: "missing" };
		case "failed":
			return before.kind === "run" ? { ...before, lost: answer.why } : { kind: "unreached", why: answer.why };
		case "ran": {
			if (answer.code !== 0) return { kind: "none", words: firstWords(answer.stderr) || firstWords(answer.stdout) };
			const run = readSnapshot(answer.stdout);
			return run === undefined ? { kind: "unsupported" } : { kind: "run", run, lost: null };
		}
	}
}

/** How long to wait before the next look, in ms: short while a run works, long when nothing will change soon. */
export function lookAgainIn(view: View, failures: number): number {
	if (failures > 0) return Math.min(60_000, 5_000 * 2 ** Math.min(failures - 1, 4));
	return view.kind === "run" && view.run.daemon === "alive" ? 5_000 : 15_000;
}

/**
 * Starts tickmarkr with the arguments that follow it, as `/bin/sh -c` reads it. A server often has a shorter path than a
 * person's terminal, so a tickmarkr it does not find is looked up once through the login shell. Exit 127: none.
 */
export const LAUNCH = [
	"has() { command -v tickmarkr >/dev/null 2>&1; }",
	// biome-ignore lint/suspicious/noTemplateCurlyInString: the shell reads it.
	'has || { found=$("${SHELL:-/bin/sh}" -lc "command -v tickmarkr" 2>/dev/null </dev/null | tail -n 1); [ -x "$found" ] && PATH="$(dirname "$found"):$PATH"; }',
	"has || exit 127",
	'exec tickmarkr "$@"',
].join("\n");
