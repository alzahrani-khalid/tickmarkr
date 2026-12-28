// The plugin on a real server, with a stand-in tickmarkr on the machine's path that answers from files and records every
// decision it is sent: what a person sees of a folder's run, what a decision sends, who is let in, and the requests of the
// people who asked to be told. Run with `npm test`.
import assert from "node:assert/strict";
import { chmod, mkdir, mkdtemp, readFile, realpath, rename, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import {
	type Ctx,
	BACKGROUND_CONTEXT as context,
	Person,
	type PiRoamPrincipal,
	Request,
	RequestInbox,
	type SessionId,
	type Static,
	sessionOf,
	until,
	Workspace,
	type WorkspaceId,
} from "@earendil-works/pi-roam/v1";
import { Project } from "@earendil-works/pi-roam/v1/coding";
import { type MachineId, ThisDevice } from "@earendil-works/pi-roam/v1/environments";
import { makeWorkspace, OneThing, Things } from "@earendil-works/pi-roam/v1/server";
import { SessionWorkspace } from "@earendil-works/pi-roam/v1/sessions";
import {
	ids,
	owner as machineOwner,
	type PagePerson,
	person,
	refused,
	TEST_MODEL_PROVIDER,
	type TestServer,
	testModelProvider,
	testServer,
	within,
} from "@earendil-works/pi-roam/v1/testing";
import { Runs, type ViewShown } from "../contract.ts";

const ROOT = fileURLToPath(new URL("../", import.meta.url));
const TOKEN = "4@2026-10-26T10:00:03.000Z";
const PATH = process.env.PATH;

let t: TestServer;
let device: MachineId;
let root: string;
/** The folder the session works in, whose newest run the stand-in answers for. */
let folder: string;
let owner: PagePerson;
let session: SessionId;
/** Makes another session beside it. */
let makeSession: (name: string) => Promise<SessionId>;

/** A version 1 snapshot of a run of one task; `parked`: it waits for a decision. */
function snapshot(parked: boolean, over: object = {}): string {
	const gates = Object.fromEntries(
		["build", "test", "lint", "evidence", "scope", "acceptance", "review"].map((gate) => [gate, "passed"]),
	);
	const command = `tickmarkr approve run-1 T1 --waive --gate review --park ${TOKEN}`;
	return JSON.stringify({
		version: 1,
		runId: "run-1",
		comparable: true,
		observedAt: "2026-10-26T10:00:04.000Z",
		daemon: "alive",
		lifecycle: "RUNNING",
		verdict: { green: false, fatal: false, currentTip: "pending", outstanding: { known: true, debt: 0, checks: [] } },
		approvalWindow: null,
		tasks: [
			{
				id: "T1",
				title: "Add the thing",
				state: parked ? "human" : "running",
				gates: { ...gates, review: parked ? "failed" : "queued" },
				tries: { round: 1, budget: 3, launches: 1 },
				now: { phase: "review", blocker: null },
			},
		],
		parks: parked
			? [
					{
						taskId: "T1",
						kind: "gate-fail",
						reason: "review red",
						token: TOKEN,
						definition: "d1",
						commands: [{ verb: "waive", command }],
						noDecision: null,
					},
				]
			: [],
		...over,
	});
}

const STAND_IN = `#!/bin/sh
here="$(cd "$(dirname "$0")/.." && pwd)"
case "$1" in
status)
	echo >> "$here/reads"
	[ ! -f "$here/slow" ] || sleep 4
	[ -f "$here/status.json" ] || { echo "tickmarkr status: no runs yet" >&2; exit 1; }; cat "$here/status.json" ;;
report) echo "# Report of $2" ;;
approve)
	[ ! -f "$here/killed" ] || kill -9 $$
	for word in "$@"; do printf '%s\\n' "$word" >> "$here/calls"; done
	echo --- >> "$here/calls"
	[ ! -f "$here/refuse" ] || { echo "tickmarkr approve: the park moved" >&2; exit 1; }
	mv "$here/next.json" "$here/status.json" ;;
esac
`;

/** What the stand-in answers next to `status`; none: no run yet. */
const answers = async (text: string | undefined): Promise<void> => {
	if (text === undefined) return rm(join(root, "status.json"), { force: true });
	await writeFile(join(root, "new.json"), text);
	await rename(join(root, "new.json"), join(root, "status.json"));
};
/** The decisions sent, each its words. */
const calls = async (): Promise<readonly (readonly string[])[]> => {
	const text = await readFile(join(root, "calls"), "utf8").catch(() => "");
	return text
		.split("---\n")
		.filter(Boolean)
		.map((call) => call.trimEnd().split("\n"));
};

beforeEach(async () => {
	root = await realpath(await mkdtemp(join(tmpdir(), "tickmarkr-runs-")));
	folder = join(root, "work");
	await mkdir(folder);
	await mkdir(join(root, "bin"));
	await writeFile(join(root, "bin", "tickmarkr"), STAND_IN);
	await chmod(join(root, "bin", "tickmarkr"), 0o755);
	await writeFile(join(root, "next.json"), snapshot(false));
	process.env.PATH = `${join(root, "bin")}:${PATH}`;
	t = await testServer({ plugins: [ROOT, TEST_MODEL_PROVIDER] }, context);
	owner = await machineOwner(t, context);
	const home = await asServer(async (ctx) => {
		const things = await ctx.get(Things, {});
		const one = await ctx.get(OneThing, { kind: ThisDevice.name });
		device = (await until(one.thing, (thing) => thing !== "", within("This device", ctx))) as MachineId;
		const by = { kind: "person", person: owner.person } as const;
		const workspace = await things.pi({}, ctx);
		return (
			await makeWorkspace(
				things,
				Project,
				{ workspace, name: "Home", input: { folder: ids.folder(folder) }, by },
				ctx,
			)
		).workspace;
	});
	const provider = await testModelProvider(t, { workspace: home, by: owner, script: [] }, context);
	const model = { provider, model: ids.model("faux-1"), thinking: "off" } as const;
	makeSession = (name) =>
		asServer(async (ctx) => {
			const by = { kind: "person", person: owner.person } as const;
			const things = await ctx.get(Things, {});
			return sessionOf(
				(await makeWorkspace(things, SessionWorkspace, { workspace: home, name, input: { model }, by }, ctx))
					.workspace,
			);
		});
	session = await makeSession("Work");
});

afterEach(async () => {
	process.env.PATH = PATH;
	await t?.close(context);
	await rm(root, { recursive: true, force: true });
});

function asServer<T>(fn: (ctx: Ctx<PiRoamPrincipal>) => Promise<T>): Promise<T> {
	return t.host.root(fn, context);
}
async function as<T>(who: PagePerson, fn: (ctx: Ctx<PiRoamPrincipal>) => Promise<T>): Promise<T> {
	return (await t.client(who, context)).root(fn, context);
}
const at = () => ({ session, machine: device, folder });
type View = Static<typeof ViewShown>;
/** Waits until `who` sees a view that `fits`. */
const sees = (who: PagePerson, fits: (view: View) => boolean, what: string): Promise<View> =>
	as(who, async (ctx) => {
		const runs = await ctx.get(Runs, at());
		return until(runs.view, fits, within(what, ctx));
	});
const waive = {
	run: "run-1",
	task: "T1",
	token: TOKEN,
	definition: "d1",
	verb: "waive",
	reason: "seen; it's fine",
} as const;

describe("a folder's run", () => {
	it("says there is none, shows the run once there is one, and follows it", async () => {
		const none = await sees(owner, ({ kind }) => kind !== "reading", "the first answer");
		assert.deepEqual(none, { kind: "none", words: "no runs yet" });
		await answers(snapshot(false));
		await as(owner, async (ctx) => (await ctx.get(Runs, at())).refresh({}, ctx));
		const shown = await sees(owner, ({ kind }) => kind === "run", "the run");
		assert.ok(shown.kind === "run" && shown.run.tasks[0]?.state === "running" && shown.lost === null);
		const { at: looked } = await as(owner, async (ctx) => (await ctx.get(Runs, at())).refresh({}, ctx));
		assert.equal(looked, Date.parse("2026-10-26T10:00:04.000Z"), "a refresh says which look it was");
		await answers(snapshot(true));
		const parked = await sees(owner, (view) => view.kind === "run" && view.run.parks.length > 0, "the park, unasked");
		assert.ok(parked.kind === "run" && parked.run.parks[0]?.token === TOKEN);
	});

	it("stays on screen, marked, while its folder is away, and goes on when it is back", async () => {
		await answers(snapshot(false));
		// One hold, as an open pane has: a run nobody looks at is forgotten.
		await as(owner, async (ctx) => {
			const runs = await ctx.get(Runs, at());
			await until(runs.view, ({ kind }) => kind === "run", within("the run", ctx));
			await rename(folder, `${folder}-away`);
			assert.deepEqual(await runs.refresh({}, ctx), { at: null }, "a look that failed is none");
			const lost = await until(
				runs.view,
				(view) => view.kind !== "run" || view.lost !== null,
				within("the earlier look", ctx),
			);
			assert.ok(lost.kind === "run" && lost.lost === "noFolder" && lost.run.run === "run-1");
			await rename(`${folder}-away`, folder);
			await until(runs.view, (view) => view.kind === "run" && view.lost === null, within("the run again", ctx));
		});
	});

	it("gives its report as Markdown", async () => {
		await answers(snapshot(false));
		const report = await as(owner, async (ctx) => (await ctx.get(Runs, at())).report({ run: "run-1" }, ctx));
		assert.deepEqual(report, { markdown: "# Report of run-1\n" });
	});

	it("lets in nobody who may not use the machine there", async () => {
		await answers(snapshot(true));
		const ben = await person(t, { name: "Ben", in: [session as WorkspaceId], role: "viewer" }, context);
		await refused(
			as(ben, async (ctx) => (await ctx.get(Runs, at())).refresh({}, ctx)),
			"forbidden",
			undefined,
		);
		await refused(
			as(ben, async (ctx) => (await ctx.get(Runs, at())).decide(waive, ctx)),
			"forbidden",
			undefined,
		);
		assert.deepEqual(await calls(), []);
	});
});

describe("a decision", () => {
	it("sends the command tickmarkr offered, with who decided and why, and shows the run after it", async () => {
		await answers(snapshot(true));
		await as(owner, async (ctx) => (await ctx.get(Runs, at())).decide(waive, ctx));
		assert.deepEqual(await calls(), [
			[
				"approve",
				"run-1",
				"T1",
				"--waive",
				"--gate",
				"review",
				"--park",
				TOKEN,
				"--definition",
				"d1",
				"--by",
				owner.name,
				"--reason",
				waive.reason,
			],
		]);
		await sees(owner, (view) => view.kind === "run" && view.run.parks.length === 0, "the run after it");
	});

	it("is recorded under the name the person has now", async () => {
		await answers(snapshot(true));
		await as(owner, async (ctx) =>
			(await ctx.get(Person, { person: owner.person })).renamePerson!({ name: "Beth" }, ctx),
		);
		await as(owner, async (ctx) => (await ctx.get(Runs, at())).decide(waive, ctx));
		const [sent] = await calls();
		assert.equal(sent?.[sent.indexOf("--by") + 1], "Beth");
	});

	it("sends nothing for a park that is gone, a decision not offered, or a run that can't be read", async () => {
		const decide = (over: object) =>
			as(owner, async (ctx) => (await ctx.get(Runs, at())).decide({ ...waive, ...over }, ctx));
		await answers(snapshot(true));
		await refused(decide({ token: "3@x" }), "invalid", "changed");
		await refused(decide({ verb: "approve" }), "invalid", "changed");
		await answers(snapshot(false));
		await refused(decide({}), "invalid", "changed");
		// The same park, but a newer run has followed, or the project was compiled again.
		await answers(snapshot(true, { runId: "run-2" }));
		await refused(decide({}), "invalid", "changed");
		await answers(snapshot(true, { comparable: false }));
		await refused(decide({}), "invalid", "changed");
		// The same park of a task that was changed after the person looked at it.
		await answers(snapshot(true));
		await refused(decide({ definition: "d0" }), "invalid", "changed");
		await answers("{}");
		await refused(decide({}), "invalid", "unread");
		assert.deepEqual(await calls(), []);
	});

	it("says what tickmarkr said when it refuses", async () => {
		await answers(snapshot(true));
		await writeFile(join(root, "refuse"), "");
		await refused(
			as(owner, async (ctx) => (await ctx.get(Runs, at())).decide(waive, ctx)),
			"invalid",
			"refused",
		);
	});
});

describe("a decision whose end nobody saw", () => {
	it("is said to be neither recorded nor refused", async () => {
		await answers(snapshot(true));
		await writeFile(join(root, "killed"), "");
		await refused(
			as(owner, async (ctx) => (await ctx.get(Runs, at())).decide(waive, ctx)),
			"invalid",
			"unsure",
		);
	});
});

describe("a person who loses the machine while they decide", () => {
	it("has nothing sent under their name", async () => {
		await answers(snapshot(true));
		const cat = await person(t, { name: "Cat", in: [session as WorkspaceId], role: "editor" }, context);
		await as(cat, async (ctx) => {
			const runs = await ctx.get(Runs, at());
			await until(runs.view, ({ kind }) => kind === "run", within("the run", ctx));
			await writeFile(join(root, "slow"), "");
			const deciding = runs.decide(waive, ctx);
			deciding.catch(() => undefined);
			await as(owner, async (mine) =>
				(await mine.get(Workspace, { workspace: session as WorkspaceId })).setRole!(
					{ party: { kind: "person", person: cat.person }, role: "viewer" },
					mine,
				),
			);
			await assert.rejects(deciding);
		});
		await new Promise((go) => setTimeout(go, 8_000));
		assert.deepEqual(await calls(), []);
	});
});

describe("a person who asked to be told", () => {
	const tell = (who: PagePerson, on: boolean, where = at()) =>
		as(who, async (ctx) => (await ctx.get(Runs, where)).tell({ on }, ctx));
	/** The requests `who` can answer now. */
	const inbox = (who: PagePerson) =>
		as(who, async (ctx) => (await (await ctx.get(RequestInbox, {})).actionablePage({ limit: 10 }, ctx)).rows);
	/** Waits until `who` has `count` requests to answer. */
	const has = async (who: PagePerson, count: number) => {
		for (const end = Date.now() + 60_000; Date.now() < end; await new Promise((go) => setTimeout(go, 250))) {
			const rows = await inbox(who);
			if (rows.length === count) return rows;
		}
		throw new Error(`never ${count} requests`);
	};
	/** Longer than two passes of the teller. */
	const passes = () => new Promise((go) => setTimeout(go, 33_000));

	it("gets one request for a waiting task, across a restart too, that says nothing of the run", async () => {
		await answers(snapshot(true));
		await tell(owner, true);
		await has(owner, 1);
		t = await t.restart(context);
		await passes();
		const [row] = await has(owner, 1);
		const told = JSON.stringify(row);
		assert.ok(!told.includes("Add the thing") && !told.includes("review red"), told);
		// Its answer only puts it away: what is decided, is decided through `Runs`.
		await as(owner, async (ctx) => (await ctx.get(Request, { request: row!.request })).answer!({ answer: {} }, ctx));
		await passes();
		assert.equal((await inbox(owner)).length, 0);
		assert.deepEqual(await calls(), []);
	});

	it("gets one request, not one per session, for two sessions in one folder", async () => {
		const second = await makeSession("Second");
		await tell(owner, true);
		await tell(owner, true, { ...at(), session: second });
		await answers(snapshot(true));
		await has(owner, 1);
		await passes();
		assert.equal((await inbox(owner)).length, 1);
	});

	it("is not told again of the same task because the project was compiled in between", async () => {
		const second = await makeSession("Second");
		await answers(snapshot(true));
		await tell(owner, true);
		await has(owner, 1);
		await tell(owner, true, { ...at(), session: second });
		await answers(snapshot(true, { comparable: false }));
		await tell(owner, false);
		await passes();
		await answers(snapshot(true));
		await passes();
		assert.equal((await inbox(owner)).length, 1);
	});

	it("is told of a task that waits again", async () => {
		await answers(snapshot(true));
		await tell(owner, true);
		await has(owner, 1);
		await answers(snapshot(true).replaceAll(TOKEN, "9@2026-10-26T11:00:00.000Z"));
		await has(owner, 2);
	});

	it("is told of a task that changed after its decision and waits again under the same park", async () => {
		await answers(snapshot(true));
		await tell(owner, true);
		await has(owner, 1);
		await answers(snapshot(false));
		await passes();
		await answers(snapshot(true).replace('"definition":"d1"', '"definition":"d2"'));
		await has(owner, 2);
	});

	it("is told of a task that needs a wider scope, which only a terminal can answer", async () => {
		const park = {
			taskId: "T1",
			kind: "scope-request",
			reason: "needs src/b.ts",
			token: TOKEN,
			definition: "d1",
			commands: [],
		};
		await answers(snapshot(true, { parks: [{ ...park, noDecision: "scope-request requires --files" }] }));
		await tell(owner, true);
		await has(owner, 1);
	});

	it("hears nothing when they turn it off while the run is being read", async () => {
		const reads = async () => (await readFile(join(root, "reads"), "utf8").catch(() => "")).length;
		await tell(owner, true);
		await answers(snapshot(true));
		await writeFile(join(root, "slow"), "");
		// Whatever the look at the pane's run started is over; the next read is the teller's.
		await new Promise((go) => setTimeout(go, 5_000));
		const before = await reads();
		for (const end = Date.now() + 40_000; (await reads()) === before; await new Promise((go) => setTimeout(go, 50)))
			assert.ok(Date.now() < end, "the teller never looked");
		await tell(owner, false);
		await passes();
		assert.equal((await inbox(owner)).length, 0);
	});

	it("hears nothing after they turned it off", async () => {
		await tell(owner, true);
		await tell(owner, false);
		await answers(snapshot(true));
		await sees(owner, (view) => view.kind === "run", "the run");
		await passes();
		assert.equal((await inbox(owner)).length, 0);
	});
});
