// The maker of the background jobs plugin's names: each is `background.jobs.<short>`.

import { plugin } from "@earendil-works/pi-roam/v1";

/** The plugin's name, as the author of the messages that wake the agent. */
export const PLUGIN_NAME = "background.jobs";

/** The maker of the plugin's names. */
export const jobsPlugin = plugin(PLUGIN_NAME);
