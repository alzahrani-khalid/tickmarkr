// The tickmarkr pane, a side entry of a session view: the newest run of the folder a conversation works in. First what waits
// for the reader, each task with the decisions tickmarkr offers; then every task with its seven checks. The run's report shows
// over it. A machine that goes away leaves the last look on screen, marked with its time.

import { Markdown } from "@earendil-works/elanor-markdown/react";
import { Button, IconButton, Switch, Text } from "@earendil-works/elanor-react";
import { formatTime, type SessionId, type Static } from "@earendil-works/pi-roam/v1";
import type { ConversationKey, Location } from "@earendil-works/pi-roam/v1/harness";
import {
	ErrorLine,
	NotAvailable,
	type PlainAccess,
	RefreshIcon,
	useAction,
	useHeld,
	useMessages,
} from "@earendil-works/pi-roam/v1/web";
import { ConversationPicker, useConversationLocation } from "@earendil-works/pi-roam/v1/web/sessions";
import type { SidePartProps } from "@earendil-works/pi-roam/v1/web/transcript";
import { type ReactNode, useId, useState } from "react";
import { GATES, untested } from "./cli.ts";
import { type RunShown, Runs, type ViewShown } from "./contract.ts";
import { messages } from "./messages.ts";
import { type Decisions, ParkCard, parkKey, useDecisions } from "./park.tsx";
import styles from "./runs.module.css";

type Run = Static<typeof RunShown>;
type Task = Run["tasks"][number];
type View = Static<typeof ViewShown>;
type Calls = PlainAccess<typeof Runs>;

/** The pane for the conversation its route names, else the view's own. */
export function RunsPane({ session, conversation: own, route }: SidePartProps<ConversationKey | undefined>) {
	const conversation = route.value ?? own;
	return (
		<div className={styles.pane} data-tickmarkr-pane="">
			<ConversationPicker onPick={route.go} session={session} value={conversation} />
			<ConversationRun conversation={conversation} session={session} />
		</div>
	);
}

function ConversationRun({
	session,
	conversation,
}: {
	readonly session: SessionId;
	readonly conversation: ConversationKey;
}) {
	const { t } = useMessages(messages);
	const where = useConversationLocation(session, conversation);
	switch (where.kind) {
		case "loading":
			return <Text className={styles.note}>{t("loading")}</Text>;
		case "unavailable":
			return <NotAvailable />;
		case "failed":
			return <ErrorLine text={where.error} />;
		case "ready":
			if (where.chosen === null) return <Text className={styles.note}>{t("nowhere")}</Text>;
			// Keyed by the place: a reason being written, or an open report, never shows for another folder.
			return (
				<FolderRun
					at={where.chosen}
					key={`${session}\n${where.chosen.machine}\n${where.chosen.folder}`}
					session={session}
				/>
			);
	}
}

const SHOWN = ["view", "telling"] as const;

function FolderRun({ session, at }: { readonly session: SessionId; readonly at: Location }) {
	const { t } = useMessages(messages);
	const hold = useHeld(Runs, { session, machine: at.machine, folder: at.folder }, SHOWN);
	switch (hold.kind) {
		case "loading":
			return <Text className={styles.note}>{t("loading")}</Text>;
		case "unavailable":
			return hold.why === undefined ? <NotAvailable /> : <Text className={styles.note}>{hold.why}</Text>;
		case "failed":
			return <ErrorLine text={hold.error} />;
		case "ready":
			return <FolderView {...hold.held.data} calls={hold.held.plain} />;
	}
}

/** What a folder's newest run comes to, or why there is none, and whether the person is told about its runs. Exported for its test. */
export function FolderView({
	view,
	telling,
	calls,
}: {
	readonly view: View;
	readonly telling: boolean;
	readonly calls: Calls;
}) {
	const words = useViewWords(view);
	const decisions = useDecisions(view.kind === "run" ? view.run.run : undefined, calls);
	if (view.kind === "reading") return <Text className={styles.note}>{words}</Text>;
	const tell = <Tell calls={calls} telling={telling} />;
	if (view.kind !== "run") {
		return (
			<div className={styles.run}>
				<Said calls={calls} text={words ?? ""} />
				{decisions.said}
				{tell}
			</div>
		);
	}
	return (
		<div className={styles.run}>
			{words === undefined ? null : (
				<Text className={styles.warning} role="status">
					{words}
				</Text>
			)}
			{/* Keyed by the run: an open report never stays over another run. */}
			<RunView calls={calls} decisions={decisions} key={view.run.run} run={view.run} stale={view.lost !== null}>
				{tell}
			</RunView>
		</div>
	);
}

