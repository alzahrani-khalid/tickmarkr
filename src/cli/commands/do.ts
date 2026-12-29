import { approval, readPreview } from "../do-approval.js";
import { realpathSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { createInterface } from "node:readline/promises";
import { parseArgs } from "node:util";
import { allAdapters } from "../../adapters/registry.js";
import { channelKey, type WorkerAdapter } from "../../adapters/types.js";
import { clean } from "../../fleet/draw.js";
import { hash } from "../../fleet/policy-store.js";
import { readEnvironment } from "../../fleet/qualification-runner.js";
import { withApprovedSeatEnvironment } from "../../gates/llm.js";
import { tickmarkrDir } from "../../graph/graph.js";
import { installerOf, provide } from "../../run/installation.js";
import { acquireRunLock, releaseRunLock } from "../../run/lock.js";
import { describeVerification, evaluateVerification } from "../do-proof.js";
import { cleanHead, commitProposal, git, isolated } from "../do-git.js";
import { boundAdapters, requestProposal } from "../do-model.js";
import { type Plan, prepare } from "../do-plan.js";
import { verify } from "./verify.js";
import { confirmed } from "../confirm.js";

const describe = (plan: Plan) => [
  `${plan.action} · ${plan.grounds}`, plan.request, plan.effect,
  plan.worker && `${plan.action === "draft" ? "Planner" : "Worker"}: ${channelKey(plan.worker)} · ${plan.worker.tier} · ${plan.worker.effort ?? "default effort"}`,
  plan.selection && `Why: ${plan.selection}`,
  plan.checks && `Review: ${plan.checks.reviewer}${plan.checks.judge ? ` · judge: ${plan.checks.judge}` : ""}. Gate retries stay on these seats.`,
  plan.usesModelQuota ? "Subscription seats only. Sends project context and uses model quota." : "Local checks only; no agent review.",
  `HEAD: ${plan.head.slice(0, 12)}${plan.base === plan.head ? "" : ` · base: ${plan.base.slice(0, 12)}`}`,
  plan.author && `${plan.worker ? "Planned writer" : "Declared author"}: ${plan.author}`, plan.files.length && `Files: ${JSON.stringify(plan.files)}`,
  ...plan.suggestions,
  plan.criteria && `Criteria: ${plan.criteria} (trusted commands may execute)`,
  ...(plan.acceptance ?? []).map(item => `  ${JSON.stringify(item)}`), plan.commands && `Checks: ${JSON.stringify(plan.commands)}`,
  plan.testIntent === "declared-no-tests" && "No test suite declared. A passing result will not include test proof.",
].filter((s): s is string => typeof s === "string" && !!s).map(clean).join("\n");

export async function doCommand(argv: string[], cwd = process.cwd(), injected?: WorkerAdapter[]) {
  let json = argv.includes("--json"), started = false, plan: Plan | undefined;
  let proposal: ReturnType<typeof commitProposal> | undefined;
  function result(status: string, code: number, message: string, data: object = {}) {
    const branch = proposal ? `Review branch: ${proposal.branch} · ${proposal.commit}\nInspect: git diff ${plan!.head} ${proposal.commit}\n` : "";
    const out = json ? JSON.stringify({ status, plan, proposal, ...data }) : branch + message.split("\n").map(clean).join("\n");
    return { code, out };
  }
  try {
    const { values, positionals } = parseArgs({ args: argv, allowPositionals: true, options: {
      "from-preview": { type: "string" }, committed: { type: "boolean" }, files: { type: "string", multiple: true }, base: { type: "string" }, author: { type: "string" },
      criteria: { type: "string" }, "no-review": { type: "boolean" }, json: { type: "boolean" }, preview: { type: "boolean" }, confirm: { type: "string" },
    } });
    json = !!values.json;
    if (values.preview && values.confirm !== undefined) throw new Error("Choose --preview or --confirm, not both.");
    const repo = realpathSync(cwd);
    const saved = values["from-preview"] !== undefined ? readPreview(resolve(repo, values["from-preview"])) : undefined;
    if (saved && (positionals.length || Object.keys(values).some(k => !["json", "from-preview", "confirm", "preview"].includes(k)))) {
      throw new Error("Do not combine --from-preview with other task inputs.");
    }
    const input = saved?.input ?? { request: positionals.join(" ").trim(), files: values.files ?? [], committed: values.committed,
      base: values.base, criteria: values.criteria, author: values.author, noReview: values["no-review"] };
    const adapters = injected ?? allAdapters();
    const preview = prepare(repo, input, adapters);
    const current = plan = preview.plan;
    const confirm = values.confirm;
    const { issued, token, valid } = approval(preview.key, current, confirm, saved);
    if (confirm === undefined) {
      const summary = describe(current);
      if (json || values.preview || !process.stdin.isTTY || !process.stdout.isTTY) {
        return result("preview", 0, `${summary}\nPreview only. Repeat with --confirm ${token} within 15 minutes.`, { input, confirm: token });
      }
      const rl = createInterface({ input: process.stdin, output: process.stderr });
      try {
        if (!await confirmed(rl, `${summary}\nProceed with this action?`)) return result("declined", 2, "Declined. No action taken.");
      } finally { rl.close(); }
    }
    if (!valid()) throw new Error("Expired or mismatched confirmation. Preview again.");
    const recheck = () => {
      if (prepare(repo, input, adapters).key !== preview.key) throw new Error("The approved plan changed. Preview again.");
    };
    recheck();
    acquireRunLock(repo, `do-${issued}`);
    try {
      try { writeFileSync(join(tickmarkrDir(repo), `do-${issued}.used`), "", { flag: "wx", mode: 0o600 }); }
      catch { throw new Error("Confirmation already used or cannot be reserved. Preview again."); }
      started = true;
      return await isolated(repo, current.head, async dir => {
        if (!valid()) throw new Error("Confirmation expired. Preview again.");
        recheck();
        if (current.worker) {
          const reply = await requestProposal(dir, adapters, current.worker, current.action, input.request, current.files, preview.criteria);
          recheck();
          if (cleanHead(dir) !== current.head) throw new Error("Model changed the read-only checkout.");
          if ("answer" in reply) return result("answered", 0, `Model answer (not verified):\n${reply.answer}`, reply);
          if ("draft" in reply) {
            const next = "Review scope, criteria and commands. Save the reviewed Markdown as specs/change.spec.md, then check tkr version --check before tkr compile specs/change.spec.md and tkr plan. Nothing saved or started.";
            return result("drafted", 0, `Draft only · ${reply.tasks} tasks. ${next}\n${reply.draft}`, { ...reply, next });
          }
          proposal = commitProposal(repo, dir, current.head, current.files, reply.changes, current.author!);
          if (current.action === "propose") return result("proposed", 0, "Unverified editorial proposal. Inspect the diff; nothing merged.");
        }
        recheck();
        const head = proposal?.commit ?? current.head;
        const provided = await provide(repo, dir, installerOf(repo));
        if (!provided.ok) throw new Error(`Cannot safely provision project dependencies in the review checkout: ${provided.error}`);
        const args = ["--json", `--base=${current.base}`, `--criteria=${current.criteria}`, `--author=${current.author}`,
          ...current.files.map(f => `--files=${f}`), ...(input.noReview ? ["--no-review"] : [])];
        const checked = await withApprovedSeatEnvironment(readEnvironment, () => verify(args, dir, { routed: {
          repo, head, base: current.base, mergeBase: current.mergeBase, criteria: preview.criteria!, ...current.checks,
          goal: current.action === "edit-verify" ? current.request : undefined,
          adapters: boundAdapters(adapters, current.checks, recheck),
          validate(cfg, commands) {
            if (hash(cfg) !== preview.config || hash(commands) !== hash(current.commands)) throw new Error("Verification configuration changed since approval.");
          },
        } }));
        if (cleanHead(dir) !== head || proposal && git(repo, "rev-parse", "--verify", `refs/heads/${proposal.branch}`) !== head) {
          throw new Error("Missing or mismatched verification result.");
        }
        const proof = evaluateVerification(checked, head, current);
        const { ok, raw } = proof;
        const report = describeVerification(current, proof);
        return result(ok ? current.reviewOmitted ? "local-passed" : "verified" : "failed", ok ? 0 : 2, report, { verification: raw });
      });
    } finally { releaseRunLock(repo); }
  } catch (error) {
    const reason = error instanceof Error ? error.message : "Could not complete action.";
    return result(started ? "failed" : "blocked", 2, `${started ? "Failed" : "Blocked"}: ${reason}`, { reason });
  }
}
