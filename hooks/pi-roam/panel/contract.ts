// The plugin's contract. Data only: every facet imports it.
//
// `Runs { session, machine, folder }` is the newest tickmarkr run of one folder, for a person who may use that machine at the
// session: what the pane shows, live, and the three things a person can ask (decide on a parked task, read the report, be
// told when a task needs them). Everything comes from tickmarkr's own commands on that machine; nothing of a run is stored.
//
// `Waiting` is the request a person gets in their Inbox for a parked task. It names the task and says nothing of it.

import {
	arr,
	bool,
	int,
	lit,
	method,
	nul,
	obj,
	oneOf,
	participant,
	type Schema,
	Server,
	SessionId,
	str,
	union,
} from "@earendil-works/pi-roam/v1";
import { MachineId } from "@earendil-works/pi-roam/v1/environments";
import { messages } from "./messages.ts";
import { runsPlugin } from "./plugin.ts";

// The plugin's message catalog, for translations.
export { messages };

const orNull = <T>(schema: Schema<T>): Schema<T | null> => union([schema, nul()]);
const Words = str({ max: 20_000 });
const FailureShown = oneOf("unreachable", "noFolder", "slow", "tooMuch");

/** A decision tickmarkr offers. */
export const VerbName = oneOf("approve", "waive", "uphold", "recheck");

const TaskShown = obj({
	id: Words,
	title: Words,
	state: Words,
	gates: arr(Words),
	phase: orNull(Words),
	blocker: orNull(Words),
	round: orNull(int()),
	budget: int(),
});

const ParkShown = obj({
	task: Words,
	kind: Words,
	reason: Words,
	token: orNull(Words),
	definition: Words,
	choices: arr(obj({ verb: VerbName, command: Words })),
	none: orNull(Words),
});

/** A run as tickmarkr reports it (`cli.ts`, `Run`). */
export const RunShown = obj({
	run: Words,
	comparable: bool(),
	lifecycle: Words,
	daemon: Words,
	green: bool(),
	fatal: bool(),
	tip: Words,
	outstanding: orNull(int()),
	observedAt: int(),
	stop: orNull(Words),
	closesAt: orNull(int()),
	tasks: arr(TaskShown),
	parks: arr(ParkShown),
});

/** What the pane shows of a folder (`cli.ts`, `View`). */
export const ViewShown = union([
	obj({ kind: lit("reading") }),
	obj({ kind: lit("missing") }),
	obj({ kind: lit("unsupported") }),
	obj({ kind: lit("none"), words: Words }),
	obj({ kind: lit("unreached"), why: FailureShown }),
	obj({ kind: lit("run"), run: RunShown, lost: orNull(FailureShown) }),
]);

/** What asking for a look now answers: when tickmarkr made it, or null when it showed no run. */
export const Looked = obj({ at: orNull(int()) });

/** Where a run is: a folder on a machine, reached at a session. */
export const At = { session: SessionId, machine: MachineId, folder: str({ min: 1, max: 4096 }) };

/** The newest run in a folder, for a person who may use the machine at the session. */
export const Runs = runsPlugin.remote("newest", {
	version: 1,
	params: At,
	hostAddress: () => Server(),
	admission: obj({}),
	state: {
		view: ViewShown,
		/** Whether the caller asked to be told when a task needs them. */
		telling: bool(),
	},
	methods: {
		/** Asks tickmarkr again now, and answers once `view` shows it. */
		refresh: method(obj({}), Looked),
		/** Sends tickmarkr the decision it offered for this park, under the caller's name. Refused when the task moved on or is
		 * no longer the one the caller saw (`definition`). */
		decide: method(
			obj({ run: Words, task: Words, token: Words, definition: Words, verb: VerbName, reason: str({ max: 2000 }) }),
		),
		/** The run's report, as Markdown. */
		report: method(obj({ run: Words }), obj({ markdown: str() })),
		/** Whether the caller gets a request for each task of this folder's runs that needs them. */
		tell: method(obj({ on: bool() })),
	},
});

/** This task waits for you. Its form shows the task from `Runs` and decides there; the answer only says it was dealt with. */
export const Waiting = runsPlugin.request("waiting", {
	version: 1,
	input: obj({ ...At, run: Words, task: Words, token: Words, definition: Words }),
	answer: obj({}),
	answeredBy: { atLeast: participant },
	title: messages.message("requestTitle"),
	describe: ({ task }) => task,
});
