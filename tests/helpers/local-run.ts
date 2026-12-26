import { randomUUID } from "node:crypto";
import { ensureHostIdentity } from "../../src/run/host-identity.js";

/** What a daemon on this machine records beside its pid. A seeded pid is probed only when its row carries this. */
export const LOCAL_RUN = { host: ensureHostIdentity(), engagementId: randomUUID() };
