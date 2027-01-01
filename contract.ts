// The conversation's background jobs, one Durable document per conversation: each job's command, where it runs (the
// machine and folder the conversation worked at when it started), its folder on that machine (log, exit code, pid),
// its state, and what the agent was already told, so nothing is reported twice.

import { defineDoc } from "@earendil-works/pi-roam/v1/worker";
import { jobsPlugin } from "./plugin.ts";

/** Running; ended with an exit code; stopped by the agent; or gone without an exit code (the machine restarted). */
export type JobStatus = "running" | "exited" | "stopped" | "lost";

export type Job = {
	id: string;
	name?: string;
	command: string;
	/** The location it started at: `{ machine, folder }`, as the harness gives it. */
	location: { machine: string; folder: string };
	cwd: string;
	/** Its folder on the machine, holding the log and lifecycle markers. */
	dir: string;
	/** The POSIX process group leader or Windows supervisor. */
	pid: number;
	startedAt: number;
	endedAt?: number;
	status: JobStatus;
	exitCode?: number;
	/** A pattern that wakes the agent once, when the output first matches it. */
	notify?: string;
	notified?: boolean;
	/** Hold the exit message until then while job_wait or job_stop handles the outcome. */
	waitingUntil?: number;
	/** The exit was already given to the model by a tool: no wake message for it. */
	reported?: boolean;
};

export type JobsState = { jobs: Job[]; nextId: number; token?: string };

export const JobsDoc = defineDoc<JobsState>({
	kind: jobsPlugin.id("jobs"),
	version: 1,
	scope: "conversation",
	history: "latest",
	fork: "initial",
	initial: () => ({ jobs: [], nextId: 1 }),
	checkpointWhen: () => true,
});
