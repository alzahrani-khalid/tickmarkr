// The review brief's own words, apart from the subject under review, so a recorded brief can be replayed against
// other wording with the same subject (scripts/gate-prompt-eval.mjs).
import { COMPLETION_FAKING_CHECKLIST, reviewResponseExample, verdictNonceLine } from "./llm.js";

/**
 * OBS-1052(2): a seat that lost the top of a long brief, or believed it had already filed its review,
 * answered in prose — and prose is no verdict. So the requirement, naming THIS call's nonce with a
 * valid example, is both the first and the last instruction of the brief. It is best-effort wording:
 * the parser stays the authority, and nothing here reads approval out of prose.
 */
export function reviewResponseRequirement(nonce: string): string {
  return `## Response requirement
Your reply must end with exactly ONE JSON object whose "nonce" is "${nonce}" — this brief's nonce, never one from an earlier brief. A valid example (a rejection; replace every value with your own verdict):
${reviewResponseExample(nonce)}
This holds even if you already filed or posted a review of this task elsewhere (an earlier session or brief, a PR comment): that review is not on record here, so restate it now as this JSON with nonce "${nonce}". Prose saying a review was filed or approved is recorded as no verdict; approval is never inferred from it.`;
}

/** A repair is read in two steps, so a second review does not start over (REVIEW-FOCUSED-DELTA-2360). Its verdict stays a full one. */
export const RE_REVIEW_INCREMENT = "Start here. Rule on every prior material against this diff. Then look for what this diff itself can have broken: "
  + "the callers and readers of what it changed, the criteria it touches, and any test it edited.";
export const RE_REVIEW_FULL = "The hunks this repair did not touch were already reviewed. Read them for what the repair now breaks, and for any defect "
  + "you can state as an input with a wrong result. Any material finding still blocks, wherever it is.";

// D-966 (T3 E): a reviewer that stopped at the first example of a class drip-fed it one round at a
// time — T5's rounds carried 2→1→1→1→2→1 findings and T10's 3→2→1→1→1, each round's repair fixing
// the case it was shown while its same-class siblings waited for the next review. The closed note
// tuple asks for every counterexample ACTUALLY FOUND in scope at once, plus the boundary searched and
// what stays uncertain, so the repair sees the class and the next round knows what was covered. It
// rides the existing note text (details → repair brief unchanged) and never asks for an exhaustive
// search the reviewer cannot honestly make; uncertainty alone stays out of the material bar.
export function reviewPrompt({ nonce, vendor, subject }: { nonce: string; vendor: string; subject: string }): string {
  const responseRequirement = reviewResponseRequirement(nonce);
  return `TICKMARKR-REVIEW
${responseRequirement}

You are a skeptical cross-vendor code reviewer. Another agent (vendor: ${vendor}) authored this diff.
Look for correctness bugs, security issues, and acceptance-criteria gaps. Approve only if you would merge it.

${COMPLETION_FAKING_CHECKLIST}

${subject}

${verdictNonceLine(nonce)}

Classify every concern as "material" (a correctness, security, or acceptance-criteria defect that must
block the merge) or "minor" (style, naming, or preference that should not block). ONLY material findings
block approval. For a minor concern you have decided not to block on, set "defer": true and give a
one-line "rationale" — it is recorded in the review, never dropped.
Never defer what you can state as an input with a wrong result, a broken goal clause, or a test this diff makes
fail or hang. That it fails closed, looks intended, or is explained in a comment does not make it minor.
A change that keeps an existing check passing without doing what the check asks is material: a value the check can
no longer see (a hidden property, a second definition beside the checked one), or a test edited so that the
failure it guarded can no longer happen in it. The comment or title that justifies the change does not settle it.
A fix you prescribe that would break suites outside the task's declared write scope (files[]) is a scope finding, never a material one.
Each material finding names the class of defect it belongs to and binds that class to the goal clause or
acceptance criterion it violates (or to the regression this diff introduces), states its input → consequence,
and marks its evidence executed (you ran the reproducer), static (you traced it by reading) or blocked (it
could not run here). Blocked evidence never turns a finding into a pass, and a worker's own case table or
enumeration never resolves a finding: judge the diff itself.
A material finding with executed evidence may also carry "reproducer": the exact command or test body you ran, at most 4096 bytes; it reaches the repair worker verbatim.
Report the whole class in this one review, never only its first example. Each material finding's "note" is one
line carrying the closed tuple "rule: <the goal clause, criterion or regressed behaviour violated> | found:
<every counterexample you ACTUALLY FOUND inside the declared scope, each as path:line input → consequence,
joined by "; "> | searched: <the boundary you actually searched: files, symbols, call sites> | uncertain:
<what lies outside that boundary or could not be established inside it>". Found one counterexample, list one;
found several, list every one in the same finding. Never list a case you did not find. Your search is bounded:
never claim it covered every input, caller or path beyond the boundary you name, and remaining uncertainty
alone is never a material finding — record it under uncertain, or as a deferred minor with its rationale.

Respond with ONLY this JSON:
{"nonce": "${nonce}", "approve": true|false, "resolved": [], "reraised": [], "findings": [{"note": "...", "severity": "material"|"minor", "defer": false, "rationale": ""}], "comments": [{"path": "path/to/file", "line": 42, "body": "actionable feedback", "finding": 1}]}
For every prior material, put its fingerprint in exactly one of resolved (verified fixed) or reraised
(still a blocking defect). Use only the listed fingerprints; never omit one or put it in both lists.
Approve iff no material finding remains and every prior material is resolved.
The top-level comments array is optional. Use it only for actionable line-anchored feedback.
A comment's optional "finding" names its parent: the 1-based index of its entry in findings, or a prior
fingerprint copied from above. A comment anchored to a deferred entry or a resolved prior does not block;
a comment naming no parent stays open.

${responseRequirement}
`;
}
