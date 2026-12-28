// The Inbox form of a task that waits: the task as the pane shows it, live, with the decisions tickmarkr offers now. A decision
// goes through `Runs`, so it takes the same access and the same fresh look at the run as one made in the pane.

import { Button, Stack, Text } from "@earendil-works/elanor-react";
import type { Static } from "@earendil-works/pi-roam/v1";
import {
	ErrorLine,
	NotAvailable,
	type PlainAccess,
	type RequestFormProps,
	useAction,
	useHeld,
	useMessages,
} from "@earendil-works/pi-roam/v1/web";
import { useEffect, useRef, useState } from "react";
import { Runs, type ViewShown, type Waiting } from "./contract.ts";
import { messages } from "./messages.ts";
import { useViewWords } from "./pane.tsx";
import { ParkCard, parkKey, useDecisions } from "./park.tsx";
import styles from "./runs.module.css";

type Input = Static<typeof Waiting.input>;
type Props = RequestFormProps<Input, Static<typeof Waiting.answer>>;

export function WaitingForm(props: Props) {
	const { t } = useMessages(messages);
	const { input, compact, openSheet } = props;
	if (!compact) return <Live {...props} />;
	return (
		<Stack align="center" direction="row" gap="small">
			<Text className={styles.note}>{t("waits", input.task)}</Text>
			<Button hierarchy="secondary" onClick={openSheet}>
				{t("look")}
			</Button>
		</Stack>
	);
}

const VIEW = ["view"] as const;

/** How often the answer is sent when it did not get through. Then "Done" is left to the person. */
const TRIES = 3;

function Live({ input, status, canAnswer, pending, failed, answer, decline }: Props) {
	const { t } = useMessages(messages);
	const { session, machine, folder } = input;
	const hold = useHeld(Runs, { session, machine, folder }, VIEW);
	// Dealt with. The Inbox takes no answer while it reads itself again, as when another request came: then it goes out after.
	// Counted: "Done" pressed again sends it again.
	const [done, setDone] = useState(0);
	const tries = useRef(0);
	useEffect(() => {
		if (done === 0 || !canAnswer || pending || tries.current >= TRIES) return;
		tries.current++;
		void answer({});
	}, [done, canAnswer, pending, answer]);
	switch (hold.kind) {
		case "loading":
			return <Text className={styles.note}>{t("loading")}</Text>;
		case "unavailable":
			return hold.why === undefined ? <NotAvailable /> : <Text className={styles.note}>{hold.why}</Text>;
		case "failed":
			return <ErrorLine text={hold.error} />;
		case "ready":
			return (
				<WaitingTask
					busy={!canAnswer || pending}
					calls={hold.held.plain}
					closed={status !== "open"}
					failed={failed}
					input={input}
					onDone={() => {
						tries.current = 0;
						setDone((times) => times + 1);
					}}
					onLater={() => void decline()}
					view={hold.held.data.view}
				/>
			);
	}
}

/** The task of a request in `view`. Exported for its test. */
export function WaitingTask({
	input,
	view,
	calls,
	busy,
	closed,
	failed,
	onDone,
	onLater,
}: {
	readonly input: Pick<Input, "run" | "task" | "token" | "definition">;
	readonly view: Static<typeof ViewShown>;
	readonly calls: PlainAccess<typeof Runs>;
	/** The Inbox is taking an answer, or can't take one now. */
	readonly busy: boolean;
	/** The Inbox didn't take the last answer. */
	readonly failed: boolean;
	/** Answered, declined or expired: it is only read. */
	readonly closed: boolean;
	readonly onDone: () => void;
	readonly onLater: () => void;
}) {
	const { t } = useMessages(messages);
	const words = useViewWords(view);
	const decisions = useDecisions(input.run, calls);
	const shown = view.kind === "run" ? view.run : undefined;
	const run = shown?.run === input.run ? shown : undefined;
	const park = run?.parks.find((each) => parkKey(each) === parkKey(input));
	// A recorded decision stays one, whatever the next looks show or fail to show.
	const recorded = decisions.recorded(park ?? input);
	/** The look on screen doesn't have the task: it moved on, or that look is older than the request. */
	const missing = shown !== undefined && !recorded && (run === undefined || (run.comparable && park === undefined));
	const fresh = useFreshLook(missing, shown?.observedAt, calls);
	/** The folder is on another run by now: this one's task may still wait, and only a terminal can answer it. */
	const newer = missing && fresh && run === undefined;
	const gone = missing && fresh && run !== undefined;
	/** It ran or changed since, and waits for something newer than this request asked about. */
	const again = gone && run.parks.some(({ task }) => task === input.task);
	const over = newer || gone || recorded;
	return (
		<Stack align="stretch" gap="small">
			{words === undefined ? null : <Text className={styles.warning}>{words}</Text>}
			{closed ? <Text className={styles.note}>{t("closed")}</Text> : null}
			{decisions.said}
			{failed && !closed ? <Text className={styles.warning}>{t("notPutAway")}</Text> : null}
			{run === undefined || park === undefined ? null : (
				<ParkCard
					decisions={decisions}
					key={parkKey(park)}
					onRecorded={onDone}
					park={park}
					run={run}
					stale={closed || busy || words !== undefined}
					title={run.tasks.find(({ id }) => id === park.task)?.title ?? ""}
				/>
			)}
			{gone ? <Text className={styles.note}>{t(again ? "waitsAgain" : "answered")}</Text> : null}
			{newer ? (
				<Text className={styles.words}>{t("newerRun", `tickmarkr approve ${input.run} ${input.task}`)}</Text>
			) : missing && !fresh && words === undefined ? (
				<Text className={styles.note}>{t("reading")}</Text>
			) : null}
			{closed ? null : (
				<Stack direction="row" gap="small">
					<Button disabled={busy || decisions.pending} hierarchy="tertiary" onClick={over ? onDone : onLater}>
						{t(over ? "done" : "later")}
					</Button>
				</Stack>
			)}
		</Stack>
	);
}

/**
 * Whether the look on screen, made at `at`, is one asked for since this form opened. The form opens on the folder's last look,
 * which can be older than the request, so what that one doesn't show proves nothing. Asks for a new one while it is `needed`.
 */
function useFreshLook(needed: boolean, at: number | undefined, calls: PlainAccess<typeof Runs>): boolean {
	const { pending, run: ask } = useAction(calls);
	const [since, setSince] = useState<number>();
	const askedAt = useRef<number>(undefined);
	useEffect(() => {
		// Once for each look: one that failed is asked for again after the next that didn't.
		if (!needed || pending || since !== undefined || at === undefined || askedAt.current === at) return;
		askedAt.current = at;
		void ask((ctx) => calls.refresh({}, ctx)).then((answer) => {
			if (answer.kind === "done" && answer.value.at !== null) setSince(answer.value.at);
		});
	}, [needed, pending, since, at, ask, calls]);
	return since !== undefined && at !== undefined && at >= since;
}
