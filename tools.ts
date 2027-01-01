// The agents' job tools: job_start runs a command detached on the machine the conversation works on and answers at
// once; job_output reads its log; job_wait waits for jobs inside one call; job_stop stops one; job_list lists them.
// A watcher per job (watch-task.ts) wakes the agent when it exits or its output matches, so no call has to wait.

import { randomUUID } from "node:crypto";
import { arr, described, num, obj, oneOf, opt, str } from "@earendil-works/pi-roam/v1";
import { conversationKey } from "@earendil-works/pi-roam/v1/harness";
import { defineTool } from "@earendil-works/pi-roam/v1/worker/harness";
import { type Job, JobsDoc, type JobsState } from "./contract.ts";
import { type Harness, look, runAt } from "./machine.ts";
import { publish } from "./publish.ts";
import { durationText, parseStart, REMOVE_SCRIPT, START_SCRIPT, STOP_SCRIPT } from "./remote.ts";
import { WINDOWS_START, WINDOWS_STOP } from "./windows.ts";

/** What the agents are told about the tools, in every request. */
export const GUIDANCE = [
	"job_start runs a shell command detached in the background on the machine you work on and answers at once with a job id (job-1, job-2, ...).",
	"Use it for anything that takes long or has to keep running: a build, a test suite, a benchmark, a deploy, a dev server, a watcher, or a plain wait (job_start with `sleep 600` is a ten-minute timer).",
	"Never sleep or poll in bash to wait for something. Start the job, tell the person what you started, do other work or end your turn: when the job exits, a message with its exit code and the end of its output wakes you, however long it ran.",
	"`notify` on job_start also wakes you once when the output first matches a pattern (a server printing \"ready\", a build printing \"error\"), while the job keeps running.",
	"job_output reads a job's log, job_stop stops it, job_list lists them; job_wait waits inside one call, only when you need the result within this turn.",
].join(" ");

const MAX_WAIT_SECONDS = 3600;
const DEFAULT_WAIT_SECONDS = 60;
const TAIL_BYTES = 2000;
const KEPT_FINISHED = 30;

type Api = {
	readonly conversationId: never;
	now(): number;
	commit(change: (tx: { doc(kind: typeof JobsDoc, id: never): Promise<JobsState> }) => Promise<void>, context: never): Promise<unknown>;
	snapshot(kind: typeof JobsDoc, id: never, context: never): Promise<JobsState | undefined>;
	createTask(task: unknown, input: unknown, options: unknown, context: never): Promise<unknown>;
};

function answer(text: string, details: Record<string, unknown> = {}) {
	return { output: [{ type: "text" as const, text }], details: details as never };
}

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
	return new Promise((resolve) => {
		if (signal?.aborted) return resolve();
		const timer = setTimeout(resolve, ms);
		signal?.addEventListener(
			"abort",
			() => {
				clearTimeout(timer);
				resolve();
			},
			{ once: true },
		);
	});
}

function stateText(job: Job): string {
	if (job.status === "running") return "running";
	if (job.status === "stopped") return "stopped";
	if (job.status === "lost") return "gone without an exit code";
	return `exited with code ${job.exitCode ?? "unknown"}`;
}

function line(job: Job, now: number): string {
	const took = durationText((job.endedAt ?? now) - job.startedAt);
	return `${job.id}${job.name === undefined ? "" : ` (${job.name})`} [${stateText(job)}, ${took}] ${job.command}`;
}

async function change(api: Api, context: never, id: string, patch: (job: Job) => void): Promise<Job | undefined> {
	let found: Job | undefined;
	await api.commit(async (tx) => {
		const job = (await tx.doc(JobsDoc, api.conversationId)).jobs.find((entry) => entry.id === id);
		if (job === undefined) return;
		patch(job);
		found = JSON.parse(JSON.stringify(job)) as Job;
	}, context);
	return found;
}

/** Let the tool report a racing exit. A hold expires even if the call is interrupted. */
async function holdExit(api: Api, context: never, id: string, until: number) {
	await change(api, context, id, (entry) => {
		entry.waitingUntil = Math.max(entry.waitingUntil ?? 0, until);
	});
}

async function jobOf(api: Api, context: never, id: string): Promise<Job | undefined> {
	return (await api.snapshot(JobsDoc, api.conversationId, context))?.jobs.find((job) => job.id === id);
}

