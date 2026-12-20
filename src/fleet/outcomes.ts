import type { BillingChannel } from "../adapters/types.js";
import type { Task } from "../graph/schema.js";
import { DAY, family, type Observation, verifyHistory, workerKey } from "./outcomes-evidence.js";
import { resetOutcomes, scanOutcomes } from "./outcomes-store.js";

function groupBy(samples: Observation[], key: (s: Observation) => string) {
  const groups = new Map<string, Observation[]>();
  for (const sample of samples) {
    const id = key(sample);
    if (!groups.has(id)) groups.set(id, []);
    groups.get(id)!.push(sample);
  }
  return [...groups.values()];
}

// Never split a run across training and evaluation. One large graph can't
// substitute for independent runs or buy more weight than its neighbours.
function support(rows: Observation[], now: number) {
  const runs = groupBy(rows, r => r.run).sort((a, b) => a[0].at - b[0].at);
  const cut = Math.max(0, runs.length - Math.max(2, Math.ceil(runs.length / 3)));
  const summarize = (part: Observation[][]) => {
    let weight = 0, green = 0, raw = 0;
    for (const run of part) {
      const w = 2 ** (-(now - run[0].at) / (30 * DAY));
      weight += w;
      const rate = run.filter(r => r.passed).length / run.length;
      green += w * rate;
      raw += rate;
    }
    return { runs: part.length, weight, rawRate: part.length ? raw / part.length : null, passRate: weight ? green / weight : null };
  };
  const train = summarize(runs.slice(0, cut)), holdout = summarize(runs.slice(cut));
  const sufficient = train.runs >= 3 && holdout.runs >= 2 && train.weight >= 2 && holdout.weight >= 1.25
    && runs[cut - 1][0].at < runs[cut][0].at;
  return { samples: rows.length, train, holdout, sufficient };
}

function worker(rows: Observation[], now: number) {
  const evidence = support(rows, now), { train, holdout, sufficient } = evidence;
  const priced = rows.flatMap(row => row.usd ? [row.usd] : []);
  const mean = (i: number) => priced.reduce((s, range) => s + range[i] / priced.length, 0);
  const cost = { priced: priced.length, unknown: rows.length - priced.length,
    meanUsd: priced.length && Number.isFinite(mean(1)) ? [mean(0), mean(1)] : null };
  const a = train.passRate, b = holdout.passRate;
  // A 1:1 holdout is still a tie, even if one result is a millisecond newer.
  const rates = [a, b, train.rawRate, holdout.rawRate];
  const agrees = rates.every(r => r !== null && r > 0.5) || rates.every(r => r !== null && r < 0.5);
  const reason = !sufficient ? "insufficient" : !agrees ? "holdout disagrees" : null;
  let score: number | null = null;
  if (!reason && a !== null && b !== null) {
    // Use the weaker margin, shrink towards neutral with age and low n.
    // Cost can only refine supported quality, never change its direction.
    const n = train.weight + holdout.weight;
    const margin = Math.sign(a - 0.5) * Math.min(Math.abs(2 * a - 1), Math.abs(2 * b - 1));
    const efficiency = cost.meanUsd && !cost.unknown && margin > 0 ? 0.05 / (1 + cost.meanUsd[1]) : 0;
    score = margin * n / (n + 3) * (1 + efficiency);
  }
  return { ...rows[0].worker, ...rows[0].family, ...evidence, cost, score, reason };
}

function reviewer(rows: Observation[], now: number) {
  const evidence = support(rows, now);
  const times = rows.map(r => r.reviewMs).sort((a, b) => a - b);
  // These are delivered approvals only. A later green test is not proof
  // that a reviewer caught a defect; give no reviewer ranking or reward.
  return { ...rows[0].reviewer, ...rows[0].family, ...evidence,
    medianSeatMs: evidence.sufficient ? (times[Math.floor((times.length - 1) / 2)] + times[Math.floor(times.length / 2)]) / 2 : null };
}

