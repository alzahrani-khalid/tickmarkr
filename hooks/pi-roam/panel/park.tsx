// A task that waits, as the pane and the Inbox show it.

import { Button, Text, TextArea } from "@earendil-works/elanor-react";
import type { Static } from "@earendil-works/pi-roam/v1";
import { ErrorLine, type PlainAccess, useAction, useMessages } from "@earendil-works/pi-roam/v1/web";
import { type ReactNode, useState } from "react";
import type { Verb } from "./cli.ts";
import type { RunShown, Runs } from "./contract.ts";
import { messages } from "./messages.ts";
import styles from "./runs.module.css";

type Run = Static<typeof RunShown>;
type Park = Run["parks"][number];

/** Which park this is, and of which task: a confirmation that is open never outlives a change of the task it was opened for. */
export const parkKey = ({ task, token, definition }: Pick<Park, "task" | "token" | "definition">): string =>
	[task, token, definition].join("\n");

/** The decisions made on a run's tasks, one at a time. */
export type Decisions = {
	/** One is under way: no other can start. */
	readonly pending: boolean;
	/** What the last one came to, in words to show above the tasks. */
	readonly said: ReactNode;
	/** Whether tickmarkr recorded a decision on this park. Without a definition: on this park as any task. */
	readonly recorded: (park: Pick<Park, "task" | "token"> & Partial<Pick<Park, "definition">>) => boolean;
	/** Answers whether tickmarkr recorded it. */
	readonly decide: (park: Park, verb: Verb, reason: string) => Promise<boolean>;
};

/**
 * Decisions on the tasks of `run`, the one on screen now. Held by what shows the folder and not by a task's card or its run: a
 * decided task leaves the run, a newer run may take its place, and what the decision came to must stay.
 */
export function useDecisions(run: string | undefined, calls: PlainAccess<typeof Runs>): Decisions {
	const { t } = useMessages(messages);
	const action = useAction(calls);
	const [last, setLast] = useState<{ readonly run: string; readonly park: Park; readonly recorded: boolean }>();
	const task = last && (last.run === run ? last.park.task : `${last.run} ${last.park.task}`);
	return {
		pending: action.pending,
		said:
			last === undefined || task === undefined ? null : last.recorded ? (
				<Text className={styles.note} role="status">
					{t("decided", task)}
				</Text>
			) : (
				<ErrorLine text={action.error === undefined ? undefined : `${task}: ${action.error}`} />
			),
		recorded: (park) =>
			last?.recorded === true && last.run === run && parkKey(last.park) === parkKey({ ...last.park, ...park }),
		decide: async (park, verb, reason) => {
			const { task, token, definition } = park;
			if (run === undefined || token === null || action.pending) return false;
			setLast({ run, park, recorded: false });
			const { kind } = await action.run((ctx) => calls.decide({ run, task, token, definition, verb, reason }, ctx));
			if (kind === "done") setLast({ run, park, recorded: true });
			return kind === "done";
		},
	};
}

/** A task that waits: why, and the decisions tickmarkr offers. A decision is confirmed once, with an optional reason. */
export function ParkCard({
	run,
	park,
	title,
	decisions,
	stale,
	onRecorded,
}: {
	readonly run: Run;
	readonly park: Park;
	readonly title: string;
	readonly decisions: Decisions;
	/** An earlier look, or a request that takes no answer now: nothing is decided on it. */
	readonly stale: boolean;
	/** Called once tickmarkr has recorded a decision made here. */
	readonly onRecorded?: () => void;
}) {
	const { t } = useMessages(messages);
	const [picked, setPicked] = useState<Verb>();
	const [reason, setReason] = useState("");
	const { pending } = decisions;
	const confirm = async (verb: Verb) => {
		if (!(await decisions.decide(park, verb, reason))) return;
		setPicked(undefined);
		onRecorded?.();
	};
	return (
		<section aria-label={`${park.task} ${title}`} className={styles.park} data-tickmarkr-park={park.task}>
			<Text className={styles.parkTitle}>
				{park.task} {title}
			</Text>
			<Text className={styles.words}>{park.reason}</Text>
			{decisions.recorded(park) ? null : picked === undefined ? (
				<div className={styles.actions}>
					{park.token === null
						? null
						: park.choices.map(({ verb }) => (
								<Button
									data-tickmarkr-verb={verb}
									disabled={stale || pending}
									hierarchy={verb === "approve" ? "primary" : "secondary"}
									key={verb}
									onClick={() => setPicked(verb)}
								>
									{t(verb)}
								</Button>
							))}
					{park.none === null ? null : <Text className={styles.note}>{park.none}</Text>}
					{park.kind === "scope-request" ? (
						<Text className={styles.words}>{t("inTerminal", `tickmarkr approve ${run.run} ${park.task}`)}</Text>
					) : null}
				</div>
			) : (
				<>
					<TextArea
						aria-label={t("reason")}
						disabled={pending}
						maxLength={2000}
						onValueChange={setReason}
						placeholder={t("reason")}
						rows={2}
						value={reason}
					/>
					<Text className={styles.hint}>{t("final")}</Text>
					<div className={styles.actions}>
						<Button disabled={pending || stale} onClick={() => void confirm(picked)}>
							{`${t("confirm")}: ${t(picked)}`}
						</Button>
						<Button disabled={pending} hierarchy="tertiary" onClick={() => setPicked(undefined)}>
							{t("cancel")}
						</Button>
					</div>
				</>
			)}
		</section>
	);
}
