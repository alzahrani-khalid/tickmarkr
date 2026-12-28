// Follows the newest run of one folder while someone looks: asks tickmarkr for its status every few seconds, keeps the last
// answer while the machine is away, and goes on asking until it is back. One follower per folder, shared by everyone there.

import { type Ctx, type FacetHost, method, obj, type PiRoamPrincipal } from "@earendil-works/pi-roam/v1";
import { Things } from "@earendil-works/pi-roam/v1/server";
import { MachineConnections } from "@earendil-works/pi-roam/v1/server/environments";
import { lookAgainIn, nextView, type View } from "./cli.ts";
import { At, Looked, ViewShown } from "./contract.ts";
import { tickmarkr } from "./machine.ts";
import { runsPlugin } from "./plugin.ts";

/** The newest run of a folder, live while held. Server code only: `Runs` checks who may see it. */
export const Follow = runsPlugin.local("follow", {
	version: 1,
	params: At,
	members: {
		view: ViewShown,
		/** Asks now, and answers once the view shows it. */
		refresh: method(obj({}), Looked),
	},
});

const READING: View = { kind: "reading" };

/** Serves `Follow` on `host`. */
export function serveFollow(host: FacetHost<PiRoamPrincipal>): void {
	host.serve(Follow, (at, self) => {
		const things = self.get(Things, {});
		const keep = self.registry(MachineConnections);
		const view = self.writable<View>(READING);
		const pause = new Pause();
		self.onLive(async (ctx) => {
			let failures = 0;
			while (ctx.abortSignal?.aborted !== true) {
				const asked = pause.takeAsked();
				const answer = await tickmarkr({ things, keep: keep.value }, at, ["status", "--json"], ctx);
				failures = answer.kind === "failed" ? failures + 1 : 0;
				view.set(nextView(view.value, answer));
				for (const done of asked) done();
				await pause.wait(lookAgainIn(view.value, failures), ctx);
			}
		});
		const looked = () => ({
			at: view.value.kind === "run" && view.value.lost === null ? view.value.run.observedAt : null,
		});
		return { view: self.derive([view], ([now]) => now), refresh: () => pause.ask().then(looked) };
	});
}

/** The wait between two looks, which a refresh cuts short. */
export class Pause {
	#asked: (() => void)[] = [];
	#wake: (() => void) | undefined;

	/** Resolves once a look that starts after this call has ended. */
	ask(): Promise<void> {
		return new Promise((resolve) => {
			this.#asked.push(resolve);
			this.#wake?.();
		});
	}

	/** Those waiting for the look that starts now. */
	takeAsked(): readonly (() => void)[] {
		const asked = this.#asked;
		this.#asked = [];
		return asked;
	}

	/** Waits `ms`, or until someone asks or `ctx` ends. */
	async wait(ms: number, ctx: Ctx<PiRoamPrincipal>): Promise<void> {
		if (this.#asked.length > 0) return;
		await new Promise<void>((resolve) => {
			const end = () => {
				clearTimeout(timer);
				ctx.abortSignal?.removeEventListener("abort", end);
				this.#wake = undefined;
				resolve();
			};
			const timer = setTimeout(end, ms);
			ctx.abortSignal?.addEventListener("abort", end, { once: true });
			this.#wake = end;
			if (ctx.abortSignal?.aborted === true) end();
		});
	}
}
