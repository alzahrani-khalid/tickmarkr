// Tells the people who asked (`Runs.tell`) when a task of a folder's newest run waits for them: one request in their Inbox per
// waiting task, also with no page open. The request only points at the task. Its form reads the run live and decides through
// `Runs`, as the pane does, so an answer never depends on this teller, and the request holds nothing of what the run says.
//
// What a person was told is kept until the task moves on, and a request is raised under a key of its park, so another pass, a
// second session in the same folder or a restart tells nobody twice.

import { createHash } from "node:crypto";
import {
	arr,
	type Ctx,
	contribute,
	type FacetHost,
	method,
	obj,
	type PersonId,
	type PiRoamPrincipal,
	type Reference,
	reportError,
	type SessionId,
	type Static,
} from "@earendil-works/pi-roam/v1";
import { PersonsRemoved, raiseAsServer, Things } from "@earendil-works/pi-roam/v1/server";
import { MachineConnections } from "@earendil-works/pi-roam/v1/server/environments";
import { placeReachNow } from "@earendil-works/pi-roam/v1/server/files";
import { SessionRemoved } from "@earendil-works/pi-roam/v1/server/sessions";
import { type Park, readSnapshot } from "./cli.ts";
import { Waiting } from "./contract.ts";
import { Pause } from "./follow.ts";
import { type Reach, tickmarkr } from "./machine.ts";
import { runsPlugin } from "./plugin.ts";
import { type Told, Watch, WatchStore } from "./store.ts";

type WatchRow = Static<typeof Watch>;
type ToldRow = Static<typeof Told>;
type Kept = { readonly reach: Reach; readonly store: Reference<typeof WatchStore> };

/** One look at a folder, as a call of its own: what a look holds is let go with it, and not when the server stops. */
const Looker = runsPlugin.local("looker", {
	version: 1,
	params: {},
	members: { look: method(obj({ people: arr(Watch) })) },
});

const WHY = "A task of a tickmarkr run waits for a decision.";
const PASS_MS = 15_000;
/** A request nobody opened goes away by itself: the pane still offers the decision. */
const LASTS_MS = 24 * 60 * 60 * 1000;

/** Contributes the teller, and forgets what the plugin kept of a session or a person that went, to `host`. */
export function serveTeller(host: FacetHost<PiRoamPrincipal>): void {
	host.serve(Looker, (_params, self) => {
		const things = self.get(Things, {});
		const keep = self.registry(MachineConnections);
		const store = self.get(WatchStore, {});
		return {
			look: async ({ people }, ctx) => {
				await pass({ reach: { things, keep: keep.value }, store }, people, ctx);
				return null;
			},
		};
	});
	contribute(host, runsPlugin.id("teller"), (self) => {
		const store = self.get(WatchStore, {});
		const looker = self.get(Looker, {});
		self.contribute(SessionRemoved, async (session, ctx) => void (await store.forgetSession({ session }, ctx)));
		self.contribute(
			PersonsRemoved,
			async (persons, ctx) => void (await store.forgetPersons({ persons: [...persons] }, ctx)),
		);
		self.onLive(async (ctx) => {
			const pause = new Pause();
			/** The folders being looked at now. Each goes at its own pace: a slow machine holds up no other folder. */
			const looking = new Map<string, Promise<unknown>>();
			const failed = (error: unknown) => {
				if (ctx.abortSignal?.aborted !== true)
					reportError("tickmarkr: a folder's runs could not be followed", error, ctx);
			};
			while (ctx.abortSignal?.aborted !== true) {
				try {
					for (const [folder, people] of byFolder(await store.list({}, ctx))) {
						if (looking.has(folder)) continue;
						const look = looker
							.look({ people: [...people] }, ctx)
							.catch(failed)
							.finally(() => looking.delete(folder));
						looking.set(folder, look);
					}
				} catch (error) {
					failed(error);
				}
				await pause.wait(PASS_MS, ctx);
			}
			await Promise.all(looking.values());
		});
	});
}

/** The people told about each folder, whichever session they asked in. */
const byFolder = (watches: readonly WatchRow[]): ReadonlyMap<string, readonly WatchRow[]> =>
	Map.groupBy(watches, ({ machine, folder }) => JSON.stringify([machine, folder]));

/** One look at a folder: tells each of `people` about each task that waits and that they were not told about. */
async function pass({ reach, store }: Kept, people: readonly WatchRow[], ctx: Ctx<PiRoamPrincipal>): Promise<void> {
	/** Where each person is told: the first session they asked in that lets them use the machine now. */
	const where = new Map<PersonId, WatchRow>();
	for (const watch of people) {
		if (!where.has(watch.person) && (await mayUse(reach, watch, ctx))) where.set(watch.person, watch);
	}
	const [first] = where.values();
	if (first === undefined) return;
	const answer = await tickmarkr(reach, first, ["status", "--json"], ctx);
	const run = answer.kind === "ran" && answer.code === 0 ? readSnapshot(answer.stdout) : undefined;
	// Away, no run, or compiled again: this look can't say which tasks wait, so nobody is told and nothing told is forgotten.
	if (run === undefined || !run.comparable) return;
	const { machine, folder } = first;
	const known = await store.toldOf({ machine, folder }, ctx);
	/** A task that changed while it waited is another one to be told of. */
	const isFor = (told: ToldRow, park: Park) =>
		told.run === run.run &&
		told.task === park.task &&
		told.token === park.token &&
		told.definition === park.definition;
	const owed = run.parks.flatMap((park) => {
		const { task, token, definition } = park;
		if (token === null) return [];
		return [...where.values()]
			.filter(({ person }) => !known.some((told) => told.person === person && isFor(told, park)))
			.map((watch) => ({ ...watch, run: run.run, task, token, definition }));
	});
	for (const told of owed) {
		// The run took a while to read: meanwhile they may have turned this off, or lost the machine.
		if (!(await store.watching({ session: told.session, machine, folder, person: told.person }, ctx))) continue;
		if (!(await mayUse(reach, told, ctx))) continue;
		await raise(reach, told, ctx);
		await store.tell(told, ctx);
	}
	const over = known.filter((told) => !run.parks.some((park) => isFor(told, park)));
	if (over.length > 0) await store.forget({ told: over }, ctx);
}

/** Whether the person may use the machine at the session now. */
async function mayUse(
	{ things }: Reach,
	{ session, machine, person }: { readonly session: SessionId } & Pick<WatchRow, "machine" | "person">,
	ctx: Ctx<PiRoamPrincipal>,
): Promise<boolean> {
	return (
		(await placeReachNow(things, { workspace: session, machine }, { kind: "person", person }, ctx)).kind === "use"
	);
}

/** Puts the request in the person's Inbox. Raised again under the same key it is the same request. */
async function raise({ things }: Reach, { person, ...waiting }: ToldRow, ctx: Ctx<PiRoamPrincipal>): Promise<void> {
	await raiseAsServer(
		things,
		Waiting,
		{
			workspace: waiting.session,
			input: waiting,
			why: WHY,
			by: { kind: "plugin", plugin: runsPlugin.name },
			key: createHash("sha256")
				.update(JSON.stringify([waiting, person]))
				.digest("hex"),
			lasts: LASTS_MS,
			to: [person],
		},
		ctx,
	);
}
