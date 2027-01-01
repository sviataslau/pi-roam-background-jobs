// The watcher of one background job: a Durable background task that looks at the job on its machine, wakes the agent
// once when the output first matches the job's pattern, records the exit in the conversation's document and wakes the
// agent with the exit state and the end of the output. It keeps no conversation busy, has no time limit and resumes
// after a worker restart. A job the agent stopped, or whose exit a tool already gave the model, ends without a message.

import type { Context } from "@earendil-works/pi-roam/v1";
import { inputDraft } from "@earendil-works/pi-roam/v1/harness";
import { defineTask, type TaskRuntime } from "@earendil-works/pi-roam/v1/worker";
import { type Job, JobsDoc } from "./contract.ts";
import { type Harness, look } from "./machine.ts";
import { jobsPlugin, PLUGIN_NAME } from "./plugin.ts";
import { publish } from "./publish.ts";
import { durationText, matcher, pollDelay } from "./remote.ts";

/** Most output text a wake message carries. */
export const WAKE_TAIL_BYTES = 3000;

/** How often a running job is told to the board again. */
const TELL_EVERY_MS = 30_000;

/** Looks that failed in a row (the machine unreachable) before the pause between looks grows to a minute. */
const PATIENT_AFTER = 5;

export type WatchInput = { jobId: string };
export type WatchState = {
	phase: "watch";
	offset: number;
	carry: string;
	failures: number;
	gone: number;
	held?: boolean;
	/** When the board was last told of this job. */
	toldAt?: number;
};

type Runtime = TaskRuntime<WatchInput, WatchState, null, object>;

/** The name the agent knows a job by in messages. */
function label(job: Job): string {
	return job.name === undefined ? job.id : `${job.id} (${job.name})`;
}

/** The message a finished job sends. */
export function exitText(job: Job, tail: string): string {
	const state =
		job.status === "lost"
			? "is gone without an exit code (its machine may have restarted)"
			: `exited with code ${job.exitCode ?? "unknown"}`;
	const lines = [
		`Background job ${label(job)} ${state} after ${durationText((job.endedAt ?? job.startedAt) - job.startedAt)}: ${job.command}`,
	];
	if (tail.trim() !== "") lines.push("", "The end of its output:", "", tail.trim());
	lines.push("", `job_output with id ${job.id} reads more.`);
	return lines.join("\n");
}

/** The message a pattern's first match sends. */
export function matchText(job: Job, line: string, elapsedMs: number): string {
	return [
		`Background job ${label(job)} printed a line matching ${JSON.stringify(job.notify)} after ${durationText(elapsedMs)} and keeps running:`,
		"",
		line,
		"",
		`job_output with id ${job.id} reads its output; it will wake you again when it exits.`,
	].join("\n");
}

async function wake(runtime: Runtime, context: Context, text: string, requestId: string): Promise<void> {
	const conversation = await runtime.conversation(runtime.conversationId, context);
	if (conversation === undefined) return;
	const author = { kind: "plugin" as const, plugin: PLUGIN_NAME, name: "background-jobs" };
	await conversation.submit(
		{ ...inputDraft(author as never, text, []), whenBusy: "steer" as const, requestId } as never,
		context,
	);
}

async function done(runtime: Runtime, context: Context): Promise<void> {
	await runtime.commit(() => ({ status: "terminal", outcome: { status: "completed", result: null } }), context);
}

