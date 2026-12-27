// A conversation's jobs told to the server's board, for the page. Best effort: a job runs and wakes its agent whether
// or not the board hears of it, and the watcher tells it again within half a minute.

import type { Context } from "@earendil-works/pi-roam/v1";
import { chord } from "@earendil-works/pi-roam/v1/worker";
import { JobsReport, type ReportedJob } from "./board.ts";
import type { JobsState } from "./contract.ts";

/** Finished jobs are reported for this long after they ended. */
const REPORTED_AFTER_END_MS = 60 * 60_000;

/** The jobs of `doc` the board shows: the running ones, and those that ended in the last hour. */
export function reportable(doc: JobsState | undefined, now: number): ReportedJob[] {
	const jobs: ReportedJob[] = [];
	for (const job of doc?.jobs ?? []) {
		if (job.status !== "running" && now - (job.endedAt ?? now) > REPORTED_AFTER_END_MS) continue;
		jobs.push({
			id: job.id,
			...(job.name === undefined ? {} : { name: job.name }),
			command: job.command.slice(0, 500),
			status: job.status,
			...(job.exitCode === undefined ? {} : { exitCode: job.exitCode }),
			startedAt: job.startedAt,
			...(job.endedAt === undefined ? {} : { endedAt: job.endedAt }),
		});
	}
	return jobs;
}

/** Tells the board `conversation`'s jobs as `doc` has them. Never throws. */
export async function publish(doc: JobsState | undefined, conversation: unknown, now: number, context: Context): Promise<void> {
	try {
		const jobs = reportable(doc, now);
		await chord(async (ctx) => (await ctx.get(JobsReport, {})).report({ conversation: String(conversation), jobs }, ctx), context);
	} catch (error) {
		console.warn("background jobs: the board was not told:", error instanceof Error ? error.message : error);
	}
}
