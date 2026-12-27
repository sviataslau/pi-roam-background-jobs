// The jobs as the page shows them. Each session's worker reports its conversations' jobs to the server
// (`JobsReport`), and the owners' pages read them all from there (`JobsBoard`), so showing jobs never starts a
// session's worker nor keeps one up. Nothing is stored: a restarted server shows a job again at its next report.

import { arr, int, method, num, obj, oneOf, opt, Server, SessionId, type Static, str } from "@earendil-works/pi-roam/v1";
import { jobsPlugin } from "./plugin.ts";

/** A job as a worker reports it. */
export const ReportedJob = obj({
	id: str(),
	name: opt(str()),
	command: str(),
	status: oneOf("running", "exited", "stopped", "lost"),
	exitCode: opt(int()),
	startedAt: num(),
	endedAt: opt(num()),
});

/** A job as a worker reports it (see `ReportedJob`). */
export type ReportedJob = Static<typeof ReportedJob>;

/** A reported job with the session and conversation it belongs to. */
export const JobRow = obj({
	session: SessionId,
	conversation: str(),
	id: str(),
	name: opt(str()),
	command: str(),
	status: oneOf("running", "exited", "stopped", "lost"),
	exitCode: opt(int()),
	startedAt: num(),
	endedAt: opt(num()),
});

/** A reported job with its session (see `JobRow`). */
export type JobRow = Static<typeof JobRow>;

/** Where a session's worker reports one conversation's jobs: the whole list each time. */
export const JobsReport = jobsPlugin.remote("report", {
	version: 1,
	params: {},
	hostAddress: () => Server(),
	admission: obj({ session: SessionId }),
	state: {},
	methods: { report: method(obj({ conversation: str(), jobs: arr(ReportedJob) })) },
});

/** Every session's reported jobs, for the owners' pages. */
export const JobsBoard = jobsPlugin.remote("board", {
	version: 1,
	params: {},
	hostAddress: () => Server(),
	admission: obj({}),
	state: { rows: arr(JobRow) },
});
