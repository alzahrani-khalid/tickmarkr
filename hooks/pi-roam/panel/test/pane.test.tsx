// The pane's run in a page of a real browser: what waits comes first with the decisions tickmarkr offers, a decision is sent
// once and only after it is confirmed, an earlier look decides nothing, and the report shows over the run. Run with
// `npm run test:page` (Chrome or Chromium; `CHROMIUM_BIN` names one it doesn't find by itself).
import assert from "node:assert/strict";
import { it } from "node:test";
import type { Static } from "@earendil-works/pi-roam/v1";
import { componentPage } from "@earendil-works/pi-roam/v1/testing/component";
import { waitFor } from "@testing-library/dom";
import { type ComponentProps, useState } from "react";
import type { RunShown } from "../contract.ts";
import { FolderView } from "../pane.tsx";
import { WaitingTask } from "../request-form.tsx";

type Run = Static<typeof RunShown>;

const TASK = { phase: null, blocker: null, round: 1, budget: 3 };
const RUN: Run = {
	run: "run-1",
	comparable: true,
	lifecycle: "RUNNING",
	daemon: "alive",
	green: false,
	fatal: false,
	tip: "pending",
	outstanding: 0,
	observedAt: Date.now(),
	stop: null,
	closesAt: null,
	tasks: [
		{ ...TASK, id: "T1", title: "First", state: "merged", gates: Array(7).fill("passed") },
		{ ...TASK, id: "T2", title: "Second", state: "human", gates: [...Array(6).fill("passed"), "failed"] },
	],
	parks: [
		{
			task: "T2",
			kind: "gate-fail",
			reason: "review red",
			token: "4@x",
			definition: "d1",
			none: null,
			choices: [
				{ verb: "waive", command: "" },
				{ verb: "uphold", command: "" },
			],
		},
	],
};

type Calls = ComponentProps<typeof FolderView>["calls"];
const seen = (run: Run, stale = false) => ({ kind: "run", run, lost: stale ? "unreachable" : null }) as const;

/** The run drawn with stand-in calls; what they were called with is in `sent`. */
async function drawn({ run = RUN, stale = false }: { readonly run?: Run; readonly stale?: boolean } = {}) {
	const page = await componentPage({ as: "participant" });
	const sent: unknown[] = [];
	const calls = {
		decide: async (args: unknown) => {
			sent.push(args);
			return null;
		},
		report: async () => ({ markdown: "# All of it" }),
		refresh: async () => ({ at: null }),
		tell: async (args: unknown) => void sent.push(args),
	} as unknown as Calls;
	page.render(<FolderView calls={calls} telling={false} view={seen(run, stale)} />);
	return { page, sent };
}

it("shows what waits, its decisions, and every task with its checks in words", async () => {
	const { page } = await drawn();
	await page.screen.findByText("1 task needs you");
	await page.screen.findByText("1 of 2 tasks merged");
	await page.screen.findByText("review red");
	assert.ok(page.screen.queryByRole("button", { name: "Approve" }) === null, "only what tickmarkr offers");
	assert.equal(page.screen.getAllByLabelText("review: passed").length, 1);
	assert.equal(page.screen.getAllByLabelText("review: failed").length, 1);
});

it("sends a decision once, after it is confirmed, with its reason", async () => {
	const { page, sent } = await drawn();
	await page.user.click(await page.screen.findByRole("button", { name: "Waive the check" }));
	assert.deepEqual(sent, [], "a first press sends nothing");
	await page.user.click(await page.screen.findByRole("button", { name: "Cancel" }));
	await page.user.click(await page.screen.findByRole("button", { name: "Send back for repair" }));
	await page.user.type(await page.screen.findByRole("textbox", { name: "Why (optional)" }), "not yet");
	await page.user.click(await page.screen.findByRole("button", { name: "Confirm: Send back for repair" }));
	await page.screen.findByText("T2: recorded.");
	assert.deepEqual(sent, [
		{ run: "run-1", task: "T2", token: "4@x", definition: "d1", verb: "uphold", reason: "not yet" },
	]);
	assert.ok(page.screen.queryByRole("button", { name: "Waive the check" }) === null, "no second decision");
});

