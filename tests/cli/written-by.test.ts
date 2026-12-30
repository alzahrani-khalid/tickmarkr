import { execFileSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, test, vi } from "vitest";
import * as registry from "../../src/adapters/registry.js";
import { verify } from "../../src/cli/commands/verify.js";
import { writersOf } from "../../src/cli/written-by.js";
import type { GateResult } from "../../src/gates/types.js";
import { gitSync } from "../../src/run/git.js";
import { authedModels, makeRepo, makeTestTempDir } from "../helpers/tmprepo.js";

const git = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8", stdio: "pipe" }).trim();
/** A branch with one commit for each message, by its author. */
function branch(...commits: { message: string; author?: string }[]): string {
  const cwd = makeRepo({ "src.txt": "base\n", ".gitignore": ".tickmarkr/\n" });
  git(cwd, "checkout", "-q", "-b", "work");
  commits.forEach(({ message, author }, at) => {
    writeFileSync(join(cwd, "src.txt"), `base\n${at}\n`);
    git(cwd, "commit", "-q", "--no-gpg-sign", ...(author ? [`--author=${author}`] : []), "-am", message);
  });
  return cwd;
}
const by = (name: string) => `change\n\nWhat it does.\n\nCo-Authored-By: ${name}`;

describe("who wrote a commit", () => {
  test("agents are read from the commits, and people are not", () => {
    const read = (...commits: Parameters<typeof branch>) => { const cwd = branch(...commits); return writersOf(cwd, "main", "HEAD", gitSync); };
    // Several in one repository, so that this stays quick: each one is a commit of its own.
    expect(read(
      { message: by("Claude Opus 5.6 <noreply@anthropic.com>") }, { message: by("Claude <noreply@anthropic.com>") }, { message: by("Codex <noreply@openai.com>") },
      { message: "x", author: "gemini-code-assist[bot] <176961590+gemini-code-assist[bot]@users.noreply.github.com>" }, { message: by("aider (gpt-5.5) <aider@aider.chat>") },
      // Git reads only the last paragraph as trailers, and Claude Code writes one more behind its own.
      { message: `${by("Claude Fable 5.2 <noreply@anthropic.com>")}\n\nClaude-Session: https://example.com/1` }, { message: by("aider (openrouter/google/gemini-4-neon) <aider@aider.chat>") },
      { message: "x\n\n🤖 Generated with [Claude Code](https://claude.com/claude-code)\n\nmore" }, { message: "x", author: "devin-ai-integration[bot] <158243242+devin-ai-integration[bot]@users.noreply.github.com>" },
      { message: by("Cursor <cursoragent@cursor.com>") }, { message: "x", author: "copilot-swe-agent[bot] <198982749+Copilot@users.noreply.github.com>" },
    )).toEqual(expect.arrayContaining([
      { name: "Claude Opus 5.6", maker: "anthropic" }, { name: "Claude", maker: "anthropic" }, { name: "Codex", maker: "openai" },
      { name: "gemini-code-assist", maker: "google" }, { name: "aider (gpt-5.5)", maker: "openai" }, { name: "Cursor" }, { name: "copilot-swe-agent" },
      { name: "Claude Fable 5.2", maker: "anthropic" }, { name: "aider (openrouter/google/gemini-4-neon)", maker: "google" }, { name: "devin-ai-integration" },
    ]));
    // People: a first name, an employee of a maker, and a word in the text that is no trailer.
    expect(read({ message: by("Claude Dupont <claude.dupont@example.com>") }, { message: "x", author: "Claude <claude@example.com>" }, { message: by("Ada L. <ada@anthropic.com>") }, { message: by("Devin <devin@example.com>") },
      { message: "ask Claude Opus 5.6 <noreply@anthropic.com> about it\n\nand then more" })).toEqual([]);
    // Only the commits that are checked count.
    const cwd = branch({ message: by("Claude <noreply@anthropic.com>") }, { message: "by hand" });
    expect(writersOf(cwd, "HEAD~1", "HEAD", gitSync)).toEqual([]);
  }, 60_000);
});

