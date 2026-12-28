// Queue row 616: a seat whose account has used up its allowance answers at once, with the CLI's own words and no verdict. That is
// neither silence nor a broken verdict: asking again before the limit ends gets the same answer. Pure: no file, no clock but `now`.

import { stripVTControlCharacters } from "node:util";

export interface UsageLimit {
  /** The CLI's words, on one line. */
  readonly said: string;
  /** When the limit ends (ISO), if the CLI said so in a form a program can read. */
  readonly resetsAt?: string;
}

const SAID_MAX = 200;
const oneLine = (text: string): string => text.replace(/[\s{}]+/g, " ").trim().slice(0, SAID_MAX);

/** The line a stream decoder gives instead of an answer. It holds no brace, so nothing can read a verdict in it. */
export const usageLimitLine = (said: string, resetsAt?: string): string =>
  `usage limit reached${resetsAt ? ` until ${resetsAt}` : ""}: ${oneLine(said) || "the CLI gave no words"}`;

const DECODED_RE = /^usage limit reached(?: until (\d{4}-\d\d-\d\dT[\d:.]+Z))?: (.+)$/u;
// A CLI without a stream says it on a line of its own, as Codex does ("You've hit your usage limit. … try again …"). An app has limits
// too, so no other name of one counts, and what stands before it (a quote, a diff's space or plus) makes it a quotation, but for a CLI's mark.
const SAID_RE = /^(?:\s*[■⎿⏺●⚠✖✗]\uFE0F?\s*)?(?:error:\s*)?(you(?:['’]ve| have) (?:hit|reached) your (?:usage|session|weekly|\d+-hour) limit\b.*)$/iu;
/** The end of a pane's dispatch script and what the shell writes after it. */
const EXIT_RE = /^[^\n]*TICKMARKR_EXIT_\w+:\d(?![\s\S]*TICKMARKR_EXIT_\w+:\d)[\s\S]*/mu;
const FENCE_RE = /^\s*(?:`{3}|~{3})/u;
/** The CLI stops there, so its words are the last ones; it adds a hint or a token count at most. What a reviewer quoted further up is not. */
const LAST_LINES = 4;

/** How a seat ended. */
export interface SeatEnd {
  exitCode?: number;
  /** The seat's stream, when its CLI has one. It then says by itself whether the account's allowance was refused (`limited`). */
  streamRaw?: string;
  limited?: boolean;
}

/**
 * The usage limit that ended a seat without a verdict, read from its output; undefined when it says none. Words alone say it only for
 * a CLI that has nothing better, and only when it failed: one with a stream says so there, and one that ended well was not refused.
 */
export function readUsageLimit(raw: string, end: SeatEnd): UsageLimit | undefined {
  if (end.limited) {
    const decoded = DECODED_RE.exec(raw.trim());
    return decoded ? { said: decoded[2]!, ...(decoded[1] ? { resetsAt: decoded[1] } : {}) } : undefined;
  }
  if (end.streamRaw !== undefined || !end.exitCode) return undefined;
  const last = stripVTControlCharacters(raw).replace(EXIT_RE, "").split("\n").map((line) => line.trimEnd()).filter((line) => line !== "").slice(-LAST_LINES);
  for (const line of last.reverse()) {
    if (FENCE_RE.test(line)) return undefined; // what stands above the end of a quotation is quoted
    const said = SAID_RE.exec(line);
    if (said) return { said: oneLine(said[1]!) };
  }
  return undefined;
}

/** The limit in one clause, for a person. */
export const limitWords = (seat: "judge" | "reviewer", { said, resetsAt }: UsageLimit): string =>
  `the ${seat}'s account is at its usage limit${resetsAt ? ` until ${resetsAt}` : ""}: "${said}"`;

/** A usage limit as a strike in the run's tally of review seats: unlike a missing verdict, one is enough. */
export const usageLimitStrike = (resetsAt?: string): string => `usage-limit${resetsAt ? ` until ${resetsAt}` : ""}`;
const STRIKE_RE = /^usage-limit(?: until (\S+))?$/;

/** The strikes that are missing verdicts: two of them retire a seat for the rest of the run. */
export const verdictStrikes = (causes: readonly string[]): string[] => causes.filter((cause) => !STRIKE_RE.test(cause));

/** Why a seat with these strikes is out of the run's reviews at `now`; undefined when it is not. */
export function whyRetired(causes: readonly string[], now: number = Date.now()): string | undefined {
  if (verdictStrikes(causes).length >= 2) return "two real no-verdicts";
  const limits = causes.flatMap((cause) => {
    const strike = STRIKE_RE.exec(cause);
    return strike && !(Date.parse(strike[1] ?? "") <= now) ? [strike[1]] : [];
  });
  if (limits.length === 0) return undefined;
  const until = limits.at(-1);
  return `its account's usage limit${until ? `, which ends ${until}` : ""}`;
}