/** The run in a page that reads it again, without what waited, as soon as a decision was made: as the server does. */
async function decidedAway(decide: () => Promise<null>, after: Run = { ...RUN, parks: [] }) {
	const page = await componentPage({ as: "participant" });
	function Page() {
		const [run, setRun] = useState(RUN);
		const calls = {
			decide: async () => {
				setRun(after);
				await new Promise((go) => setTimeout(go, 50));
				return decide();
			},
		} as unknown as Calls;
		return <FolderView calls={calls} telling={false} view={seen(run)} />;
	}
	page.render(<Page />);
	await page.user.click(await page.screen.findByRole("button", { name: "Waive the check" }));
	await page.user.click(await page.screen.findByRole("button", { name: "Confirm: Waive the check" }));
	await waitFor(() => assert.ok(page.screen.queryByText("review red") === null));
	return page;
}

it("still says that a decision was recorded once its task is gone from the run", async () => {
	const { screen } = await decidedAway(async () => null);
	await screen.findByText("T2: recorded.");
});

it("still says that nobody saw how a decision ended once its task is gone from the run", async () => {
	const { screen } = await decidedAway(() => Promise.reject(new Error("lost")));
	await screen.findByText(/^T2: /);
	assert.ok(screen.queryByText("T2: recorded.") === null);
});

it("still says how a decision ended once a newer run is on screen, and of which run it was", async () => {
	const { screen } = await decidedAway(() => Promise.reject(new Error("lost")), { ...RUN, run: "run-2", parks: [] });
	await screen.findByText("run-2");
	await screen.findByText(/^run-1 T2: /);
});

it("lets a person turn off being told with no run to show", async () => {
	const page = await componentPage({ as: "participant" });
	const sent: unknown[] = [];
	const calls = { tell: async (args: unknown) => void sent.push(args) } as unknown as Calls;
	page.render(<FolderView calls={calls} telling view={{ kind: "none", words: "no runs yet" }} />);
	await page.screen.findByText("No run to show: no runs yet");
	await page.user.click(await page.screen.findByRole("switch"));
	await waitFor(() => assert.deepEqual(sent, [{ on: false }]));
});

it("shows no task of a run whose project was compiled again since", async () => {
	const { page } = await drawn({ run: { ...RUN, comparable: false, daemon: "dead", tasks: [], parks: [] } });
	await page.screen.findByText("Can't say which tasks wait");
	assert.ok(page.screen.queryByText(/tasks merged|The run has stopped/) === null);
});

it("closes an open confirmation once its task is another one", async () => {
	const page = await componentPage({ as: "participant" });
	function Page() {
		const [definition, change] = useState("d1");
		const run = { ...RUN, parks: [{ ...RUN.parks[0]!, definition }] };
		return (
			<>
				<button onClick={() => change("d2")} type="button">
					Compile
				</button>
				<FolderView calls={{} as Calls} telling={false} view={seen(run)} />
			</>
		);
	}
	page.render(<Page />);
	await page.user.click(await page.screen.findByRole("button", { name: "Waive the check" }));
	await page.screen.findByRole("button", { name: "Confirm: Waive the check" });
	await page.user.click(page.screen.getByRole("button", { name: "Compile" }));
	await page.screen.findByRole("button", { name: "Waive the check" });
	assert.ok(page.screen.queryByRole("button", { name: "Confirm: Waive the check" }) === null);
});

it("says that a task needs a wider scope, and where to answer that", async () => {
	const asked = {
		...RUN.parks[0]!,
		kind: "scope-request",
		reason: "needs src/b.ts",
		none: "it takes files",
		choices: [],
	};
	const { page } = await drawn({ run: { ...RUN, parks: [asked] } });
	await page.screen.findByText("needs src/b.ts");
	await page.screen.findByText("Answer it in a terminal. The command starts with: tickmarkr approve run-1 T2");
});

