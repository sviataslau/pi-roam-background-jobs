import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { it } from "node:test";
import { durationText, matcher, parseStart, parseStatus, pollDelay, START_SCRIPT, STATUS_SCRIPT, STOP_SCRIPT } from "../remote.ts";

const state = mkdtempSync(join(tmpdir(), "jobs-test-"));
const sh = (script: string, env: Record<string, string>) =>
	execFileSync("sh", ["-c", script], { env: { ...process.env, XDG_STATE_HOME: state, ...env }, encoding: "utf8" });
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

function start(id: string, command: string) {
	const started = parseStart(sh(START_SCRIPT, { JOB_TOKEN: "t", JOB_ID: id, JOB_CMD: command, JOB_CWD: tmpdir() }));
	assert.ok(started);
	return started;
}
const status = (job: { pid: number; dir: string }, more: Record<string, string>) =>
	parseStatus(sh(STATUS_SCRIPT, { JOB_DIR: job.dir, JOB_PID: String(job.pid), JOB_MAX: "65536", ...more }));

it("runs a job to its exit code and pages its log by bytes", async () => {
	const job = start("job-1", "echo one; echo 'tw\"o' >&2; exit 3");
	let seen = status(job, { JOB_OFFSET: "0" });
	for (let i = 0; i < 50 && seen?.state !== "exit"; i++) {
		await sleep(100);
		seen = status(job, { JOB_OFFSET: "0" });
	}
	assert.equal(seen?.state, "exit");
	assert.equal(seen?.exitCode, 3);
	assert.equal(seen?.text, 'one\ntw"o\n');
	assert.equal(seen?.next, seen?.size);
	const rest = status(job, { JOB_OFFSET: "4" });
	assert.deepEqual([rest?.from, rest?.text], [4, 'tw"o\n']);
	const latest = status(job, { JOB_LATEST: "3" });
	assert.equal(latest?.text, 'o"o\n'.slice(-3));
});

it("stops a running job with its children", async () => {
	const job = start("job-2", "sleep 300 & sleep 300");
	await sleep(300);
	assert.equal(status(job, { JOB_OFFSET: "0" })?.state, "running");
	sh(STOP_SCRIPT, { JOB_PID: String(job.pid) });
	await sleep(200);
	assert.equal(status(job, { JOB_OFFSET: "0" })?.state, "gone");
	assert.throws(() => process.kill(-job.pid, 0));
});

it("says a folder that is not there as the job's failure", async () => {
	const started = parseStart(sh(START_SCRIPT, { JOB_TOKEN: "t", JOB_ID: "job-3", JOB_CMD: "true", JOB_CWD: "/nope/nowhere" }));
	assert.ok(started);
	await sleep(300);
	const seen = status(started, { JOB_OFFSET: "0" });
	assert.deepEqual([seen?.state, seen?.exitCode], ["exit", 127]);
});

it("matches by regular expression, or by text where the pattern is none", () => {
	assert.equal(matcher("ready in \\d+")("boot\n  ready in 320 ms\n"), "ready in 320 ms");
	assert.equal(matcher("error[")("fine\nerror[E1] here\n"), "error[E1] here");
	assert.equal(matcher("nope")("fine\n"), undefined);
});

it("polls less often as a job ages, and says durations plainly", () => {
	assert.deepEqual([pollDelay(0), pollDelay(60_000), pollDelay(3_600_000)], [1000, 3000, 10_000]);
	assert.deepEqual([durationText(4200), durationText(190_000), durationText(7_500_000)], ["4.2s", "3m 10s", "2h 5m"]);
});

it("reports the running jobs and those that ended within the hour", async () => {
	const { reportable } = await import("../publish.ts").catch(() => ({ reportable: undefined }));
	if (reportable === undefined) return; // publish.ts needs Pi Roam's package, which only a Pi has
	const base = { command: "c", location: { machine: "m", folder: "/" }, cwd: "/", dir: "/d", pid: 1 };
	const jobs = reportable(
		{
			nextId: 4,
			jobs: [
				{ ...base, id: "job-1", status: "running", startedAt: 0 },
				{ ...base, id: "job-2", status: "exited", exitCode: 0, startedAt: 0, endedAt: 1000 },
				{ ...base, id: "job-3", status: "exited", exitCode: 1, startedAt: 0, endedAt: 5_000_000 },
			],
		},
		5_000_000,
	);
	assert.deepEqual(jobs.map((job) => job.id), ["job-1", "job-3"]);
});
