// Pure keyboard and rendering for guided setup, short editors, and explicit reviews.
// The CLI prepares reviews between mounts. No filesystem, subprocess, or implicit grants here.
import { TIER_RANK } from "../config/config.js";
import { SHAPES, TIERS } from "../graph/schema.js";
import { caption, clip, divider, fit, type Line, S, shortcuts, windowFrom, wrap } from "./draw.js";
import { type HandChoice, handLines, TIER_LINE } from "./hand.js";
import { type FleetModel } from "./model.js";
import { holds, parsedLayers } from "./needs.js";
import type { Preference } from "./recommend.js";
import type { Derived, ScreenState } from "./screen.js";
import type { Panel, WorkspaceData } from "./workspace.js";

export type TeamRequest = { kind: "setup"; preference: Preference } | { kind: "upgrade"; from: string; to: string };
export type Request = TeamRequest | { kind: "access"; key: string } | { kind: "challenge"; key: string } | { kind: "saved-assignments" } | { kind: "defaults"; direction: import("./defaults.js").Transfer; project?: import("./simple.js").ProjectChoice };
export interface Approval { request: Request; stamp: string; expires: number }
export interface Review {
  title: string; body: string[]; approval?: Approval; blocked?: boolean;
  guided?: boolean;
}
export type FleetAction = { kind: "preview"; request: Request; panel?: Panel }
  | { kind: "approve"; approval: Approval; panel?: Panel } | { kind: "advanced" } | { kind: "projects" };
interface Option { label: string; note: string; edit?: HandChoice; request?: Request }
export type Dialog = { kind: "review"; review: Review; confirm?: boolean }
  | { kind: "guide" | "role" | "level"; guided?: boolean; title: string; info: string[]; options: Option[]; at: number };

export function guide(M: FleetModel, data?: WorkspaceData): Dialog {
  const descriptions: Record<Preference, string> = {
    balanced: "Keep the default mix of capability and cost", quality: "Prefer the most capable eligible models",
    economy: "Prefer lower-cost options within your limits", throughput: "Spread work across available tools",
  };
  const found = data?.inventory?.adapters.filter(a => a.cli === "found").map(a => a.adapter);
  const active = data?.policy && data.policy !== "unreadable" ? data.policy : null;
  if (!M.hasProbe || (found && !found.length)) {
    return { kind: "guide", title: "Set up your team", at: 0, options: [], info: [
      found?.length ? `1  Found: ${found.join(", ")}` : "1  Install and sign in to a coding CLI, then reopen Fleet.",
      "2  Press r to preview live checks. Only confirm if the list and quota use are OK.",
      "3  Return here with g to compare teams once checks are saved.",
      "Independent review needs a second vendor. No calls made by this guide.",
    ] };
  }
  return { kind: "guide", title: "Set up your team", at: 0, info: [
    found?.length ? `1  Found: ${found.join(", ")}` : "1  Install and sign in to the coding CLIs you want to use.",
    "2  Only recently checked subscription models are included.",
    active ? `3  Current: ${active.preference}. Preview a new order without adding seats.`
      : "3  Pick a priority to see who would do the work and who would check it.",
    "Previewing is free. Approval is a separate step for this checkout.",
  ], options: (Object.keys(descriptions) as Preference[]).map(preference => ({ label: preference, note: descriptions[preference], request: { kind: "setup", preference } })) };
}

export function shortRole(M: FleetModel, id: string, data?: WorkspaceData, job?: string): Dialog {
  const line = handLines(M).find(l => l.id === id)!;
  const worker = (SHAPES as readonly string[]).includes(id), floor = line.floor?.tier ?? "cheap";
  // A shipped cost preference is the default, not a user pin. An explicit
  // preference, even one equal to that default, still needs the full editor.
  const authored = line.prefers && Object.values(parsedLayers(M.inputs)).some(layer => holds(layer, [...line.path, "prefer"]));
  const custom = worker && (line.pinned || authored || line.current.length > 0);
  const keys = custom ? [] : (data?.quick?.[line.role] ?? []);
  const options: Option[] = [];
  const saved = new Set(worker ? data?.savedWorkers?.values() : []);
  for (const key of keys) {
    const seat = M.seat(key);
    if (!seat || !seat.live[line.role] || seat.denied[line.role] || (worker && TIER_RANK[seat.tier] < TIER_RANK[floor])) continue;
    const chosen = worker || line.one ? [key] : [key, ...line.current.filter(k => k !== key)];
    if (line.current.length === chosen.length && line.current.every((k, i) => k === chosen[i])) continue;
    options.push({ label: key, note: `${seat.tier} · ${seat.vendor} · ${saved.has(key) ? "sub · saved" : "subscription"}`, edit: { line: id, chosen, ...(worker ? { mode: "ordered" } : {}) } });
  }
  // Display preference only: a saved worker must pass the same live, denial,
  // policy and floor filters before it can appear in the list at all.
  if (saved.size) options.sort((a, b) => Number(saved.has(b.label)) - Number(saved.has(a.label)));
  if (job) return { kind: "role", guided: true, at: 0, title: job, options: options.map(o => ({ ...o, note: saved.has(o.label) ? "Saved choice" : "Subscription" })), info: [
    custom ? "You have custom rules for this job. Use Advanced to change them." : !options.length ? "No other checked model can do this job. Check model access first."
      : worker ? "Pick one model for this job. It will have no backup." : line.one ? "Pick who checks the requirements." : "Choose which model to try first.",
    ...(options.length ? ["You can review or undo the change before saving."] : []),
  ] };
  const change = worker ? `Minimum: ${floor}. Choose one worker for this kind of work (no backup).`
    : line.one ? "Choose the acceptance judge. Review the effect before saving." : "Move a model to first preference. Eligibility rules still apply.";
  return { kind: "role", at: 0, title: `Choose a model · ${id}`, info: [
    `Configured: ${line.current.join(", ") || (authored ? "custom preference" : "router default")}`,
    custom ? "Custom routing is protected. Press e to edit the full list." : change,
    options.length ? "Fresh subscription options only. This stages a change; s reviews it." : custom ? "" : "No other fresh subscription choice. Check permissions or preview checks.",
  ], options };
}

