import { readFileSync, readdirSync, existsSync } from "node:fs";
import { join, resolve } from "node:path";
import { expect, test } from "vitest";

// Shipped skill text states rules. Incident dates, ledger ids and source paths are how old stories grow back
// into it, so each file's count of the three may fall and never rise. After a cut, lower the ceiling here.
const SKILLS = resolve(import.meta.dirname, "../../skills");
type Counts = { dates: number; ids: number; paths: number };
const CEILINGS: Record<string, Counts> = {
  "tickmarkr-auto/SKILL.md": { dates: 0, ids: 11, paths: 0 },
  "tickmarkr-loop/SKILL.md": { dates: 0, ids: 15, paths: 0 },
  "tickmarkr-loop/references/cockpit.md": { dates: 1, ids: 4, paths: 2 },
  "tickmarkr-overseer/SKILL.md": { dates: 20, ids: 41, paths: 2 },
  "tickmarkr-overseer/references/context-supervision.md": { dates: 6, ids: 4, paths: 0 },
  "tickmarkr-overseer/references/evidence-discipline.md": { dates: 21, ids: 8, paths: 0 },
  "tickmarkr-overseer/references/pane-mechanics.md": { dates: 8, ids: 5, paths: 0 },
  "tickmarkr-overseer/references/release-proof.md": { dates: 3, ids: 9, paths: 0 },
  "tickmarkr-overseer/references/security-briefing.md": { dates: 1, ids: 0, paths: 0 },
  "tickmarkr-overseer/references/specialist-pipeline.md": { dates: 2, ids: 8, paths: 2 },
  "tickmarkr-overseer/references/watchers.md": { dates: 8, ids: 11, paths: 0 },
  "tickmarkr-verify/SKILL.md": { dates: 0, ids: 0, paths: 1 }, // the example for --files
};

function sediment(text: string): Counts {
  const count = (pattern: RegExp) => (text.match(pattern) ?? []).length;
  return {
    dates: count(/\b20\d\d-\d\d-\d\d\b/g),
    ids: count(/\b(?:OBS|ANL|D)-\d+\b|\bqueue row \d+/gi),
    paths: count(/\bsrc\/[\w./-]+/g),
  };
}

function shipped(): string[] {
  return readdirSync(SKILLS).flatMap((skill) => {
    const references = join(SKILLS, skill, "references");
    return [
      ...(existsSync(join(SKILLS, skill, "SKILL.md")) ? [`${skill}/SKILL.md`] : []),
      ...(existsSync(references) ? readdirSync(references).filter((f) => f.endsWith(".md")).map((f) => `${skill}/references/${f}`) : []),
    ];
  }).sort();
}

function risen(name: string, text: string): string[] {
  const ceiling = CEILINGS[name];
  if (!ceiling) return [`${name}: no ceiling recorded`];
  const now = sediment(text);
  return (Object.keys(now) as (keyof Counts)[])
    .filter((kind) => now[kind] > ceiling[kind])
    .map((kind) => `${name}: ${now[kind]} ${kind}, ceiling ${ceiling[kind]}`);
}

test("every shipped skill file holds no more incident dates, ledger ids and source paths than its recorded ceilings, and every ceiling names a shipped file", () => {
  expect(shipped().flatMap((name) => risen(name, readFileSync(join(SKILLS, name), "utf8")))).toEqual([]);
  expect(Object.keys(CEILINGS).sort()).toEqual(shipped());
});

test("one planted date, ledger id or source path that lifts a skill file above its ceiling is named with the file and the count", () => {
  for (const name of shipped()) {
    const ceiling = CEILINGS[name]!;
    const planted = (kind: keyof Counts, token: string) => Array.from({ length: ceiling[kind] + 1 }, () => token).join("\n");
    expect(risen(name, planted("dates", "2026-08-06"))).toEqual([`${name}: ${ceiling.dates + 1} dates, ceiling ${ceiling.dates}`]);
    expect(risen(name, planted("ids", "OBS-437"))).toEqual([`${name}: ${ceiling.ids + 1} ids, ceiling ${ceiling.ids}`]);
    expect(risen(name, planted("paths", "src/run/daemon.ts"))).toEqual([`${name}: ${ceiling.paths + 1} paths, ceiling ${ceiling.paths}`]);
  }
});
