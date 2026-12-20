import { inferShape } from "../compile/common.js";
import type { Shape } from "../graph/schema.js";

export type Intake =
  | { workflow: "clarify" | "verify"; grounds: string }
  | { workflow: "direct" | "edit-verify" | "orchestrate"; grounds: string; shape: Shape; complexity: number; readOnly: boolean };

// Intent first, consequences second. A difficult question still has no write
// surface; a request phrased as a question ("can you fix ...?") does.
const read = /^(?:tell me|walk me through|locate|explain|describe|show|summari[sz]e|compare|trace|diagnose|analy[sz]e|investigate|find|list|where|why|how|what|when|which|who|does|is|are|can i|should (?:i|we))\b/;
const action = /\b(?:skip|expose|publish|include|trim|round|format|sort|normalize|normalise|parse|validate|return|clamp|hide|let|add|fix|correct|change|edit|update|remove|replace|rename|write|implement|make|build|create|refactor|migrate|move|enable|disable|allow|deny|grant|revoke|delete|drop|patch|modify|set|switch|upgrade|introduce|adjust|rewrite|simplify|improve|support|prevent|handle|enforce|relax|bypass|rotate|deploy|ship|persist|restrict|require)\b/;
const significant = /\b(?:auth(?:n|z|entication|ori[sz]ation)?|access|ownership|unauthenticated|unauthori[sz]ed|publicly|sensitive|personal data|owners?|guests?|private|public|anonymous|invoices?|permissions?|roles?|privileges?|admin|acl|rbac|login|passwords?|credentials?|secrets?|tokens?|security|privacy|encryption|tenant|billing|payments?|refunds?|production|deploy(?:ment)?|schema|database|migrations?|migrate|data loss|breaking|release)\b/;
const broad = /\b(?:across|end to end|full stack|multi (?:part|service|component)|services|repo wide|everywhere|rollout|redesign|backend and frontend|frontend and backend)\b/;
const hard = /\b(?:deadlocks?|concurren(?:t|cy)|race condition|distributed|consistency|architecture|trade offs?|complex|invariants?|intermittent)\b/;
const editorial = /\b(?:typos?|spelling|punctuation|grammar|misspelling|capitalization)\b/;
const words = (s: string) => s.replace(/([a-z])([A-Z])/g, "$1 $2").toLowerCase().replace(/[-_]+/g, " ").replace(/\s+/g, " ").trim();

/** Advice only. File arguments describe intended scope; never read files or a graph here. */
export function intake(request: string, files: string[] = [], committed = false): Intake {
  const text = words(request).replace(/^(?:(?:can|could|would|will) you |please )+/, "");
  const scope = [...new Set(files.map(words))];
  const clarify = (grounds: string): Intake => ({ workflow: "clarify", grounds });
  const noEdit = /\b(?:read only|without (?:any )?(?:edits?|changes?|editing|changing)|no (?:edits?|changes?)|do not (?:edit|change)|don't (?:edit|change))\b/g;
  const withoutConstraint = text.replace(noEdit, " ");
  const intent = withoutConstraint.replace(/^[,;:. ]+/, "").trim();
  const asks = read.test(intent);
  // Don't treat verbs embedded in an explanation ("how do I change ...")
  // as new instructions. A second imperative is a separate request.
  const parts = intent.split(/(?:[;!?]\s*|[.,]\s+|\b(?:and then|then|and|also|but|plus)\s+)(?:please )?/);
  const [first, ...rest] = parts;
  const actions = parts.filter((part, index) => (index !== 0 || !asks) && action.test(part));
  // “How can I fix X and add tests?” is a single instructional question.
  // Preserve a separate imperative (“then fix it”, “; update ...”) as work.
  const instructional = /^(?:explain how (?:to|i)|how (?:do|can|should|would) (?:i|we))\b/.test(intent)
    && !/(?:[;!?]\s*\w|\b(?:then|also|please|could you|can you)\b|[.,]\s+)/.test(intent);
  const writes = actions.length > 0 && !instructional;
  const verification = /^(?:verify|check|review)\b/.test(first) && /\b(?:committed|commit|diff|branch|head)\b/.test(first);
  if (committed || verification) {
    if (intent.replace(/^(?:just |only )+/, "").search(action) === 0 || rest.some(part => action.test(part))) {
      return clarify("Is the change already committed, or do you want a new edit? Separate verification from new work.");
    }
    return { workflow: "verify", grounds: "Check the committed diff only; no new worker." };
  }
  if ((writes && withoutConstraint !== text) || (asks && /\bor\b/.test(intent) && action.test(intent))) return clarify("Do you want analysis only or an edit?");
  const surface = [text, ...scope].join(" ");
  const impact = significant.test(surface);
  const components = [/\b(?:web|client|frontend|ui)\b/, /\b(?:api|server|backend)\b/, /\b(?:queue|worker)\b/];
  const wide = components.filter(pattern => pattern.test(surface)).length > 1 || broad.test(text) || scope.length > 3 || files.some(f => f.includes("**"));
  if (asks && !writes && intent.split(" ").length > 1) {
    const difficult = impact || wide || hard.test(text);
    return { workflow: "direct", readOnly: true, grounds: difficult ? "In-depth analysis, no edits requested." : "Question only; no edits requested.",
      shape: difficult ? "implement" : "chore", complexity: difficult ? 8 : 2 };
  }
  if (!writes || /^(?:fix|change|improve|update|make) (?:it|this|that|things|stuff)(?: better)?[.!?]?$/.test(intent) || intent.split(" ").length < 2) {
    return clarify("What outcome do you need: an answer, a specific change (which behavior or files), or verification of committed work?");
  }
  // A test that demonstrates the same change belongs with that change.
  // Infer the implementation shape from the edit, not its test tail.
  const companionTest = actions.length === 2 && /^(?:add|write|include) (?:a |the )?(?:regression |unit )?tests?\b/.test(actions[1]);
  if (impact || wide || (actions.length > 1 && !companionTest)) {
    const shape = /migrat/.test(text) ? "migration" : "implement";
    return { workflow: "orchestrate", readOnly: false, shape, complexity: 9,
      grounds: impact ? "High-impact change, even if the diff is tiny." : "Multiple changes or broad scope; split into independently checked tasks." };
  }
  if (actions.length === 1 && editorial.test(text) && /^(?:fix|correct|edit|remove|update)\b/.test(first) && (/\b(?:readme|docs?|documentation|markdown)\b/.test(text) || scope.length > 0)
      && scope.every(f => /(?:\.md|\.txt|\.rst|readme)$/.test(f))) {
    return { workflow: "direct", readOnly: false, grounds: "Simple editorial correction in prose.", shape: "docs", complexity: 1 };
  }
  return { workflow: "edit-verify", grounds: "One bounded change; verify the committed result.", readOnly: false,
    shape: inferShape(companionTest ? actions[0] : text), complexity: hard.test(text) ? 8 : 5 };
}