export function chooseLevel(M: FleetModel, key: string, guided = false): Dialog {
  const seat = M.seat(key), current = seat?.tier;
  const i = key.indexOf(":"), adapter = key.slice(0, i), model = key.slice(i + 1);
  const tier = M.cfg.tiers[adapter];
  if ((tier?.modelOverrides?.[model]?.channel ?? tier?.channel) !== "sub" || M.health?.[adapter]?.modelBilling?.[model] === "api") {
    return { kind: "level", title: "Review billing first", at: 0, options: [], info: [key,
      "Quick classification is subscription only. Check billing and use Settings → e for advanced edits."] };
  }
  if (guided) return { kind: "level", guided: true, title: "What would you trust this model to do?", at: 0, info: [key,
    "A small test cannot prove overall ability. If unsure, press Esc.", "Saving this can make the model eligible after access checks."],
    options: TIERS.filter(t => t !== current).map(tier => ({ label: tier === "cheap" ? "Routine tasks" : tier === "mid" ? "Development" : "Complex tasks",
      note: `Level: ${tier}`, edit: { line: `${TIER_LINE}${key}`, chosen: [tier] } })) };
  return { kind: "level", title: "Classify a model", at: 0, info: [key, `Current level: ${current ?? "unclassified"}. Choose based on your own evidence.`,
    "A level may enable routing after checks. It is not a test or a policy grant."],
    options: TIERS.filter(t => t !== current).map(tier => ({ label: tier, note: tier === "cheap" ? "Routine work" : tier === "mid" ? "General development" : "Highest capability floor",
      edit: { line: `${TIER_LINE}${key}`, chosen: [tier] } })) };
}

