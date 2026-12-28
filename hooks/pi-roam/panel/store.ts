// What the plugin keeps: who asked to be told about which folder's runs, and which waiting tasks they were told about. Nothing of
// a run itself.

import {
	and,
	arr,
	bool,
	eq,
	type FacetHost,
	inArray,
	method,
	obj,
	PersonId,
	type PiRoamPrincipal,
	queries,
	query,
	SessionId,
	type Static,
	str,
} from "@earendil-works/pi-roam/v1";
import type { MachineId } from "@earendil-works/pi-roam/v1/environments";
import { At } from "./contract.ts";
import { runsPlugin } from "./plugin.ts";

/** Who is told about which folder. */
const Mine = { ...At, person: PersonId };
/** The same as columns: a table takes no bounds, and every write came through `Mine` or `At`. */
const watchFields = { session: SessionId, machine: str<MachineId>(), folder: str(), person: PersonId };
export const Watch = obj(watchFields);

/** A waiting task a person was told about, in the Inbox of `session`. Sessions in one folder share it: one request, not one each. */
const toldFields = { ...watchFields, run: str(), task: str(), token: str(), definition: str() };
export const Told = obj(toldFields);

const Folder = { machine: At.machine, folder: At.folder };

/** The plugin's store. */
export const WatchStore = runsPlugin.local("store", {
	version: 1,
	params: {},
	members: {
		watches: queries(obj({ person: PersonId }), { one: obj(Mine) }),
		/** Everyone told, whole. */
		list: method(obj({}), arr(Watch)),
		/** Whether `person` is told about the folder, as asked in `session`. */
		watching: method(obj(Mine), bool()),
		/** Sets it. Safe to repeat. */
		set: method(obj({ ...Mine, on: bool() })),
		/** What people were told of a folder's waiting tasks. */
		toldOf: method(obj(Folder), arr(Told)),
		tell: method(Told),
		forget: method(obj({ told: arr(Told) })),
		forgetSession: method(obj({ session: SessionId })),
		forgetPersons: method(obj({ persons: arr(PersonId) })),
	},
});

const Watches = runsPlugin.table("watches", {
	version: 1,
	columns: watchFields,
	key: ["session", "machine", "folder", "person"],
});
const Tellings = runsPlugin.table("told", {
	version: 1,
	columns: toldFields,
	key: ["machine", "folder", "person", "run", "task", "token", "definition"],
});

/** Every row of `rows`: a few per person and folder. */
async function all<T>(rows: AsyncIterable<T>): Promise<T[]> {
	const found: T[] = [];
	for await (const row of rows) found.push(row);
	return found;
}

/** Serves `WatchStore` on `host`. */
export function serveStore(host: FacetHost<PiRoamPrincipal>): void {
	host.serve(WatchStore, (_params, self) => {
		const watches = self.table(Watches);
		const tellings = self.table(Tellings);
		/** The key. */
		const one = ({ session, machine, folder, person }: Static<typeof Watch>) =>
			query(Watches).where((row) =>
				and(eq(row.session, session), eq(row.machine, machine), eq(row.folder, folder), eq(row.person, person)),
			);
		return {
			watches: self.queries(watches, { map: ({ person }) => ({ person }), reads: ["person"] }, { one }),
			list: (_args, ctx) => self.tx((tx) => all(tx.rows(watches, query(Watches))), ctx),
			watching: (mine, ctx) => self.tx(async (tx) => (await all(tx.rows(watches, one(mine)))).length > 0, ctx),
			set: ({ on, ...mine }, ctx) =>
				self.tx(async (tx) => {
					if (on) tx.put(watches, mine);
					else tx.delete(watches, mine);
					return null;
				}, ctx),
			// The key's first part.
			toldOf: ({ machine, folder }, ctx) =>
				self.tx(
					(tx) =>
						all(
							tx.rows(
								tellings,
								query(Tellings).where((row) => and(eq(row.machine, machine), eq(row.folder, folder))),
							),
						),
					ctx,
				),
			tell: (told, ctx) =>
				self.tx(async (tx) => {
					tx.put(tellings, told);
					return null;
				}, ctx),
			forget: ({ told }, ctx) =>
				self.tx(async (tx) => {
					for (const { session: _, ...key } of told) tx.delete(tellings, key);
					return null;
				}, ctx),
			forgetSession: ({ session }, ctx) =>
				self.tx(async (tx) => {
					tx.deleteWhere(watches, (row) => eq(row.session, session));
					tx.deleteWhere(tellings, (row) => eq(row.session, session));
					return null;
				}, ctx),
			forgetPersons: ({ persons }, ctx) =>
				self.tx(async (tx) => {
					tx.deleteWhere(watches, (row) => inArray(row.person, persons));
					tx.deleteWhere(tellings, (row) => inArray(row.person, persons));
					return null;
				}, ctx),
		};
	});
}
