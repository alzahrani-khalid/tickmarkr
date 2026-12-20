import { z } from "zod";

// Fixed, finite holes, not snippets or expressions. Keep the two independent
// oracles (linear search and exhaustive slices) out of the model's prompt.
export const ANSWER = z.tuple([
  z.string().regex(/^[a-f0-9]{32}$/),
  z.tuple([z.enum(["<", "<=", ">", ">="]), z.int().min(0).max(1), z.int().min(-1).max(0)]),
  z.tuple([z.enum(["+", "-"]), z.int().min(-1).max(1), z.enum(["first", "last"]), z.enum(["min", "max"])]),
]);
export type Answer = z.infer<typeof ANSWER>;

const afterEquals = (nonce: string) => (parseInt(nonce[0], 16) & 1) !== 0;
const longest = (nonce: string) => (parseInt(nonce[1], 16) & 1) !== 0;

export function challengePrompt(nonce: string): string {
  return `Repair two algorithms by filling the holes. Reason without tools. Do not run commands or read or write files.
1. In ascending sorted array a, return the first index with value ${afterEquals(nonce) ? "strictly greater than" : "greater than or equal to"} x, or length(a) if none.
lo = 0; hi = length(a)
while lo < hi:
  m = floor((lo + hi)/2)
  if a[m] CMP x: lo = m + L
  else: hi = m + H
return lo
Choose CMP from "<", "<=", ">", ">="; L from 0,1; H from -1,0.
2. Return the length of the ${longest(nonce) ? "longest" : "shortest"} nonempty contiguous slice of an arbitrary signed integer array a summing to k, or 0 if absent.
seen = {0: START}; sum = 0; lengths = []
for i = 0 .. length(a)-1:
  sum += a[i]
  key = sum OP k
  if key in seen: append i - seen[key] to lengths
  store i under sum in seen, keeping KEEP occurrence (including the initial entry)
return 0 if lengths is empty else REDUCE(lengths)
Choose OP from "+", "-"; START from -1,0,1; KEEP from "first", "last"; REDUCE from "min", "max".
Return only one JSON array, replacing the uppercase holes with the chosen JSON values:
["${nonce}",[CMP,L,H],[OP,START,KEEP,REDUCE]]`;
}

// Simulate ONLY these harness-owned operations. A non-progressing loop fails.
function boundary(a: number[], x: number, [cmp, l, h]: Answer[1]): number {
  let lo = 0, hi = a.length;
  while (lo < hi) {
    const m = Math.floor((lo + hi) / 2);
    const advance = cmp === "<" ? a[m] < x : cmp === "<=" ? a[m] <= x : cmp === ">" ? a[m] > x : a[m] >= x;
    if (advance) {
      if (m + l <= lo) return -1;
      lo = m + l;
    } else hi = m + h;
  }
  return lo;
}

function span(a: number[], k: number, [op, start, keep, reduce]: Answer[2]): number {
  const seen = new Map([[0, start]]), lengths: number[] = [];
  let sum = 0;
  for (const [i, n] of a.entries()) {
    sum += n;
    const prior = seen.get(op === "+" ? sum + k : sum - k);
    if (prior !== undefined) lengths.push(i - prior);
    if (keep === "last" || !seen.has(sum)) seen.set(sum, i);
  }
  return lengths.length ? Math[reduce](...lengths) : 0;
}

export function passes([nonce, search, slice]: Answer): boolean {
  for (const a of [[], [0], [-3, -2, -2, 0, 2], [1, 1, 1, 1], [-2, 0, 1, 3, 3, 4]]) {
    for (let x = -4; x <= 5; x++) {
      const at = a.findIndex(v => afterEquals(nonce) ? v > x : v >= x);
      if (boundary(a, x, search) !== (at < 0 ? a.length : at)) return false;
    }
  }
  for (const a of [[], [0], [2], [0, 0, 1], [-3, 2, 1, -2, 3, 0, 1], [1, 1, -1, 2, -2]]) {
    for (let k = -4; k <= 5; k++) {
      let best = 0;
      for (let i = 0; i < a.length; i++) {
        let sum = 0;
        for (let j = i; j < a.length; j++) {
          sum += a[j];
          const n = j - i + 1;
          if (sum === k && (!best || (longest(nonce) ? n > best : n < best))) best = n;
        }
      }
      if (span(a, k, slice) !== best) return false;
    }
  }
  return true;
}

export function score(stdout: string, nonce: string): Answer | undefined {
  try {
    const answer = ANSWER.parse(JSON.parse(stdout));
    // The vocabulary contains no whitespace. Reject alternate numeric forms
    // (e.g. a tiny exponent rounded to zero) and escaped lookalikes too.
    if (JSON.stringify(answer) !== stdout.replace(/[ \t\r\n]/g, "")) return;
    if (answer[0] === nonce && passes(answer)) return answer;
  } catch { /* no recovery from partial output, extra text or another JSON shape */ }
  return undefined;
}
