// The plugin on the server: what it keeps, the follower of each folder's newest run, the pane's object, and the teller.

import { defineFacet } from "@earendil-works/pi-roam/v1";
import { serveRequestTypes } from "@earendil-works/pi-roam/v1/server";
import { Waiting } from "./contract.ts";
import { serveFollow } from "./follow.ts";
import { serveRuns } from "./runs.ts";
import { serveStore } from "./store.ts";
import { serveTeller } from "./teller.ts";

export default defineFacet((host, self) => {
	serveRequestTypes(self, [Waiting]);
	serveStore(host);
	serveFollow(host);
	serveRuns(host);
	serveTeller(host);
});