describe("a reviewer of another maker", () => {
  afterEach(() => { vi.unstubAllEnvs(); vi.restoreAllMocks(); });
  const seat = (model: string, vendor: string) => ({ adapter: "fake", vendor, model, channel: "sub" as const, tier: "frontier" as const });
  const CLAUDE = seat("fake-1", "anthropic"), OPENAI = seat("fake-2", "openai");
  async function reviewed(cwd: string, review: ReturnType<typeof seat>[], ...args: string[]) {
    const script = join(makeTestTempDir("written-by-"), "script.json");
    writeFileSync(script, JSON.stringify({ tasks: {}, review: { approve: true, issues: [] } }));
    vi.stubEnv("TICKMARKR_FAKE_SCRIPT", script);
    mkdirSync(join(cwd, ".tickmarkr"), { recursive: true });
    writeFileSync(join(cwd, ".tickmarkr", "config.yaml"), "gates: { noTests: true }\n");
    registry.writeDoctor(cwd, { fake: { installed: true, authed: true, models: [], modelAuth: authedModels(["fake-1", "fake-2"]) } });
    vi.spyOn(console, "error").mockImplementation(() => {});
    vi.spyOn(registry, "rolePools").mockReturnValue({ judge: [], review } as never);
    const answer = JSON.parse((await verify(["--json", ...args], cwd)).out) as { verdict: string; notRun: { gate: string; why: string }[]; results: GateResult[]; writers?: unknown };
    return { ...answer, reviewer: answer.results.find(({ gate }) => gate === "review")?.meta?.reviewer };
  }

  test("a model of the maker that the commits name does not review", async () => {
    const cwd = branch({ message: by("Claude Opus 5.6 <noreply@anthropic.com>") });
    expect(await reviewed(cwd, [CLAUDE, OPENAI])).toMatchObject({ verdict: "GREEN", reviewer: "fake:fake-2", writers: [{ name: "Claude Opus 5.6", maker: "anthropic" }] });
    const alone = await reviewed(cwd, [CLAUDE]);
    expect(alone).toMatchObject({ verdict: "INCOMPLETE", reviewer: undefined, notRun: [{ gate: "review" }] });
    expect(alone.notRun[0]!.why).toContain("the commits say that Claude Opus 5.6 wrote this, and no model of another maker is logged in");
    // Whoever says who wrote it is believed.
    expect(await reviewed(cwd, [CLAUDE], "--author", "human")).toMatchObject({ verdict: "GREEN", reviewer: "fake:fake-1" });
  }, 60_000);

  test("nor does it judge a criterion, although the settings name it", async () => {
    const cwd = branch({ message: by("Claude <noreply@anthropic.com>") }), criteria = join(makeTestTempDir("criteria-"), "criteria");
    writeFileSync(criteria, "judge: the text is right\n");
    const judgedBy = async (judge: ReturnType<typeof seat>[]) => {
      const script = join(makeTestTempDir("judged-by-"), "script.json");
      writeFileSync(script, JSON.stringify({ tasks: {}, judge: { pass: true, criteria: [{ criterion: "c1", met: true, reason: "src.txt:2" }] }, review: { approve: true, issues: [] } }));
      vi.stubEnv("TICKMARKR_FAKE_SCRIPT", script);
      mkdirSync(join(cwd, ".tickmarkr"), { recursive: true });
      writeFileSync(join(cwd, ".tickmarkr", "config.yaml"), "judge: { adapter: fake, model: fake-1 }\ngates: { noTests: true }\n");
      registry.writeDoctor(cwd, { fake: { installed: true, authed: true, models: [], modelAuth: authedModels(["fake-1", "fake-2"]) } });
      vi.spyOn(console, "error").mockImplementation(() => {});
      vi.spyOn(registry, "rolePools").mockReturnValue({ judge, review: [OPENAI] } as never);
      const { results } = JSON.parse((await verify(["--json", "--criteria", criteria], cwd)).out) as { results: GateResult[] };
      return results.find(({ gate }) => gate === "acceptance")?.meta;
    };
    const other = await judgedBy([CLAUDE, OPENAI]);
    expect(other).toMatchObject({ judge: "fake:fake-2" });
    expect(other).not.toHaveProperty("judgeIndependent");
    // No other one is logged in: it judges, and the result says of what maker it is.
    expect(await judgedBy([CLAUDE])).toMatchObject({ judge: "fake:fake-1", judgeIndependent: false });
  }, 60_000);

  test("--author without a value starts nothing", async () => {
    await expect(verify(["--author", ""], branch({ message: "x" }))).rejects.toThrow("--author needs a value: <adapter:model>, or human");
  });

  test("what nobody named is said, and the review runs", async () => {
    const cwd = branch({ message: by("Cursor <cursoragent@cursor.com>") });
    expect(await reviewed(cwd, [CLAUDE])).toMatchObject({ verdict: "GREEN", reviewer: "fake:fake-1" });
    vi.spyOn(registry, "rolePools").mockReturnValue({ judge: [], review: [CLAUDE] } as never);
    expect((await verify([], cwd)).out).toContain("Reviewer: the commits name Cursor, but not whose model it used, so the reviewer can be of the same maker. Name the writer: --author <adapter:model>, or --author human");
  }, 60_000);
});
