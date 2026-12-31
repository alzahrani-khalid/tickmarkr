import { spawnSync } from "node:child_process";
import { expect, test } from "vitest";
import { redactGateOutput, secretsIn, withoutSecrets } from "../../src/gates/baseline.js";

// Queue row 668 (v3.1.3): how a script can write a password. What the program gets is asked of the real shell.
const WRITTEN = ["Tr33Blossom", "'Tr33 Blossom'", '"Tr33 Blossom"', '"Tr33\\$Blossom"', '"Tr33\\"Blossom"', '"Tr33\\\\Blossom"', "Tr33\\$Blossom", "Tr33\\ Blossom", "Tr33\\&Blossom", "'Tr33$Blossom'", '"Tr33\\`Blossom"', '"Tr33;Blossom"', "Tr33\\\nBlossom", '"Tr33\\\nBlossom"'];

test.each(WRITTEN)("DB_PASSWORD=%s is taken out as it is written and as the program gets it", (value) => {
  const line = `DB_PASSWORD=${value} node print.js`;
  const got = spawnSync("bash", ["-c", `DB_PASSWORD=${value} node -p process.env.DB_PASSWORD`], { encoding: "utf8" }).stdout.trim();
  expect(got).toMatch(/^Tr33.*Blossom$/);
  for (const text of [`> shop@1.0.0 test\n> ${line}\n`, `connecting as ${got} now`]) {
    expect(redactGateOutput(text, {}, secretsIn([line])), text).not.toMatch(/Tr33|Blossom/);
    expect(withoutSecrets(text, [line]), text).not.toMatch(/Tr33|Blossom/);
  }
  expect(redactGateOutput("3 passed, connecting", {}, secretsIn([line]))).toBe("3 passed, connecting");
});

test("a value that the shell computes is not known, and an ordinary one stays", () => {
  expect(secretsIn(['DB_PASSWORD="$(cat secret)" jest', "NODE_ENV=production jest"])).toBe("");
  expect(redactGateOutput("in production mode", {}, secretsIn(["NODE_ENV=production jest"]))).toBe("in production mode");
});
