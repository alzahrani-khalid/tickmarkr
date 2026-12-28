// The pane's piece of the address: the conversation whose folder it shows; none is the view's own.

import { checkValue } from "@earendil-works/pi-roam/v1";
import { ConversationKey } from "@earendil-works/pi-roam/v1/harness";
import type { RouteShape } from "@earendil-works/pi-roam/v1/web";

export const runsRoute: RouteShape<ConversationKey | undefined> = {
	parse: ([conversation, ...inner]) => {
		if (conversation === undefined) return { value: undefined, inner: [] };
		if (checkValue(ConversationKey, conversation) !== undefined) return undefined;
		return { value: conversation as ConversationKey, inner };
	},
	format: (conversation) => (conversation === undefined ? [] : [conversation]),
};