const WINDOW = { ...RUN, closesAt: RUN.observedAt + 60_000 };
it("says until when a run waits for an answer", async () => {
	const { page } = await drawn({ run: WINDOW });
	await page.screen.findByText(/^The run waits for your answer until/);
});
for (const [when, run] of [
	["the run was killed in it", { ...WINDOW, daemon: "dead" }],
	["it is over", { ...WINDOW, closesAt: RUN.observedAt - 1 }],
] as const) {
	it(`names no waiting window once ${when}`, async () => {
		const { page } = await drawn({ run });
		await page.screen.findByText("review red");
		assert.ok(page.screen.queryByText(/^The run waits for your answer until/) === null);
	});
}

it("says how to continue a run that has stopped, also with nothing left to decide", async () => {
	const { page } = await drawn({ run: { ...RUN, daemon: "dead", parks: [] } });
	await page.screen.findByText("Stopped before it finished");
	await page.screen.findByText("The run has stopped. Continue it with: tickmarkr resume run-1");
});

it("decides nothing on an earlier look", async () => {
	const { page } = await drawn({ stale: true });
	const button = await page.screen.findByRole("button", { name: "Waive the check" });
	assert.ok((button as HTMLButtonElement).disabled || button.getAttribute("aria-disabled") === "true");
});

it("shows the report over the run, and goes back", async () => {
	const { page } = await drawn();
	await page.user.click(await page.screen.findByRole("button", { name: "Report" }));
	await page.screen.findByText("All of it");
	await page.user.click(await page.screen.findByRole("button", { name: "Back to the run" }));
	await waitFor(() => assert.ok(page.screen.queryByText("All of it") === null));
	await page.screen.findByText("1 task needs you");
});

it("says which landed tasks have no passed test check, also when the run is green", async () => {
	const tasks = [{ ...RUN.tasks[0]!, gates: ["passed", "not-run", ...Array(5).fill("passed")] }];
	const { page } = await drawn({ run: { ...RUN, green: true, parks: [], tasks } });
	await page.screen.findByText("Green");
	await page.screen.findByText("1 of 1 tasks merged · No passed test check: T1");
});

it("doesn't call a run stopped when tickmarkr can't tell", async () => {
	const { page } = await drawn({ run: { ...RUN, daemon: "unknown", parks: [] } });
	await page.screen.findByText("Not finished. tickmarkr can't tell whether it still runs.");
	assert.ok(page.screen.queryByText(/tickmarkr resume/) === null);
});

type FormView = ComponentProps<typeof WaitingTask>["view"];

/** The Inbox form of T2's request in `view`; `sent` holds the decisions and refreshes, `put` how the request was put away. */
async function form(view: FormView, closed = false, inbox = { busy: false, failed: false }) {
	const page = await componentPage({ as: "participant" });
	const sent: unknown[] = [];
	const put: string[] = [];
	const calls = {
		decide: async (args: unknown) => {
			sent.push(args);
			return null;
		},
		refresh: () => {
			sent.push("refresh");
			return new Promise((resolve) => {
				answered = (at) => resolve({ at });
			});
		},
	} as unknown as ComponentProps<typeof WaitingTask>["calls"];
	let show: (view: FormView) => void = () => {};
	let answered: ((at: number | null) => void) | undefined;
	const Page = () => {
		const [now, setNow] = useState<FormView>(view);
		show = setNow;
		return (
			<WaitingTask
				busy={inbox.busy}
				calls={calls}
				closed={closed}
				failed={inbox.failed}
				input={{ run: "run-1", task: "T2", token: "4@x", definition: "d1" }}
				onDone={() => put.push("done")}
				onLater={() => put.push("later")}
				view={now}
			/>
		);
	};
	page.render(<Page />);
	const drawn = async (next: FormView) => {
		show(next);
		await new Promise((resolve) => setTimeout(resolve, 50));
	};
	/** The look that was asked for ended: `next` is what it shows. */
	const looked = async (next: FormView) => {
		await waitFor(() => assert.ok(answered !== undefined, "a look was asked for"));
		show(next);
		answered?.(next.kind === "run" && next.lost === null ? next.run.observedAt : null);
		answered = undefined;
		await new Promise((resolve) => setTimeout(resolve, 50));
	};
	return { page, sent, put, show: drawn, looked };
}