/** Whether the person gets a request for each task of this folder's runs that waits. It is theirs to turn off with no run too. */
function Tell({ calls, telling }: { readonly calls: Calls; readonly telling: boolean }) {
	const { t } = useMessages(messages);
	const action = useAction(calls);
	const id = useId();
	return (
		<>
			<label className={styles.tell} htmlFor={id}>
				<span>
					<span>{t("tell")}</span>
					<span className={styles.hint}>{t("telling")}</span>
				</span>
				<Switch.Root
					checked={telling}
					disabled={action.pending}
					id={id}
					onCheckedChange={(on) => void action.run((ctx) => calls.tell({ on }, ctx))}
				>
					<Switch.Thumb />
				</Switch.Root>
			</label>
			<ErrorLine text={action.error} />
		</>
	);
}

/** What there is to say of a view besides its run: why there is none, or why it is an earlier look. */
export function useViewWords(view: View | undefined): string | undefined {
	const { t } = useMessages(messages);
	if (view === undefined) return undefined;
	switch (view.kind) {
		case "none":
			return `${t("noRun")}: ${view.words}`;
		case "unreached":
			return t("retrying", t(view.why));
		case "run":
			if (view.lost !== null) return t("lost", t(view.lost), formatTime(view.run.observedAt));
			return view.run.comparable ? undefined : t("recompiled", view.run.run);
		default:
			return t(view.kind);
	}
}

/** Why there is no run on screen, with Refresh. */
function Said({ calls, text }: { readonly calls: Calls; readonly text: string }) {
	return (
		<div className={styles.head}>
			<Text className={styles.note}>{text}</Text>
			<Refresh calls={calls} />
		</div>
	);
}

function Refresh({ calls }: { readonly calls: Calls }) {
	const { t } = useMessages(messages);
	const action = useAction(calls);
	return (
		<IconButton
			aria-label={t("refresh")}
			density="default"
			disabled={action.pending}
			hierarchy="tertiary"
			onClick={() => void action.run((ctx) => calls.refresh({}, ctx))}
		>
			<RefreshIcon />
		</IconButton>
	);
}

/** What the run comes to, in one word or line. */
function useHeadline(run: Run): string {
	const { t } = useMessages(messages);
	if (!run.comparable) return t("otherTasks");
	if (run.fatal) return t("ended");
	if (run.parks.length > 0) return t("needsYou", run.parks.length);
	if (run.green) return t("green");
	if (run.daemon === "alive") return t("running");
	if (run.tasks.every(({ state }) => state === "merged")) return t("notGreen");
	return run.daemon === "dead" ? t("stoppedEarly") : t("unfinished");
}

