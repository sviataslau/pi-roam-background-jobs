// The background jobs plugin on the server: the board the workers report their jobs to and the owners' pages read,
// kept in memory.

import { allow, arr, constant, defineFacet, deny, method, obj, type PiRoamPrincipal, SessionId, str } from "@earendil-works/pi-roam/v1";
import { admitOwner } from "@earendil-works/pi-roam/v1/server";
import { JobRow, JobsBoard, JobsReport, ReportedJob } from "./board.ts";
import { jobsPlugin } from "./plugin.ts";

/** Every reported job, and the one way to replace a conversation's. */
const JobsStore = jobsPlugin.local("store", {
	version: 1,
	params: {},
	members: {
		rows: arr(JobRow),
		put: method(obj({ session: SessionId, conversation: str(), jobs: arr(ReportedJob) })),
	},
});

export default defineFacet((host) => {
	host.serve(JobsStore, (_params, self) => {
		const rows = self.writable<JobRow[]>([]);
		let current: JobRow[] = [];
		return {
			rows: self.derive([rows], ([now]) => now),
			put: async ({ session, conversation, jobs }) => {
				current = [
					...current.filter((row) => !(row.session === session && row.conversation === conversation)),
					...jobs.map((job) => ({ ...job, session, conversation })),
				];
				rows.set(current);
				return null;
			},
		};
	});
	host.serve(
		JobsReport,
		(_params, _principal, { session }, self) => {
			const store = self.get(JobsStore, {});
			return { report: ({ conversation, jobs }, ctx) => store.put({ session, conversation, jobs }, ctx) };
		},
		{ admit: workerOnly },
	);
	host.serve(JobsBoard, (_params, _principal, _admitted, self) => ({ rows: self.get(JobsStore, {}).rows }), {
		admit: admitOwner,
	});
});

/** Admits a session's worker with its session: a worker reports its own session's jobs only. */
function workerOnly(_params: object, principal: PiRoamPrincipal) {
	return constant(
		principal.kind === "worker" ? allow({ session: principal.session }) : deny("background jobs: a session's worker only"),
	);
}