it("decides from the Inbox on the run as it is now, and puts the request away", async () => {
	const { page, sent, put } = await form({ kind: "run", run: RUN, lost: null });
	await page.user.click(await page.screen.findByRole("button", { name: "Waive the check" }));
	await page.user.click(await page.screen.findByRole("button", { name: "Confirm: Waive the check" }));
	await waitFor(() => assert.deepEqual(put, ["done"]));
	assert.deepEqual(sent, [{ run: "run-1", task: "T2", token: "4@x", definition: "d1", verb: "waive", reason: "" }]);
});

it("offers no decision in the Inbox on an earlier look", async () => {
	const { page } = await form({ kind: "run", run: RUN, lost: "unreachable" });
	const button = await page.screen.findByRole("button", { name: "Waive the check" });
	assert.ok((button as HTMLButtonElement).disabled || button.getAttribute("aria-disabled") === "true");
});

it("offers no decision in the Inbox while it takes no answer", async () => {
	const { page } = await form({ kind: "run", run: RUN, lost: null }, false, { busy: true, failed: false });
	for (const name of ["Waive the check", "Not now"]) {
		const button = await page.screen.findByRole("button", { name });
		assert.ok((button as HTMLButtonElement).disabled || button.getAttribute("aria-disabled") === "true", name);
	}
});

it("says when the Inbox didn't take the answer", async () => {
	const without: FormView = { kind: "run", run: { ...RUN, parks: [] }, lost: null };
	const { page, looked } = await form(without, false, { busy: false, failed: true });
	await looked(without);
	await page.screen.findByText("Your Inbox didn't take this. Try again.");
	await page.screen.findByRole("button", { name: "Done" });
});

it("only shows the task of a closed request", async () => {
	const { page } = await form({ kind: "run", run: RUN, lost: null }, true);
	await page.screen.findByText("This request is closed. If the task still waits, decide in the run's pane.");
	const button = await page.screen.findByRole("button", { name: "Waive the check" });
	assert.ok((button as HTMLButtonElement).disabled || button.getAttribute("aria-disabled") === "true");
	assert.ok(page.screen.queryByRole("button", { name: "Not now" }) === null);
});

it("doesn't say in the Inbox that a task moved on when it can't tell", async () => {
	const { page } = await form({ kind: "run", run: { ...RUN, comparable: false, tasks: [], parks: [] }, lost: null });
	await page.screen.findByText(/compiled again since/);
	assert.ok(page.screen.queryByText("This task no longer waits for you.") === null);
});

it("offers no decision in the Inbox before the run is read", async () => {
	const { page } = await form({ kind: "unreached", why: "slow" });
	await page.screen.findByRole("button", { name: "Not now" });
	assert.ok(page.screen.queryByRole("button", { name: "Waive the check" }) === null);
});