/** A running job's state on its machine now, recorded when it ended; the job as it stands after. */
async function refreshed(harness: Harness, api: Api, context: never, job: Job, reported: boolean): Promise<Job> {
	if (job.status !== "running") return job;
	const seen = await look(harness, job, { latest: 0 }, context, 0);
	if (!seen.ok || seen.snapshot.state === "running") return job;
	const { snapshot } = seen;
	// Gone without an exit code may be the wrapper still writing it: the watcher settles that, a moment later.
	if (snapshot.state === "gone") return job;
	if (snapshot.state === "stopped") return { ...job, status: "stopped", endedAt: api.now() };
	const now = api.now();
	const ended: Job = { ...job, status: "exited", exitCode: snapshot.exitCode ?? -1, endedAt: now };
	// Recording the exit is the watcher's, with its message; a tool records it only when it tells the model itself.
	if (!reported) return ended;
	return (
		(await change(api, context, job.id, (entry) => {
			if (entry.status === "running") {
				entry.status = "exited";
				entry.exitCode = ended.exitCode;
				entry.endedAt = now;
			}
			entry.reported = true;
		})) ?? ended
	);
}

/** Tells the board the conversation's jobs as they stand now. */
async function tell(api: Api, context: never): Promise<void> {
	await publish(await api.snapshot(JobsDoc, api.conversationId, context), api.conversationId, api.now(), context);
}

