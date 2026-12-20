import { basename } from "node:path";
import { intake } from "../route/intake.js";

// Never derive permission from the diff. Resolve literal mentions only against
// HEAD, and never take the matching subset of a multi-file request.
function suggestedPath(request: string, tracked: string[]) {
  // A spaced path must never collapse to a different tracked suffix. Use
  // exact flags even when the user quotes it in the request itself.
  const ask = "Which files may change? Specify --files for each intended edit, including any tests. Leave out reference files.";
  if (tracked.some(path => path.includes(" ") && (request.includes(path) || request.includes(basename(path))))) throw new Error(ask);
  const tokens = request.split(/[\s`'",;()]+/).map(s => s.replace(/[.!?]$/, "").replace(/^\.\//, ""));
  const mentions = [...new Set(tokens.filter(s => {
    if (!/\.[a-z0-9]+$/i.test(s) && !/^(?:readme|makefile|dockerfile|license)$/i.test(s)) return false;
    // A literal tracked file still takes precedence over a product or version.
    return !/^(?:v?\d+(?:\.\d+)+|node\.js)$/i.test(s) || tracked.some(path => basename(path) === s);
  }))];
  if (!mentions.length) return;
  // Do not guess which files are outputs, examples, references or exclusions.
  // Use explicit paths when a request names more than one role.
  const auxiliary = /\b(?:except|excluding|exclude|keep|unchanged|without|not|untouched|instead of|leave|avoid|don['’]t|but|using|based on|from|compare|like|reference|only read|see)\b/i;
  const extraTest = /\b(?:add|write|include) (?:a |the )?(?:regression |unit )?tests?\b/i;
  if (mentions.length !== 1 || auxiliary.test(request) || extraTest.test(request)) throw new Error(ask);
  const [name] = mentions;
  const matches = tracked.filter(path => name.includes("/") ? path === name : basename(path) === name
    || (/^readme$/i.test(name) && /^readme\.md$/i.test(basename(path))));
  if (matches.length !== 1) {
    const detail = matches.length ? `ambiguous: ${JSON.stringify(matches.slice(0, 4))}` : "not found";
    throw new Error(`${name} (${detail}). Name the exact tracked path with --files for each intended edit.`);
  }
  return matches;
}

export function suggest(input: { request: string; files: string[]; criteria?: string; committed?: boolean }, tracked: () => string[]) {
  const { request, committed } = input;
  let { files, criteria } = input;
  let decision = intake(request, files, committed);
  const suggestions: string[] = [];
  if (decision.workflow === "edit-verify" || (decision.workflow === "direct" && !decision.readOnly)) {
    if (!files.length) {
      const paths = suggestedPath(request, tracked());
      if (paths) {
        files = paths;
        suggestions.push("File: unique tracked name in your request. Override with --files.");
        // A basename can hide an auth directory or another consequential scope.
        decision = intake(request, files, committed);
      }
    }
    if (files.length && decision.workflow === "edit-verify" && criteria === undefined) {
      const candidates = tracked().filter(f => ["criteria.txt", "acceptance.txt"].includes(f) && !files.includes(f));
      if (candidates.length === 1) {
        criteria = candidates[0];
        suggestions.push("Criteria: tracked project convention. Review for relevance or override with --criteria.");
      } else if (candidates.length > 1) throw new Error(`Choose --criteria: ${candidates.join(" or ")}.`);
    }
  }
  return { decision, files, criteria, suggestions };
}