function outcomes(repo: string, now: number) {
  const excluded: Record<string, number> = {};
  const exclude = (reason: string, n = 1) => { excluded[reason] = (excluded[reason] ?? 0) + n; };
  const candidates: Observation[] = [];
  let since = 0, unavailable = false;
  try {
    if (!Number.isSafeInteger(now) || now <= 0) throw new Error("invalid clock");
    since = scanOutcomes(repo, (history, reset) => {
      for (const result of verifyHistory(history, reset, now)) {
        if (typeof result === "string") exclude(result);
        else candidates.push(result);
      }
    }, exclude);
    if (since > now) throw new Error("invalid reset");
  } catch {
    // An unreadable cursor or directory cannot safely select a window.
    unavailable = true;
    candidates.length = 0;
    exclude("historyUnavailable");
  }
  const counts = new Map<string, number>();
  for (const row of candidates) for (const proof of new Set(row.proofs)) counts.set(proof, (counts.get(proof) ?? 0) + 1);
  const verified = candidates.filter(row => {
    if (row.proofs.every(p => counts.get(p) === 1)) return true;
    exclude("duplicateProof");
    return false;
  });
  const workers = groupBy(verified, r => JSON.stringify([r.worker, r.family])).map(rows => worker(rows, now));
  const reviewers = groupBy(verified, r => JSON.stringify([r.reviewer, r.family])).map(rows => reviewer(rows, now));
  return { since, unavailable, verified: verified.length, excluded, workers, reviewers };
}

/** Snapshot once per preview. Never a permission source, qualification or fallback. */
export function outcomeRanker(repo: string, now: number): (task: Task, channel: BillingChannel) => number | undefined {
  const scores = new Map<string, number>();
  for (const row of outcomes(repo, now).workers) {
    const { shape, difficulty, scope } = row;
    if (row.score !== null) scores.set(JSON.stringify([workerKey(row), { shape, difficulty, scope }]), row.score);
  }
  return (task, channel) => {
    // Dispatch records exact model ids, not the resolved target of an alias.
    if (channel.identity !== undefined && channel.identity !== channel.model) return;
    const group = family(task);
    return group && scores.get(JSON.stringify([workerKey(channel), group]));
  };
}

const usage = "Usage: tkr fleet outcomes [reset] [--json]";
export function outcomeCommand(argv: string[], repo: string, now = Date.now()): { out: string; code: number } {
  const json = argv.includes("--json"), args = argv.filter(arg => arg !== "--json");
  const reset = args[0] === "reset" || args[0] === "--reset";
  if (args.length !== Number(reset) || argv.length !== new Set(argv).size) return { out: usage, code: 2 };
  if (reset) {
    try { resetOutcomes(repo, now); }
    catch { return { out: "Cannot reset local Fleet outcomes; check the state directory, cursor and clock.", code: 1 }; }
    return { out: json ? JSON.stringify({ since: now }) : "Local Fleet outcomes reset. Journals and routing configuration unchanged.", code: 0 };
  }
  const view = outcomes(repo, now);
  const code = view.unavailable ? 1 : 0;
  if (json) return { code, out: JSON.stringify(view, null, 2) };
  const context = (r: { shape: string; difficulty: string; scope: string }) => `${r.shape} ${r.difficulty} scope ${r.scope.slice(0, 10)}`;
  return { code, out: [
    `Fleet outcomes · ${view.verified} verified · local only${view.since ? ` · since ${view.since}` : ""}`,
    ...view.workers.map(r => `worker ${r.adapter}:${r.model} ${r.channel} ${r.tier} ${r.effort ?? "default"} · ${context(r)} · ${r.train.runs} training / ${r.holdout.runs} holdout runs · ${r.reason ?? `score ${r.score!.toFixed(3)}`} · ${r.cost.meanUsd ? `mean USD ${r.cost.meanUsd.join("–")} (${r.cost.priced}/${r.samples} priced)` : "cost unknown"}`),
    ...view.reviewers.map(r => `reviewer ${r.reviewer} ${r.channel} · ${context(r)} · ${r.samples} delivered approvals · ${r.medianSeatMs === null ? "insufficient" : `median ${r.medianSeatMs} ms`} (not a quality score)`),
    `Excluded: ${Object.entries(view.excluded).map(([k, n]) => `${k}: ${n}`).join(", ") || "none"}`,
  ].join("\n") };
}
