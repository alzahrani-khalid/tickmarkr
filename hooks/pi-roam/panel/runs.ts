// `Runs` on the server: the pane's object. A person sees a folder's run, and decides on its tasks, only while they may use the
// machine at the session (Use: they could run tickmarkr there themselves). Read alone, and agents, get nothing here.

import {
	type Admission,
	type AdmitSelf,
	allow,
	deny,
	type FacetHost,
	forbidden,
	invalid,
	type PiRoamPrincipal,
	type Watchable,
} from "@earendil-works/pi-roam/v1";
import { callerOfPrincipal, People, Things } from "@earendil-works/pi-roam/v1/server";
import { MachineConnections } from "@earendil-works/pi-roam/v1/server/environments";
import { placeAccess, placeReachNow } from "@earendil-works/pi-roam/v1/server/files";
import { firstWords } from "./cli.ts";
import { Runs } from "./contract.ts";
import { decide } from "./decide.ts";
import { Follow } from "./follow.ts";
import { type Place, tickmarkr } from "./machine.ts";
import { messages } from "./messages.ts";
import { WatchStore } from "./store.ts";

/** Serves `Runs` on `host`. */
export function serveRuns(host: FacetHost<PiRoamPrincipal>): void {
	host.serve(
		Runs,
		(at, principal, _admitted, self) => {
			// Only people are admitted (`admitUse`).
			if (principal.kind !== "person") throw forbidden("tickmarkr: only a person sees runs here");
			const things = self.get(Things, {});
			const keep = self.registry(MachineConnections);
			const follow = self.get(Follow, at);
			const store = self.get(WatchStore, {});
			const people = self.get(People, {});
			const mine = { ...at, person: principal.person };
			const watch = self.liveQuery(store.watches.one, mine, { first: 1 });
			return {
				view: self.derive([follow.view], ([view]) => view),
				telling: self.derive([watch], ([{ rows }]) => rows.length > 0),
				refresh: (_args, ctx) => follow.refresh({}, ctx),
				decide: async (decided, ctx) => {
					// Their name now: the principal keeps the one they signed in with.
					const by = (await people.named({ person: principal.person }, ctx))?.name ?? principal.name;
					const place = { workspace: at.session, machine: at.machine };
					const allowed = async () =>
						(await placeReachNow(things, place, callerOfPrincipal(principal), ctx)).kind === "use";
					const outcome = await decide({ things, keep: keep.value }, at, { ...decided, by, allowed }, ctx);
					await follow.refresh({}, ctx);
					switch (outcome.kind) {
						case "recorded":
							return null;
						case "unread":
							throw invalid("args", "tickmarkr: the run could not be read", {
								message: messages.message("unread"),
							});
						case "denied":
							throw forbidden("tickmarkr: the person may not use this machine any more", {
								message: messages.message("notHere"),
							});
						case "unsure":
							throw invalid("args", "tickmarkr: the machine went away before it answered", {
								message: messages.message("unsure"),
							});
						case "changed":
							throw invalid("args", `tickmarkr: ${decided.verb} is not offered for ${decided.task} any more`, {
								message: messages.message("changed"),
							});
						case "refused":
							throw invalid("args", `tickmarkr: ${decided.verb} was refused: ${outcome.words}`, {
								message: messages.message("refused", outcome.words),
							});
					}
				},
				report: async ({ run }, ctx) => {
					const answer = await tickmarkr({ things, keep: keep.value }, at, ["report", run, "--md"], ctx);
					if (answer.kind === "ran" && answer.code === 0) return { markdown: answer.stdout };
					const words = answer.kind === "ran" ? firstWords(answer.stderr) : answer.kind;
					throw invalid("args", `tickmarkr: no report: ${words}`, {
						message: messages.message("noReport", words),
					});
				},
				tell: async ({ on }, ctx) => {
					await store.set({ ...mine, on }, ctx);
					return null;
				},
			};
		},
		{ admit: admitUse },
	);
}

const NOT_A_PERSON: Admission<never> = deny("tickmarkr: only a person sees runs here", messages.message("notHere"));
const ALLOWED: Admission<Record<string, never>> = allow({});

/** The admission of a person who may use the machine at the session, live: losing Use ends what they hold. */
function admitUse(
	{ session, machine }: Place,
	principal: PiRoamPrincipal,
	self: AdmitSelf,
): Watchable<Admission<Record<string, never>>> {
	const caller = callerOfPrincipal(principal);
	return self.derive([placeAccess({ workspace: session, machine }, caller, self)], ([access]) => {
		if (caller.kind !== "person" || access.kind === "read") return NOT_A_PERSON;
		return access.kind === "none" ? deny(access.denial.text, access.denial.message) : ALLOWED;
	});
}
