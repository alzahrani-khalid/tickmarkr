// Runs tickmarkr on a machine, in a folder, and answers what it printed. Its arguments travel as arguments, never as shell
// text, so nothing in a run's name, a path or a person's words is read as a command.

import { type Ctx, type PiRoamPrincipal, type Reference, type SessionId, withCancel } from "@earendil-works/pi-roam/v1";
import type { MachineId } from "@earendil-works/pi-roam/v1/environments";
import { placedFolder, type Things } from "@earendil-works/pi-roam/v1/server";
import { type MachineKeep, reachMachine } from "@earendil-works/pi-roam/v1/server/environments";
import { type Answer, type Failure, LAUNCH } from "./cli.ts";

/** Where a run is: a folder on a machine, reached at a session. */
export type Place = { readonly session: SessionId; readonly machine: MachineId; readonly folder: string };

/** What reaching a machine takes: the World, and the keeper of its connections. */
export type Reach = { readonly things: Reference<typeof Things>; readonly keep: MachineKeep };

const TIMEOUT_SECONDS = 60;
/** For all of it, connecting included: a machine that never answers holds nobody up for longer. */
const DEADLINE_MS = 90_000;
/** More than the status or the report of a long run takes. */
const OUTPUT_MAX = 4 * 1024 * 1024;

/** What `tickmarkr <args>` answers in `at`'s folder. */
export async function tickmarkr(
	reach: Reach,
	at: Place,
	args: readonly string[],
	ctx: Ctx<PiRoamPrincipal>,
): Promise<Answer> {
	const run = withCancel(ctx);
	const progress: Progress = { started: false, cut: false };
	let timer: NodeJS.Timeout | undefined;
	const late = new Promise<Answer>((resolve) => {
		timer = setTimeout(() => {
			resolve({ kind: "failed", why: "slow", started: progress.started });
			run.cancel(new Error("tickmarkr: no answer in time"));
		}, DEADLINE_MS);
	});
	const answered = started(reach, at, args, progress, run);
	// When the deadline answers, whatever this still comes to is nobody's.
	answered.catch(() => undefined);
	try {
		return await Promise.race([answered, late]);
	} finally {
		clearTimeout(timer);
		run.cancel(new Error("tickmarkr: answered"));
	}
}

type Progress = { started: boolean; cut: boolean };

async function started(
	{ things, keep }: Reach,
	at: Place,
	args: readonly string[],
	progress: Progress,
	{ context, cancel }: ReturnType<typeof withCancel>,
): Promise<Answer> {
	const failed = (why: Failure): Answer => ({ kind: "failed", why, started: progress.started });
	const host = await reachMachine(things, keep, at.session, at.machine, context).catch(() => undefined);
	context.abortSignal?.throwIfAborted();
	if (host === undefined) return failed("unreachable");
	const folder = await placedFolder(host.env, at.folder, context);
	if (!folder.ok) return failed("noFolder");
	const said = { stdout: "", stderr: "" };
	progress.started = true;
	const ended = await host.env.exec(
		["/bin/sh", "-c", LAUNCH, "tickmarkr", ...args],
		{
			cwd: folder.value,
			timeout: TIMEOUT_SECONDS,
			onOutput: (text, _context, { stream }) => {
				if (progress.cut) return;
				said[stream === "stderr" ? "stderr" : "stdout"] += text;
				if (said.stdout.length + said.stderr.length <= OUTPUT_MAX) return;
				progress.cut = true;
				cancel(new Error("tickmarkr: output bound reached"));
			},
		},
		context,
	);
	if (progress.cut) return failed("tooMuch");
	context.abortSignal?.throwIfAborted();
	if (!ended.ok) return failed(ended.error.code === "timeout" ? "slow" : "unreachable");
	return ended.value.exitCode === 127 ? { kind: "missing" } : { kind: "ran", code: ended.value.exitCode, ...said };
}
