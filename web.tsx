// The background jobs plugin on the page: each session's jobs listed under its row in the coding rail.

import { defineFacet } from "@earendil-works/pi-roam/v1";
import { CodingRailSections } from "@earendil-works/pi-roam/v1/web/coding";
import { jobsPlugin } from "./plugin.ts";
import { RailJobs } from "./rail-jobs.tsx";

export default defineFacet((_host, self) => {
	self.contribute(CodingRailSections, [{ slot: "header", part: jobsPlugin.id("rail"), order: 90, component: RailJobs }]);
});