it("says in the Inbox that a newer run has started, and not that the task is over", async () => {
	const other = { ...RUN, run: "run-2" };
	const { page, put, sent, show, looked } = await form({ kind: "run", run: other, lost: null });
	// The look on screen may be from before this request's run: another one is asked for first.
	await page.screen.findByText("Asking tickmarkr…");
	await waitFor(() => assert.deepEqual(sent, ["refresh"]));
	assert.ok(page.screen.queryByText(/A newer run/) === null);
	const next = { ...other, observedAt: other.observedAt + 2 };
	await looked({ kind: "run", run: next, lost: null });
	await page.screen.findByText(/A newer run has started since.*tickmarkr approve run-1 T2$/);
	assert.ok(page.screen.queryByText("This task no longer waits for you.") === null);
	assert.ok(page.screen.queryByRole("button", { name: "Waive the check" }) === null);
	await show({ kind: "run", run: next, lost: "unreachable" });
	await page.screen.findByText(/This machine can't be reached/);
	await page.screen.findByText(/A newer run has started since/);
	await page.user.click(await page.screen.findByRole("button", { name: "Done" }));
	assert.deepEqual(put, ["done"]);
});

it("shows the task of a run that the last look didn't know yet, and never calls it older", async () => {
	const old = { ...RUN, run: "run-0" };
	const { page, show, looked } = await form({ kind: "run", run: old, lost: null });
	await page.screen.findByText("Asking tickmarkr…");
	// A look that was already under way ends with the old run, and the one that was asked for doesn't get through.
	await show({ kind: "run", run: { ...old, observedAt: old.observedAt + 1 }, lost: null });
	await looked({ kind: "run", run: { ...old, observedAt: old.observedAt + 1 }, lost: "unreachable" });
	await page.screen.findByText(/This machine can't be reached/);
	assert.ok(page.screen.queryByText(/A newer run/) === null);
	await page.screen.findByRole("button", { name: "Not now" });
	await show({ kind: "run", run: { ...RUN, observedAt: RUN.observedAt + 2 }, lost: null });
	await page.screen.findByRole("button", { name: "Waive the check" });
	assert.ok(page.screen.queryByText(/A newer run/) === null);
});

it("doesn't call a request answered on a look from before its task waited", async () => {
	const before: Run = { ...RUN, parks: [] };
	const { page, looked } = await form({ kind: "run", run: before, lost: null });
	await page.screen.findByText("Asking tickmarkr…");
	assert.ok(page.screen.queryByText("This task no longer waits for you.") === null);
	await page.screen.findByRole("button", { name: "Not now" });
	await looked({ kind: "run", run: { ...RUN, observedAt: RUN.observedAt + 1 }, lost: null });
	await page.screen.findByRole("button", { name: "Waive the check" });
	assert.ok(page.screen.queryByText("This task no longer waits for you.") === null);
});

it("lets a decided request be put away whatever the next looks show", async () => {
	const { page, put, show } = await form({ kind: "run", run: RUN, lost: null });
	await page.user.click(await page.screen.findByRole("button", { name: "Waive the check" }));
	await page.user.click(await page.screen.findByRole("button", { name: "Confirm: Waive the check" }));
	await waitFor(() => assert.deepEqual(put, ["done"]));
	const without = { ...RUN, parks: [] };
	const looks: FormView[] = [
		{ kind: "run", run: RUN, lost: "unreachable" },
		{ kind: "run", run: without, lost: "unreachable" },
		{ kind: "run", run: { ...without, comparable: false }, lost: null },
		{ kind: "missing" },
	];
	for (const look of looks) {
		await show(look);
		await page.user.click(await page.screen.findByRole("button", { name: "Done" }));
	}
	assert.equal(put.length, looks.length + 1);
});

it("says in the Inbox that a task has moved on and waits again, for something this request didn't ask", async () => {
	const { page, sent, put, show, looked } = await form({ kind: "run", run: { ...RUN, parks: [] }, lost: null });
	const now = (changed: Partial<Run["parks"][number]>): FormView => ({
		kind: "run",
		run: { ...RUN, parks: RUN.parks.map((park) => ({ ...park, ...changed })), observedAt: RUN.observedAt + 1 },
		lost: null,
	});
	await looked(now({ token: "9@y" }));
	await page.screen.findByText("This task has moved on since, and waits for you again. Decide in the run's pane.");
	// The same park of a task that was compiled into another one: that one has its own request.
	await show(now({ definition: "d2" }));
	await page.screen.findByText("This task has moved on since, and waits for you again. Decide in the run's pane.");
	assert.ok(page.screen.queryByText("This task no longer waits for you.") === null);
	assert.ok(page.screen.queryByRole("button", { name: "Waive the check" }) === null);
	await page.user.click(await page.screen.findByRole("button", { name: "Done" }));
	assert.deepEqual([sent, put], [["refresh"], ["done"]]);
});

it("says in the Inbox that a task has moved on", async () => {
	const { page, put, looked } = await form({ kind: "run", run: { ...RUN, parks: [] }, lost: null });
	await looked({ kind: "run", run: { ...RUN, parks: [], observedAt: RUN.observedAt + 1 }, lost: null });
	await page.screen.findByText("This task no longer waits for you.");
	await page.user.click(await page.screen.findByRole("button", { name: "Done" }));
	assert.deepEqual(put, ["done"]);
});