/** The watcher task, over the session's harness. */
export function watchTask(harness: Harness) {
	/** Wakes the agent with an ended job's exit state and the end of its output. */
	async function sendExit(runtime: Runtime, context: Context, job: Job): Promise<void> {
		const tail = await look(harness, job, { latest: WAKE_TAIL_BYTES }, context as never, WAKE_TAIL_BYTES);
		const text = tail.ok ? tail.snapshot.text : `(its output could not be read: ${tail.error})`;
		await wake(runtime, context, exitText(job, text), `background-jobs:${job.id}:exit`);
	}

	return defineTask<WatchInput, WatchState, null, object>({
		name: jobsPlugin.id("watch"),
		version: 1,
		initial: () => ({ phase: "watch", offset: 0, carry: "", failures: 0, gone: 0 }),
		phases: {
			watch: async (task, runtime, context) => {
				const { jobId } = task.input;
				const state = task.state.checkpoint;
				const doc = await runtime.snapshot(JobsDoc, runtime.conversationId, context);
				const job = doc?.jobs.find((entry) => entry.id === jobId);
				const now = runtime.now();
				if (state.held === true && job !== undefined && job.status !== "stopped" && job.reported !== true) {
					// The exit is recorded; a job_wait call was waiting for it. Once that call is over without having given
					// the exit to the model (it timed out a moment before, or was cut off), the message goes out after all.
					if ((job.waitingUntil ?? 0) > now) {
						await runtime.sleepUntil(now + 500, state, context);
						return;
					}
					await sendExit(runtime, context, job);
					await done(runtime, context);
					return;
				}
				if (job === undefined || job.status !== "running") {
					await done(runtime, context);
					return;
				}
				// The board hears of a running job twice a minute, so a restarted server shows it again.
				let toldAt = state.toldAt ?? 0;
				if (now - toldAt > TELL_EVERY_MS) {
					await publish(doc, runtime.conversationId, now, context);
					toldAt = now;
				}
				const seen = await look(harness, job, { offset: state.offset }, context as never);
				if (!seen.ok) {
					// The machine can't be reached now: keep watching, more patiently, for as long as it takes.
					const failures = state.failures + 1;
					const pause = failures > PATIENT_AFTER ? 60_000 : pollDelay(now - job.startedAt);
					await runtime.sleepUntil(now + pause, { ...state, failures, toldAt }, context);
					return;
				}
				const { snapshot } = seen;
				let carry = state.carry;
				let notified = job.notified === true;
				if (job.notify !== undefined && !notified && snapshot.text !== "") {
					const text = carry + snapshot.text;
					const line = matcher(job.notify)(text);
					if (line !== undefined) {
						notified = true;
						await runtime.commit(async (tx) => {
							const found = (await tx.doc(JobsDoc, runtime.conversationId)).jobs.find((entry) => entry.id === jobId);
							if (found !== undefined) found.notified = true;
						}, context);
						if (snapshot.state === "running") {
							await wake(runtime, context, matchText(job, line, now - job.startedAt), `background-jobs:${jobId}:match`);
						}
					}
					// The last, unfinished line is matched again with what follows it.
					carry = text.slice(Math.max(text.lastIndexOf("\n") + 1, text.length - 4096));
				}
				const next = { phase: "watch" as const, offset: snapshot.next, carry, failures: 0, gone: 0, toldAt };
				// More output than one look reads: catch up before deciding anything.
				if (snapshot.next < snapshot.size) {
					await runtime.sleepUntil(now, next, context);
					return;
				}
				if (snapshot.state === "running") {
					await runtime.sleepUntil(now + pollDelay(now - job.startedAt), next, context);
					return;
				}
				// Gone without an exit code: the wrapper writes it a moment after the command ends, so look twice more.
				if (snapshot.state === "gone" && state.gone < 2) {
					await runtime.sleepUntil(now + 500, { ...next, gone: state.gone + 1 }, context);
					return;
				}
				let ended: Job | undefined;
				await runtime.commit(async (tx) => {
					const found = (await tx.doc(JobsDoc, runtime.conversationId)).jobs.find((entry) => entry.id === jobId);
					if (found === undefined) return;
					if (found.status === "running") {
						found.status =
							snapshot.state === "exit" ? "exited" : snapshot.state === "stopped" ? "stopped" : "lost";
						if (snapshot.exitCode !== undefined) found.exitCode = snapshot.exitCode;
						found.endedAt = now;
					}
					// A copy that outlives the commit, its nested values too.
					ended = JSON.parse(JSON.stringify(found)) as Job;
				}, context);
				await publish(await runtime.snapshot(JobsDoc, runtime.conversationId, context), runtime.conversationId, now, context);
				if (ended !== undefined && ended.status !== "stopped" && ended.reported !== true) {
					if ((ended.waitingUntil ?? 0) > now) {
						await runtime.sleepUntil(now + 500, { ...next, held: true }, context);
						return;
					}
					await sendExit(runtime, context, ended);
				}
				await done(runtime, context);
			},
		},
		abort: async (_task, runtime, context) => {
			// The watcher ends; the job itself keeps running on its machine until it exits or job_stop stops it.
			await runtime.commit(() => ({ status: "terminal", outcome: { status: "aborted" } }), context);
		},
	});
}