/** The run on screen; `children` come between what waits and all its tasks. */
function RunView({
	run,
	calls,
	decisions,
	stale,
	children,
}: {
	readonly run: Run;
	readonly calls: Calls;
	/** An earlier look: nothing is decided on it. */
	readonly stale: boolean;
	readonly decisions: Decisions;
	readonly children: ReactNode;
}) {
	const { t } = useMessages(messages);
	const headline = useHeadline(run);
	const report = useAction(calls);
	const [markdown, setMarkdown] = useState<string>();
	if (markdown !== undefined) {
		return (
			<div className={styles.report}>
				<Button hierarchy="secondary" onClick={() => setMarkdown(undefined)}>
					{t("back")}
				</Button>
				<Markdown text={markdown} />
			</div>
		);
	}
	// A killed run leaves its window open in its journal. Nobody waits in it.
	const closesAt =
		run.daemon !== "dead" && run.closesAt !== null && run.closesAt > run.observedAt ? run.closesAt : null;
	const merged = run.tasks.filter(({ state }) => state === "merged").length;
	const facts = [
		...(run.comparable ? [t("progress", merged, run.tasks.length)] : []),
		...(run.outstanding !== null && run.outstanding > 0 ? [t("owed", run.outstanding)] : []),
		...(run.tip === "failed" ? [t("tipFailed")] : []),
		...(untested(run).length > 0 ? [t("untested", untested(run).join(", "))] : []),
	];
	return (
		<>
			<div className={styles.head}>
				<div className={styles.about}>
					<Text className={styles.headline} data-tickmarkr-headline="" role="status">
						{headline}
					</Text>
					<Text className={styles.note}>{facts.join(" · ")}</Text>
					<Text className={styles.id}>{run.run}</Text>
				</div>
				<Button
					disabled={report.pending || stale}
					hierarchy="secondary"
					onClick={() =>
						void report.run(async (ctx) => setMarkdown((await calls.report({ run: run.run }, ctx)).markdown))
					}
				>
					{t("report")}
				</Button>
				<Refresh calls={calls} />
			</div>
			<ErrorLine text={report.error} />
			{run.stop === null ? null : <Text className={styles.warning}>{run.stop}</Text>}
			{closesAt === null ? null : <Text className={styles.note}>{t("closes", formatTime(closesAt))}</Text>}
			{decisions.said}
			{run.parks.map((park) => (
				<ParkCard
					decisions={decisions}
					key={parkKey(park)}
					park={park}
					run={run}
					stale={stale}
					title={run.tasks.find(({ id }) => id === park.task)?.title ?? ""}
				/>
			))}
			{run.comparable && run.daemon === "dead" && !run.green ? (
				<Text className={styles.words}>{t("resume", run.run)}</Text>
			) : null}
			{children}
			<ul className={styles.tasks}>
				{run.tasks.map((task) => (
					<TaskRow key={task.id} task={task} />
				))}
			</ul>
		</>
	);
}

/** The words for a task's state and a check's. A state this plugin does not know shows as tickmarkr names it. */
const STATES = new Map([
	["unknown", "unknown"],
	["pending", "pending"],
	["running", "taskRunning"],
	["completed", "completed"],
	["merged", "merged"],
	["failed", "failed"],
	["human", "human"],
	["blocked", "blocked"],
] as const) as ReadonlyMap<
	string,
	"unknown" | "pending" | "taskRunning" | "completed" | "merged" | "failed" | "human" | "blocked"
>;
const CHECKS = new Map([
	["unknown", "checkUnknown"],
	["not-run", "checkNotRun"],
	["disabled", "checkOff"],
	["queued", "checkQueued"],
	["running", "checkRunning"],
	["passed", "checkPassed"],
	["failed", "checkFailed"],
] as const) as ReadonlyMap<
	string,
	"checkUnknown" | "checkNotRun" | "checkOff" | "checkQueued" | "checkRunning" | "checkPassed" | "checkFailed"
>;

function TaskRow({ task }: { readonly task: Task }) {
	const { t } = useMessages(messages);
	const said = STATES.get(task.state);
	const doing = [
		said === undefined ? task.state : t(said),
		...(task.state === "running" && task.phase !== null ? [task.phase] : []),
		...(task.round !== null && task.round > 1 ? [t("attempt", task.round, task.budget)] : []),
		// "Needs you" and "Blocked" already say why; what holds up any other task shows as tickmarkr names it.
		...(task.blocker !== null && task.state !== "human" && task.state !== "blocked" ? [task.blocker] : []),
	];
	return (
		<li className={styles.task} data-state={task.state}>
			<Text className={styles.taskTitle}>
				{task.id} {task.title}
			</Text>
			<Text className={styles.hint}>{doing.join(" · ")}</Text>
			<ul className={styles.gates}>
				{GATES.map((gate, at) => {
					const state = task.gates[at] ?? "unknown";
					const check = CHECKS.get(state);
					const words = t("checkIs", gate, check === undefined ? state : t(check));
					return (
						<li aria-label={words} className={styles.gate} data-state={state} key={gate} title={words}>
							{gate}
						</li>
					);
				})}
			</ul>
		</li>
	);
}
