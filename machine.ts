// A job's machine, reached through the session's harness: the environment at the location the job started at, so a
// job on an SSH host or a Radius machine is watched and stopped there, wherever the conversation works now.

import type { OpenHarness } from "@earendil-works/pi-roam/v1/worker/harness";
import { type JobSnapshot, parseStatus, READ_LOG, STATUS_SCRIPT } from "./remote.ts";
import { WINDOWS_STATE } from "./windows.ts";

/** A drive-rooted path or UNC share, not a drive-relative path like C:work. */
function windowsPath(path: string): boolean {
	return /^(?:[a-z]:[\\/]|\\\\[^\\/]+[\\/][^\\/]+)/i.test(path);
}

/** The harness as a part holds it: open once the session has one. */
export type Harness = { readonly value: OpenHarness | undefined };

/** Most bytes of a log one look reads. */
export const READ_BYTES = 64 * 1024;

/** Runs `script` at `location` with `vars`, answering what it printed, or why it couldn't run. */
export async function runAt(
	harness: Harness,
	location: { machine: string; folder: string },
	script: string | { windows: string; posix: string },
	vars: Record<string, string>,
	context: never,
): Promise<{ ok: true; output: string; exitCode: number } | { ok: false; error: string }> {
	try {
		const open = harness.value;
		if (open === undefined) return { ok: false, error: "the session's harness is not open yet" };
		const env = await open.env(location as never, context);
		if (env === undefined) return { ok: false, error: "the job's machine is not available to this session now" };
		// Ask the selected environment, not the worker OS or the caller's cwd override.
		const folder = await env.absolutePath(".", context);
		if (!folder.ok) return { ok: false, error: folder.error.message };
		const windows = windowsPath(folder.value);
		if (vars.JOB_CWD !== undefined && !(windows ? windowsPath(vars.JOB_CWD) : vars.JOB_CWD.startsWith("/"))) {
			return { ok: false, error: "cwd must be a full path on the job's machine" };
		}
		let output = "";
		const result = await env.exec(
			typeof script === "string" ? script : windows ? script.windows : script.posix,
			{
				env: vars,
				inheritEnv: true,
				onOutput: (text: string, _context: unknown, info: { stream: string }) => {
					if (info.stream === "stdout") output += text;
				},
			} as never,
			context,
		);
		if (!result.ok) return { ok: false, error: String((result.error as { message?: string }).message ?? result.error) };
		return { ok: true, output, exitCode: result.value.exitCode };
	} catch (error) {
		return { ok: false, error: error instanceof Error ? error.message : String(error) };
	}
}

/** A job as its machine sees it now, with a piece of its log (`from` a byte offset, or the newest `latest` bytes). */
export async function look(
	harness: Harness,
	job: { location: { machine: string; folder: string }; dir: string; pid: number },
	piece: { offset: number } | { latest: number },
	context: never,
	max = READ_BYTES,
): Promise<{ ok: true; snapshot: JobSnapshot } | { ok: false; error: string }> {
	const vars: Record<string, string> = { JOB_DIR: job.dir, JOB_PID: String(job.pid), JOB_MAX: String(max) };
	if ("latest" in piece) vars.JOB_LATEST = String(piece.latest);
	else vars.JOB_OFFSET = String(piece.offset);
	const ran = await runAt(
		harness,
		job.location,
		{ windows: WINDOWS_STATE + READ_LOG, posix: STATUS_SCRIPT },
		vars,
		context,
	);
	if (!ran.ok) return ran;
	const snapshot = parseStatus(ran.output);
	if (snapshot === undefined) return { ok: false, error: "the job's machine answered nothing readable" };
	return { ok: true, snapshot };
}