/** The job tools, over the session's harness and the watcher task. */
export function jobTools(harness: Harness, watch: unknown) {
	const start = defineTool({
		name: "job_start",
		direct: true,
		description:
			"Run a shell command detached in the background on the machine you work on, with no time limit, and answer at once with a job id. " +
			"When it exits, a message with its exit code and the end of its output wakes you; do not wait or poll for it. " +
			"Use for builds, test suites, benchmarks, deploys, dev servers, watchers, and timers (`sleep 600`).",
		parameters: obj({
			command: described(str(), "The shell command to run (bash where the machine has it)."),
			name: opt(described(str(), "A short name for the job, shown in lists and messages.")),
			cwd: opt(described(str(), "The folder to run in, a full path; default: your working folder.")),
			notify: opt(
				described(str(), "A JavaScript regular expression (or plain text): also wake you once when a line of the output first matches, while the job keeps running."),
			),
		}),
		execute: async (args, rawApi, rawContext) => {
			const api = rawApi as unknown as Api;
			const context = rawContext as never;
			const command = typeof args.command === "string" ? args.command : "";
			if (command.trim() === "") return answer("job_start: `command` is required.", { ok: false });
			const open = harness.value;
			if (open === undefined) return answer("job_start: the session's harness is not open yet; try again.", { ok: false });
			const location = (await open.location(conversationKey(api.conversationId), context)) as
				| { machine: string; folder: string }
				| undefined;
			if (location === undefined) return answer("job_start: this conversation works on no machine.", { ok: false });
			const cwd = typeof args.cwd === "string" && args.cwd !== "" ? args.cwd : location.folder;
			const notify = typeof args.notify === "string" && args.notify !== "" ? args.notify : undefined;
			const name = typeof args.name === "string" && args.name.trim() !== "" ? args.name.trim().slice(0, 60) : undefined;

			let id = "";
			let token = "";
			await api.commit(async (tx) => {
				const doc = await tx.doc(JobsDoc, api.conversationId);
				if (typeof doc.token !== "string" || doc.token === "") doc.token = randomUUID();
				token = doc.token;
				id = `job-${doc.nextId}`;
				doc.nextId += 1;
			}, context);

			const ran = await runAt(
				harness,
				location,
				{ windows: WINDOWS_START, posix: START_SCRIPT },
				{ JOB_TOKEN: token, JOB_ID: id, JOB_CMD: command, JOB_CWD: cwd },
				context,
			);
			const started = ran.ok ? parseStart(ran.output) : undefined;
			if (started === undefined) {
				const why = ran.ok ? `the machine answered exit code ${ran.exitCode}` : ran.error;
				return answer(`job_start: could not start the job: ${why}.`, { ok: false });
			}
			const job: Job = {
				id,
				...(name === undefined ? {} : { name }),
				command,
				location: { machine: location.machine, folder: location.folder },
				cwd,
				dir: started.dir,
				pid: started.pid,
				startedAt: api.now(),
				status: "running",
				...(notify === undefined ? {} : { notify }),
			};
			const dropped: Job[] = [];
			await api.commit(async (tx) => {
				const doc = await tx.doc(JobsDoc, api.conversationId);
				doc.jobs.push(job);
				// The oldest finished jobs go once there are many; their folders are removed below.
				const finished = doc.jobs.filter((entry) => entry.status !== "running");
				for (const old of finished.slice(0, Math.max(0, finished.length - KEPT_FINISHED))) {
					dropped.push(JSON.parse(JSON.stringify(old)) as Job);
					doc.jobs.splice(doc.jobs.indexOf(old), 1);
				}
			}, context);
			await api.createTask(watch, { jobId: id }, { ownership: { kind: "conversation" }, background: true, key: `background-jobs:${id}` }, context);
			for (const old of dropped) await runAt(harness, old.location, REMOVE_SCRIPT, { JOB_DIR: old.dir }, context);
			await tell(api, context);

			const also = notify === undefined ? "" : ` or prints a line matching ${JSON.stringify(notify)}`;
			return answer(
				`Started background job ${id}: ${command}\nA message will wake you when it exits${also}. Do not wait for it: continue with other work or end your turn.`,
				{ ok: true, id },
			);
		},
	});

	const output = defineTool({
		name: "job_output",
		direct: true,
		description:
			"Read a background job's output (stdout and stderr together): the newest bytes by default, or from a byte `offset` " +
			"(pass the previous answer's next offset to read on); `filter` keeps only the lines matching a JavaScript regular expression.",
		parameters: obj({
			id: described(str(), "The job's id (job-1, job-2, ...)."),
			offset: opt(described(num(), "Read from this byte offset instead of the newest bytes.")),
			bytes: opt(described(num(), "The most bytes to read (default 8000, at most 64000).")),
			filter: opt(described(str(), "Only the lines matching this JavaScript regular expression.")),
		}),
		execute: async (args, rawApi, rawContext) => {
			const api = rawApi as unknown as Api;
			const context = rawContext as never;
			const id = typeof args.id === "string" ? args.id : "";
			const known = await jobOf(api, context, id);
			if (known === undefined) return answer(`Unknown job ${id}. job_list lists the jobs.`, { ok: false });
			const max = Math.min(64_000, Math.max(1, typeof args.bytes === "number" ? Math.floor(args.bytes) : 8000));
			const piece = typeof args.offset === "number" ? { offset: Math.max(0, Math.floor(args.offset)) } : { latest: max };
			const seen = await look(harness, known, piece, context, max);
			if (!seen.ok) return answer(`job_output: ${seen.error}.`, { ok: false });
			const job = await refreshed(harness, api, context, known, false);
			let text = seen.snapshot.text;
			if (typeof args.filter === "string" && args.filter !== "") {
				let expression: RegExp;
				try {
					expression = new RegExp(args.filter);
				} catch {
					return answer("job_output: `filter` is not a regular expression.", { ok: false });
				}
				text = text
					.split("\n")
					.filter((entry) => expression.test(entry))
					.join("\n");
			}
			const { from, next, size } = seen.snapshot;
			const head = `${job.id} (${stateText(job)}): bytes ${from} to ${next} of ${size}${next < size ? `; next offset ${next}` : ""}`;
			return answer(`${head}\n\n${text.trimEnd()}`, { ok: true, id: job.id, status: job.status, nextOffset: next, size });
		},
	});

	const wait = defineTool({
		name: "job_wait",
		direct: true,
		description:
			`Wait inside this call for background jobs to end: any (default) or all of the given ids, for up to ${MAX_WAIT_SECONDS} seconds. ` +
			"Only when you need the result within this turn; otherwise end your turn and let the job's message wake you. " +
			"Answers each job's state and the end of its output; a timeout answers what is there.",
		parameters: obj({
			ids: described(arr(str()), "The jobs' ids (job-1, job-2, ...)."),
			mode: opt(described(oneOf("any", "all"), "Wait for any (default) or all of them.")),
			timeout: opt(described(num(), `The longest wait in seconds (default ${DEFAULT_WAIT_SECONDS}, at most ${MAX_WAIT_SECONDS}).`)),
		}),
		execute: async (args, rawApi, rawContext) => {
			const api = rawApi as unknown as Api;
			const context = rawContext as never;
			const asked = (Array.isArray(args.ids) ? args.ids : []).map(String).filter((id) => id !== "");
			if (asked.length === 0) return answer("job_wait: `ids` is required.", { ok: false });
			const all = args.mode === "all";
			const seconds = Math.min(MAX_WAIT_SECONDS, Math.max(1, typeof args.timeout === "number" && args.timeout > 0 ? args.timeout : DEFAULT_WAIT_SECONDS));
			const deadline = api.now() + seconds * 1000;
			const signal = (rawContext as { abortSignal?: AbortSignal }).abortSignal;
			const jobs = async () => {
				const doc = await api.snapshot(JobsDoc, api.conversationId, context);
				return asked.map((id) => doc?.jobs.find((job) => job.id === id)).filter((job): job is Job => job !== undefined);
			};
			// Said before waiting, so a watcher that sees an exit meanwhile leaves the telling to this call.
			for (const id of asked) await holdExit(api, context, id, deadline + 5000);
			let found = await jobs();
			const unknown = asked.filter((id) => !found.some((job) => job.id === id));
			const ended = (list: Job[]) => {
				const over = list.filter((job) => job.status !== "running").length;
				return list.length === 0 || (all ? over === list.length : over > 0);
			};
			while (!ended(found) && api.now() < deadline && !signal?.aborted) {
				await sleep(1000, signal);
				found = await jobs();
			}
			const now = api.now();
			const parts: string[] = [];
			for (const job of found) {
				await change(api, context, job.id, (entry) => {
					if (job.status !== "running") entry.reported = true;
					if (entry.waitingUntil === deadline + 5000) delete entry.waitingUntil;
				});
				const tail = await look(harness, job, { latest: TAIL_BYTES }, context, TAIL_BYTES);
				parts.push(
					`${line(job, now)}\ncwd: ${job.cwd}${tail.ok && tail.snapshot.text.trim() !== "" ? `\n${tail.snapshot.text.trim()}` : ""}`,
				);
			}
			for (const id of unknown) parts.push(`${id}: unknown job`);
			const timedOut = !ended(found);
			if (timedOut) parts.push(`Still running after ${seconds}s. A message will wake you when a job exits; end your turn instead of waiting again.`);
			return answer(parts.join("\n\n"), { ok: true, timedOut });
		},
	});

	const stop = defineTool({
		name: "job_stop",
		direct: true,
		description:
			"Stop a running background job and everything it started: force-stop the Windows job tree, or SIGTERM then SIGKILL on POSIX. A stopped job sends no wake message.",
		parameters: obj({ id: described(str(), "The job's id (job-1, job-2, ...).") }),
		execute: async (args, rawApi, rawContext) => {
			const api = rawApi as unknown as Api;
			const context = rawContext as never;
			const id = typeof args.id === "string" ? args.id : "";
			const known = await jobOf(api, context, id);
			if (known === undefined) return answer(`Unknown job ${id}. job_list lists the jobs.`, { ok: false });
			const job = await refreshed(harness, api, context, known, true);
			if (job.status === "lost")
				return answer(`job_stop: lost ${id}; cannot confirm termination.`, { ok: false, id });
			if (job.status !== "running") return answer(`${job.id} already ended: ${stateText(job)}.`, { ok: true, id, status: job.status });
			// Cover the POSIX grace period without claiming success before the reply.
			await holdExit(api, context, id, api.now() + 10_000);
			const ran = await runAt(
				harness,
				job.location,
				{ windows: WINDOWS_STOP, posix: STOP_SCRIPT },
				{ JOB_DIR: job.dir, JOB_PID: String(job.pid), JOB_CWD: job.cwd },
				context,
			);
			if (!ran.ok || ran.exitCode !== 0) {
				const why = ran.ok ? "the machine did not confirm termination" : ran.error;
				return answer(`job_stop: could not confirm stopping ${id}: ${why}.`, { ok: false, id });
			}
			const now = api.now();
			await change(api, context, id, (entry) => {
				delete entry.waitingUntil;
				entry.status = "stopped";
				entry.endedAt = now;
			});
			await tell(api, context);
			return answer(`Stopped ${id} after ${durationText(now - job.startedAt)}: ${job.command}`, { ok: true, id, status: "stopped" });
		},
	});

	const list = defineTool({
		name: "job_list",
		direct: true,
		description: "List this conversation's background jobs: the running ones and the finished ones still kept, each with its state, how long it ran and its command.",
		parameters: obj({}),
		execute: async (_args, rawApi, rawContext) => {
			const api = rawApi as unknown as Api;
			const context = rawContext as never;
			const doc = await api.snapshot(JobsDoc, api.conversationId, context);
			const jobs: Job[] = [];
			for (const job of doc?.jobs ?? []) jobs.push(await refreshed(harness, api, context, job, false));
			await tell(api, context);
			if (jobs.length === 0) return answer("No background jobs in this conversation.", { ok: true, jobs: [] });
			const now = api.now();
			return answer(jobs.map((job) => line(job, now)).join("\n"), {
				ok: true,
				jobs: jobs.map((job) => ({ id: job.id, status: job.status, exitCode: job.exitCode })),
			});
		},
	});

	return [start, output, wait, stop, list];
}