const line = (t: string, style?: Parameters<typeof S>[1]): Line => [S(`  ${t}`, style)];
function reviewPage(review: Review, cols: number, rows: number, scroll: number) {
  const body = review.body.flatMap(text => wrap(text, cols - 4).map(t => line(t, text.startsWith("! ") ? "warn" : text.startsWith("+ ") ? "accent" : undefined)));
  const room = rows - (review.guided && review.approval ? 7 : 5), max = Math.max(0, body.length - room), top = Math.min(scroll, max);
  return { body: body.slice(top, top + room), max, top, room };
}
export function actionFrame(dialog: Dialog, cols: number, rows: number, scroll: number): Line[] {
  const out: Line[] = []; let hints: string[], note: string;
  if (dialog.kind === "review") {
    const r = dialog.review, page = reviewPage(r, cols, rows, scroll);
    const badge = r.blocked ? "Blocked" : !r.approval ? "Details" : ["access", "challenge"].includes(r.approval.request.kind) ? "Uses quota" : r.guided ? "No model calls" : "Policy review";
    out.push(caption(r.title, badge, cols, "bold", r.approval || r.blocked ? "warn" : "dim"), divider(cols), ...page.body);
    const more = page.top < page.max;
    note = more ? `${page.max - page.top} more lines · PgDn to review` : r.approval ? "Nothing happens until you confirm. Review valid for 5 minutes." : "";
    if (r.guided && r.approval) {
      const test = r.approval.request.kind === "challenge";
      while (out.length < rows - 4) out.push([]);
      if (more) {
        note = "Read the remaining changes before deciding.";
        hints = ["↓ scroll", "Enter next page", "Esc cancel"];
      } else {
        const yes = !!dialog.confirm, request = r.approval.request;
        const confirm = request.kind === "defaults" ? (request.direction === "access" ? "Enable listed models" : request.direction === "share" ? "Make this my default team" : request.project ? "Apply to the listed project" : "Use my defaults here")
          : request.kind === "access" ? "Check access once using my subscription" : test ? "Run one test using my subscription" : "Save this team for future work";
        out.push(line(`${!yes ? "▸" : " "} Not now`, !yes ? "key" : "dim"),
          line(`${yes ? "▸" : " "} ${confirm}`, yes ? "key" : "dim"));
        note = "Nothing changes until you confirm. This preview expires in 5 minutes.";
        hints = ["↑↓ choose", yes ? "Enter confirm" : "Enter cancel", "Esc back"];
      }
    } else {
      const confirm = r.approval?.request.kind === "challenge" ? "Enter use 1 launch" : "Enter approve policy";
      hints = [...(page.max ? ["↑↓ PgUp/PgDn scroll"] : []), ...(r.approval && !more ? [confirm] : []), "Esc back", "q quit"];
      if (r.guided) hints = [...(page.max ? ["↑↓ scroll"] : []), "Enter continue", "Esc back"];
    }
  } else {
    const info = dialog.info.filter(Boolean).flatMap(t => wrap(t, cols - 4)).slice(0, rows - 9);
    const badge = dialog.kind === "guide" ? "Guided setup" : dialog.options.length ? "Draft only" : "Details";
    out.push(caption(dialog.title, badge, cols, "bold", "accent"), divider(cols), ...info.map(t => line(t)), []);
    const room = rows - out.length - 3, first = windowFrom(dialog.at, dialog.options.length, room);
    const n = dialog.kind === "role" ? cols - 36 : 16;
    for (const [i, o] of dialog.options.slice(first, first + room).entries()) {
      const pick = i + first === dialog.at;
      out.push([S(pick ? "▸ " : "  ", "accent"), S(fit(o.label, n), pick ? "key" : undefined), S(`  ${o.note}`, pick ? "bold" : "dim")]);
    }
    const current = dialog.options[dialog.at];
    note = current ? `${dialog.at + 1} / ${dialog.options.length}   ${current.label}` : "";
    hints = dialog.guided ? [...(current ? ["↑↓ choose", "Enter choose"] : []), "Esc back"] : [...(current ? ["↑↓ choose", current.request ? "Enter preview" : "Enter stage"] : []),
      ...(dialog.kind === "role" ? ["e advanced"] : []), ...(dialog.kind === "level" ? [] : ["r checks"]), "Esc back", "q quit"];
  }
  while (out.length < rows - 2) out.push([]);
  return [...out, line(note, dialog.kind === "review" && dialog.review.approval ? "warn" : "dim"), shortcuts(hints)].map(row => clip(row, cols));
}

export const closeDialog = (st: ScreenState): ScreenState => ({ ...st, view: "home", dialog: undefined, scroll: 0 });
export const showDialog = (st: ScreenState, dialog: Dialog): ScreenState => ({ ...st, view: "action", dialog, scroll: 0 });
export function requestPreview(st: ScreenState, request: Request, d: Derived): { state: ScreenState; action?: FleetAction } {
  if (d.changed.length || d.said.length) return { state: { ...closeDialog(st), msg: "Review or undo pending edits first." } };
  return { state: st, action: { kind: "preview", request, panel: st.panel } };
}
export function actionKey(st: ScreenState, d: Derived, dialog: Dialog, key: string, cols: number, rows: number): { state: ScreenState; action?: FleetAction } {
  const back = closeDialog(st);
  if (key === "esc") return { state: back };
  const by = key === "up" || key === "k" ? -1 : key === "down" || key === "j" ? 1 : 0;
  if (dialog.kind === "review") {
    const page = reviewPage(dialog.review, cols, rows, st.scroll);
    if (dialog.review.guided) {
      if (key === "enter" && page.top < page.max)
        return { state: { ...st, scroll: Math.min(page.max, page.top + page.room), dialog: { ...dialog, confirm: false } } };
      if (key === "enter" && (!dialog.review.approval || !dialog.confirm)) return { state: back };
      if (dialog.review.approval && page.top === page.max && (by > 0 || (by < 0 && dialog.confirm)))
        return { state: { ...st, dialog: { ...dialog, confirm: by > 0 } } };
    }
    const delta = key === "pgdown" ? page.room : key === "pgup" ? -page.room : by;
    if (key === "enter" && dialog.review.approval && page.top === page.max) {
      return { state: st, action: { kind: "approve", approval: dialog.review.approval, panel: st.panel } };
    }
    return { state: { ...st, ...(delta && dialog.confirm ? { dialog: { ...dialog, confirm: false } } : {}), scroll: Math.max(0, Math.min(page.max, page.top + delta)) } };
  }
  if (key === "r" && dialog.kind !== "level") return { state: { ...back, view: "probe" } };
  if (by) return { state: { ...st, dialog: { ...dialog, at: Math.max(0, Math.min(dialog.options.length - 1, dialog.at + by)) } } };
  const current = dialog.options[dialog.at];
  if (key !== "enter" || !current) return { state: st };
  if (current.request) return requestPreview(st, current.request, d);
  const edit = current.edit;
  if (!edit) return { state: st };
  if (st.hand.some(c => c.line === edit.line)) return { state: { ...back, msg: "This setting is already staged. Save or undo the change first." } };
  return { state: { ...back, hand: [...st.hand, edit], log: [...st.log, `h:${edit.line}`], msg: "Staged. Press s to review, u to undo." } };
}
