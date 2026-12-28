// A person's decision on a parked task. The run is read again first: only a decision that tickmarkr offers now, for this very
// park, is sent, and it is sent as tickmarkr printed it.

import type { Ctx, PiRoamPrincipal } from "@earendil-works/pi-roam/v1";
import { decisionArgs, firstWords, readSnapshot, type Verb } from "./cli.ts";
import { type Place, type Reach, tickmarkr } from "./machine.ts";

export type Decided = {
	readonly run: string;
	readonly task: string;
	readonly token: string;
	/** The task as the person saw it. A park can outlive a change of its task (`tickmarkr resume --graph-changed`). */
	readonly definition: string;
	readonly verb: Verb;
	readonly by: string;
	readonly reason: string;
	/** Whether the person may still use the machine: asked last, because reading the run takes a while. */
	readonly allowed: () => Promise<boolean>;
};

export type Outcome =
	/** tickmarkr recorded it. A run that has stopped acts on it at `tickmarkr resume`. */
	| { readonly kind: "recorded" }
	/** The run could not be read, or tickmarkr could not be started: nothing was sent. */
	| { readonly kind: "unread" }
	/** The person lost the machine meanwhile: nothing was sent. */
	| { readonly kind: "denied" }
	/** tickmarkr no longer offers this for the task: it was decided or it moved on. */
	| { readonly kind: "changed" }
	/** It was sent, and the machine went away before tickmarkr answered: it may or may not be recorded. */
	| { readonly kind: "unsure" }
	| { readonly kind: "refused"; readonly words: string };

/** Sends `decided` to tickmarkr. */
export async function decide(
	reach: Reach,
	at: Place,
	{ run, task, token, definition, verb, by, reason, allowed }: Decided,
	ctx: Ctx<PiRoamPrincipal>,
): Promise<Outcome> {
	// The newest run: one that a newer run has followed is not decided on here.
	const read = await tickmarkr(reach, at, ["status", "--json"], ctx);
	const now = read.kind === "ran" && read.code === 0 ? readSnapshot(read.stdout) : undefined;
	if (now === undefined) return { kind: "unread" };
	if (now.run !== run) return { kind: "changed" };
	const park = now.parks.find((each) => each.task === task && each.token === token && each.definition === definition);
	const args = park && decisionArgs(run, park, verb, { by, reason });
	if (args === undefined) return { kind: "changed" };
	if (!(await allowed())) return { kind: "denied" };
	const sent = await tickmarkr(reach, at, args, ctx);
	if (sent.kind === "failed") return { kind: sent.started ? "unsure" : "unread" };
	if (sent.kind === "missing") return { kind: "unread" };
	if (sent.code === 0) return { kind: "recorded" };
	// Ended by a signal: it said nothing, and may have recorded it before.
	if (sent.code > 128) return { kind: "unsure" };
	return { kind: "refused", words: firstWords(sent.stderr) || firstWords(sent.stdout) };
}
