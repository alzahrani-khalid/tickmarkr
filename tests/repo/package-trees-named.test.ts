import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { expect, test } from "vitest";
import { CURRENT_SNAPSHOT, SHIPPED_DIGESTS, SHIPPED_SNAPSHOTS } from "../../src/cli/shipped-skill-files.js";

const ROOT = join(import.meta.dirname, "../..");
const SKILL = "tickmarkr-overseer";
const SKILL_ROOT = join(ROOT, "skills", SKILL);
const EVIDENCE = "references/evidence-discipline.md";
const REPO_DOC = join(ROOT, "CLAUDE.md");

test("test: the two shipped tree sentences and the repository one where its file exists name the six trees of package.json files", () => {
  const { files } = JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8")) as { files: string[] };
  const trees = `\`files: [${files.join(", ")}]\``;
  const generatedTrees = "with the runtime in `src/**` compiled into `dist` and `schema` generated from source types";
  const fixTrees = "`src/**`, `skills/**`, `fixtures/**`, `hooks/**`, or `.claude-plugin/**`";
  const read = (path: string) => readFileSync(path, "utf8").replace(/\s+/g, " ");

  expect(read(join(SKILL_ROOT, "SKILL.md"))).toContain(
    `7. **Every fix is evaluated for shipping.** The tarball carries ${trees}, ${generatedTrees}`,
  );
  const evidence = read(join(SKILL_ROOT, EVIDENCE));
  expect(evidence).toContain(`and \`~/.claude/\` reach **nobody**. The tarball carries ${trees}, ${generatedTrees}.`);
  expect(evidence).toContain(`**Ask of every finding, at the moment it is made: which of ${fixTrees} carries this?**`);
  if (existsSync(REPO_DOC)) {
    expect(read(REPO_DOC)).toContain(
      `If yes, the fix belongs in ${fixTrees}: the package carries ${trees}, ${generatedTrees}.`,
    );
  }
});

test("test: the provenance module records the digests of the two skill files whose bytes now name the six trees", () => {
  const current = SHIPPED_SNAPSHOTS[SKILL]?.[CURRENT_SNAPSHOT[SKILL]!];
  for (const file of ["SKILL.md", EVIDENCE]) {
    const hash = createHash("sha256").update(readFileSync(join(SKILL_ROOT, file))).digest("hex");
    expect(SHIPPED_DIGESTS[current?.[file] ?? -1], file).toBe(hash);
  }
});
