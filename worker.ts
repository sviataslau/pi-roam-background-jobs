// The background jobs plugin on a session's worker: every conversation gets the job tools, the watcher task and a
// prompt section saying when to use them.

import { contribute, defineFacet } from "@earendil-works/pi-roam/v1";
import { defineExtension, section } from "@earendil-works/pi-roam/v1/worker";
import { HarnessPlugins, SessionHarness } from "@earendil-works/pi-roam/v1/worker/harness";
import { jobsPlugin } from "./plugin.ts";
import { GUIDANCE, jobTools } from "./tools.ts";
import { watchTask } from "./watch-task.ts";

export default defineFacet((host) => {
	contribute(host, jobsPlugin.id("agent"), (part) => {
		const harness = part.registry(SessionHarness);
		const watch = watchTask(harness);
		part.contribute(HarnessPlugins, [
			defineExtension({
				name: jobsPlugin.id("agent"),
				tools: jobTools(harness, watch),
				tasks: [watch],
				sections: [section("background_jobs", () => GUIDANCE)],
			}),
		]);
	});
});
