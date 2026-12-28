// The plugin on the page: the pane beside a conversation, the Inbox form of a parked task, and the texts.

import { defineFacet, Translations } from "@earendil-works/pi-roam/v1";
import type { ConversationKey } from "@earendil-works/pi-roam/v1/harness";
import { CheckIcon, plugin, requestForm } from "@earendil-works/pi-roam/v1/web";
import { SessionParts, sidePart } from "@earendil-works/pi-roam/v1/web/transcript";
import { Waiting } from "./contract.ts";
import { messages } from "./messages.ts";
import { RunsPane } from "./pane.tsx";
import { WaitingForm } from "./request-form.tsx";
import { runsRoute } from "./route.ts";

const RunsPaneToken = plugin("tickmarkr.runs").sidePart<ConversationKey | undefined>("pane");

export default defineFacet((_host, self) => {
	self.contribute(SessionParts, [
		sidePart({
			token: RunsPaneToken,
			title: messages.message("title"),
			icon: CheckIcon,
			component: RunsPane,
			route: runsRoute,
		}),
	]);
	// A reason half written stays while the Inbox reads itself again.
	requestForm(self, Waiting, WaitingForm, { icon: CheckIcon, keepDraft: true });
	self.contribute(Translations, messages.translations);
});
