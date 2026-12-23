import { shq, quotaSignal, STATUS_LABEL, type ModelAuth, type WorkerAdapter } from "../adapters/types.js";

export function probePreview(paths: string[]) {
  if (!paths.length || paths.some(path => /[\u0000-\u001f\u007f-\u009f]/.test(path))) return null;
  return `tkr doctor ${paths.map(path => `--model ${shq(path)}`).join(" ")}`;
}

export function capabilities(a: WorkerAdapter, sources: string[]) {
  return {
    offlineListing: a.id === "codex" ? "codex-cache" : a.id === "claude-code" ? "claude-catalog" : null,
    offlineHints: sources,
    doctorFallback: true,
    doctorListing: !!(a.listModels || a.listModelsResult || a.probeListsModels),
    scopedProbe: typeof a.headlessCommand === "function",
    providerNotices: !!a.listModelsRetirements || a.id === "codex",
    auth: "prior-doctor", quota: "prior-doctor-failure",
  };
}

const AUTH_STATUS = new RegExp(String.raw`${STATUS_LABEL}\b(?:401|403)\b(?![.,]\d)`, "iu");
const AUTH_WORDS = /\b(?:unauthori[sz]ed|forbidden|access denied|not authenticated|not (?:logged|signed) in|auth(?:entication|orization)? (?:required|error|failed|failure|denied)|invalid api key|please (?:log|sign) in)\b/i;

// Never interpolate a diagnostic, login command, endpoint or reset estimate.
// A negative probe is not necessarily a sign-out or a spending limit.
export function recovery(v: ModelAuth | undefined, path: string, canProbe: boolean) {
  if (!v || v.authed !== false || v.failure || v.probeError || v.cause || typeof v.reason !== "string") return undefined;
  const quota = !!quotaSignal(v.reason), auth = AUTH_STATUS.test(v.reason) || AUTH_WORDS.test(v.reason);
  if (quota === auth) return undefined;
  return {
    kind: quota ? "quota" : "auth",
    action: quota ? "Check this provider's limit and wait for capacity before retrying."
      : "Check this CLI's account, endpoint and model access; sign in again if needed.",
    probeCommand: canProbe ? probePreview([path]) : null,
  };
}
