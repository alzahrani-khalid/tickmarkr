import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { execFileSync, execSync, spawnSync } from "node:child_process";
import { afterAll, beforeAll, describe, test, expect } from "vitest";
import { parse as parseYaml } from "yaml";
import { makeRepo } from "../helpers/tmprepo.js";
import { candidateCheckout, childEnv, greenArtifacts, recordedRun, recordedRuns, RUN_ID } from "../fixtures/ci/recorded-run.js";
import { ownedFailures, runOwned } from "../helpers/owned-process.js";
import { skillCorpus } from "../helpers/skill-reading.js";

const ROOT = execSync("git rev-parse --show-toplevel", { encoding: "utf8" }).trim();
const RELEASING_MD = join(ROOT, "RELEASING.md");
const CHANGELOG_MD = join(ROOT, "CHANGELOG.md");
const PACKAGE_JSON = join(ROOT, "package.json");
const RELEASE_YML = join(ROOT, ".github/workflows/release.yml");
const EXPORT_SCRIPT = join(ROOT, "scripts/export-public.sh");
const MIRROR_HOOK_INSTALLER = join(ROOT, ".planning/install-mirror-hooks.sh");
const OVERSEER_SKILL = join(ROOT, "skills/tickmarkr-overseer/SKILL.md");
const OVERSEER_SKILL_TWIN = join(ROOT, ".claude/skills/tickmarkr-overseer/SKILL.md");
const OVERSEER_SKILL_TWIN_SKIP_REASON = existsSync(join(ROOT, ".claude/skills"))
  ? undefined
  : "exported-tree context: .claude/skills is absent";
const PUBLIC_HTTPS = "https://github.com/alzahrani-khalid/tickmarkr.git";
const PUBLIC_SSH = "git@github.com:alzahrani-khalid/tickmarkr.git";

function readFile(path: string): string {
  return readFileSync(path, "utf8");
}

function getCurrentVersion(): string {
  const pkg = JSON.parse(readFile(PACKAGE_JSON));
  return pkg.version;
}

// v2.8.2 T6: the comment block directly above the step that calls the shipped grader — the publish gate
function publishGateComment(): string {
  const content = readFile(RELEASE_YML);
  const call = content.indexOf("bash skills/tickmarkr-overseer/scripts/grade-ci.sh ");
  expect(call, "the publish gate calls the shipped grader").toBeGreaterThan(0);
  const match = content.slice(0, content.lastIndexOf("\n      - ", call) + 1).match(/((?:[ \t]*#[^\n]*\n)+)$/);
  expect(match, "the publish gate needs its adjacent explanation").toBeTruthy();
  return match![1];
}

function perReleaseSteps(): string {
  const content = readFile(RELEASING_MD);
  const match = content.match(/Per release:\n([\s\S]*?)(?=\n## Post-publish local sync)/);
  expect(match, "the per-release runbook section is missing").toBeTruthy();
  return match![1];
}

function postPublishScaffoldStep(): string {
  const content = readFile(RELEASING_MD);
  const section = content.match(
    /## Post-publish local sync \(mandatory\)\n([\s\S]*?)(?=\n## Public GitHub export)/
  );
  expect(section, "the post-publish local-sync section is missing").toBeTruthy();
  const step = section![1].match(/(?:^|\n)3\. ([\s\S]*)$/);
  expect(step, "the post-publish scaffold-refresh step is missing").toBeTruthy();
  return step![1];
}

describe("release documentation", () => {
  describe("RELEASING.md", () => {
    test("the releasing guide passes the mirror to verify export in step three", () => {
      const step3 = perReleaseSteps().match(/(?:^|\n)3\. ([\s\S]*?)(?=\n4\. )/)?.[1] ?? "";
      expect(step3).toContain("npm run-script verify:export -- --onto /path/to/tickmarkr-public-mirror");
    });

    test("the releasing documentation describes committing each export on top of a persistent clone of the public repository instead of a recurring force push", () => {
      const content = readFile(RELEASING_MD);
      expect(content).toContain("append-only");
      expect(content).toContain("persistent clone");
      expect(content).toContain("Do not force-push");
      expect(content).toMatch(
        /commit.*on top.*main.*normal fast-forward.*never force-push/is
      );
    });

    test("the releasing documentation states the public history is append only with one commit per release", () => {
      const content = readFile(RELEASING_MD);
      expect(content).toContain("append-only");
      expect(content).toContain("one commit per release");
      expect(content).toMatch(/append-only.*history.*one commit per release/is);
    });

    test("the releasing documentation accurately describes the export script generating a public ignore file", () => {
      const content = readFile(RELEASING_MD);
      expect(content).toContain(".gitignore");
      expect(content).toContain("Generates a `.gitignore`");
      expect(content).toContain("node_modules/");
      expect(content).toContain("dist/");
      expect(content).toContain("coverage/");
      expect(content).toContain(".tickmarkr/");
    });

    test("the releasing documentation accurately describes which documentation pages the export now ships", () => {
      const content = readFile(RELEASING_MD);
      expect(content).toContain("Public documentation included");
      const expectedPages = [
        "ARCHITECTURE.md",
        "CLI-DESIGN.md",
        "CONVENTIONS.md",
        "INTEGRATIONS.md",
        "STACK.md",
        "STRUCTURE.md",
        "TESTING.md",
      ];
      for (const page of expectedPages) {
        expect(content).toContain(page);
      }
      expect(content).toContain("Private documentation pages");
      expect(content).toContain("CONCERNS.md");
    });

    test("the releasing documentation states the trusted-publisher binding follows repository identity and must be re-saved after a rename", () => {
      const content = readFile(RELEASING_MD);
      expect(content).toContain("follows the repository **identity**");
      expect(content).toMatch(/trusted-publisher binding/i);
      expect(content).toMatch(/binding.*followed.*renamed/is);
      expect(content).toMatch(/rename.*binding must be re-saved/is);
    });

    test("the releasing documentation's append-only one-commit-per-release language is unchanged from its prior form", () => {
      const content = readFile(RELEASING_MD);
      // pinned verbatim as this language read before the v1.60 truth-check rewrite
      expect(content).toContain(
        "The private development repository retains full history; the public repository follows an append-only model with one commit per release."
      );
      expect(content).toContain(
        "The public repository maintains **append-only history** with one commit per release."
      );
      expect(content).toContain(
        "**Do not force-push:** Public history is append-only. Force-pushing orphans external forks and invalidates open pull requests. Each release is one new commit on top of `main`."
      );
    });

    test("the release runbook names the installer as a prerequisite of the mirror clone beside the clone step, so a runbook mentioning it only as advice after the push fails", () => {
      const content = readFile(RELEASING_MD);
      const cloneStep = content.match(
        /1\. Clone the public repository[\s\S]*?(?=\n2\. For each release)/
      );
      expect(cloneStep, "the one-time mirror clone step is missing").toBeTruthy();
      expect(cloneStep![0]).toContain("prerequisite");
      expect(cloneStep![0]).toContain("Git hooks are **not cloned**");
      expect(cloneStep![0]).toContain("bash .planning/install-mirror-hooks.sh");
      expect(content.indexOf("bash .planning/install-mirror-hooks.sh")).toBeLessThan(
        content.indexOf("push origin main")
      );
    });

    test("test: the runbook's release steps place the mirror main push before a wait on the full-suite workflow reporting green and the tag push after it, compared by position in the document rather than by presence; a runbook naming the wait anywhere after the tag step fails", () => {
      const steps = perReleaseSteps();
      const mirrorPush = steps.indexOf(
        "git -C /path/to/tickmarkr-public-mirror push origin HEAD:main"
      );
      const fullSuiteWait = steps.indexOf(
        "Wait for the [`CI (public)`](.github/workflows/ci.public.yml) workflow run"
      );
      // OBS-713: the tag example tracks the package version by a separate gate (version.test.ts), so
      // locating it by a version literal reds this test on every release bump. Match the SHAPE.
      const tagPush = steps.search(/git push origin v\d+\.\d+\.\d+\b/);

      expect(mirrorPush, "the mirror main push step is missing").toBeGreaterThanOrEqual(0);
      expect(fullSuiteWait, "the full-suite workflow wait is missing").toBeGreaterThanOrEqual(0);
      expect(tagPush, "the tag push step is missing").toBeGreaterThanOrEqual(0);
      expect(mirrorPush).toBeLessThan(fullSuiteWait);
      expect(fullSuiteWait).toBeLessThan(tagPush);
      expect(steps.lastIndexOf(
        "Wait for the [`CI (public)`](.github/workflows/ci.public.yml) workflow run"
      )).toBe(fullSuiteWait);
      expect(steps.slice(tagPush)).not.toContain(
        "Wait for the [`CI (public)`](.github/workflows/ci.public.yml) workflow run"
      );
    });

    test("test: the workflow the runbook waits on is triggered by a push to the branch the runbook pushes, read from the parsed workflow definition rather than from prose; a runbook waiting on a workflow no such push triggers can never go green and fails", () => {
      const steps = perReleaseSteps();
      const mirrorPush = steps.match(
        /git -C \/path\/to\/tickmarkr-public-mirror push origin ([^\s#]+):([^\s#]+)/
      );
      const wait = steps.match(
        /Wait for the \[`([^`]+)`\]\((\.github\/workflows\/[^)]+\.ya?ml)\) workflow run/
      );
      expect(mirrorPush, "the runbook must name the pushed mirror branch").toBeTruthy();
      expect(wait, "the runbook must link the workflow it waits on").toBeTruthy();

      const workflow = parseYaml(readFile(join(ROOT, wait![2]))) as {
        name?: string;
        on?: { push?: { branches?: string | string[] } };
      };
      expect(workflow.name).toBe(wait![1]);
      expect(workflow.on?.push, `${wait![2]} needs a push trigger`).toBeTruthy();
      const configuredBranches = Array.isArray(workflow.on!.push!.branches)
        ? workflow.on!.push!.branches
        : [workflow.on!.push!.branches];
      expect(configuredBranches).toContain(mirrorPush![2]);
    });

    test("test: the post-publish scaffold-refresh step names the consumer workspaces it applies to and states this repository's exclusion with its reason; a step whose scope still reads as this repository and each consumer repository fails", () => {
      const step = postPublishScaffoldStep();
      expect(step).toContain("tickmarkr init --agent --force --docs");
      expect(step).toContain("`SentioQ`");
      expect(step).toContain("`quranic-insights`");
      expect(step).not.toMatch(/this\s+repository\s+and\s+(?:each|every)\s+consumer\s+repository/i);
      expect(step).toMatch(/Do not run this scaffold-refresh step in the tickmarkr source repository/i);
      expect(step).toMatch(
        /tracked\s+scaffold sources.*installed package build.*reverted\s+tracked source.*installed build.*silently deleted a committed guard harvest/is
      );
    });

    test.skipIf(OVERSEER_SKILL_TWIN_SKIP_REASON !== undefined)("the overseer skill names the no-vitest-probe-while-live law the runner-name-never-in-argv law the files-versus-oracle pin sweep the verify-base gate for mid-run fixes the record grading at run-end bound to the mirror head the idle send with read-back and the registry re-read and RELEASING.md's steps 3 to 5 name lint in the proof the grader bound to the mirror head and the registry re-read as the diff shows in both skill twins and the release guide", () => {
      expect(
        existsSync(OVERSEER_SKILL_TWIN),
        "the installed overseer skill twin must exist in the private tree"
      ).toBe(true);
      for (const dir of [dirname(OVERSEER_SKILL), dirname(OVERSEER_SKILL_TWIN)]) {
        const skill = skillCorpus(dir);
        expect(skill).toContain("files[]-versus-oracle pin sweep");
        expect(skill).toMatch(/run is live[\s\S]*no `vitest` probe of any size/i);
        expect(skill).toContain("runner's name never enters a shell argv");
        expect(skill).toContain("tickmarkr verify --base <main>");
        expect(skill).toMatch(/GRADE PUBLIC CI FROM ITS RUN RECORD AND PROOF GROUPS AT RUN-END ONLY/);
        expect(skill).toContain("`scripts/grade-ci.sh <run-id> <mirror HEAD sha> <mirror clone> <tag>`");
        // v2.8.2 T3: the grader recomputes the tracked set from the commit, so no hand-derived count remains
        expect(skill).not.toContain("<expected-count>");
        expect(skill).toMatch(
          /seat-send to a WORKING seat leaves a DRAFT[\s\S]*idle[\s\S]*dim-only[\s\S]*read back activity or an ACK/
        );
        expect(skill).toMatch(/RE-READ THE REGISTRY BEFORE RULING/);
      }
      expect(readFile(OVERSEER_SKILL_TWIN)).toBe(readFile(OVERSEER_SKILL));

      const steps = perReleaseSteps();
      const step3 = steps.match(/(?:^|\n)3\. ([\s\S]*?)(?=\n4\. )/)?.[1] ?? "";
      const step4 = steps.match(/(?:^|\n)4\. ([\s\S]*?)(?=\n5\. )/)?.[1] ?? "";
      const step5 = steps.match(/(?:^|\n)5\. ([\s\S]*)$/)?.[1] ?? "";
      expect(step3).toContain("npm run-script verify:export");
      expect(step3).toContain("npm run lint");
      expect(step3).not.toContain("ls-files");
      expect(step4).toContain("grade-ci.sh");
      expect(step4).toMatch(/run-end[\s\S]*mirror's `HEAD`[\s\S]*never\s+the\s+badge/i);
      expect(step4).toContain("UNREADABLE");
      expect(step4).not.toContain("<N>");
      expect(step5).toContain("npm view tickmarkr version");
      expect(step5).toMatch(/Registry propagation[\s\S]*re-read the registry before ruling/i);
    });

    test.skipIf(OVERSEER_SKILL_TWIN_SKIP_REASON !== undefined)("test: the grade command the release runbook and the overseer law print, run verbatim with the mirror head and a mirror clone against a recorded green run, grades it GREEN, and the installed grader copy is byte-identical to the canonical one (G-F12)", { timeout: 600_000 }, async () => {
      // RELEASING.md step 4 prints one grade line; the overseer law prints one grade command
      const step4 = perReleaseSteps().match(/(?:^|\n)4\. ([\s\S]*?)(?=\n5\. )/)?.[1] ?? "";
      const runbook = step4.split("\n").map((line) => line.trim()).filter((line) => line.includes("grade-ci.sh") && line.startsWith("bash "));
      expect(runbook).toHaveLength(1);
      expect(runbook[0]).toMatch(/^bash skills\/tickmarkr-overseer\/scripts\/grade-ci\.sh <run-id> "\$MIRROR_COMMIT" \/path\/to\/tickmarkr-public-mirror v\d+\.\d+\.\d+$/);
      const law = [...skillCorpus(join(ROOT, "skills/tickmarkr-overseer")).matchAll(/`([^`\n]*grade-ci\.sh[^`\n]*)`/g)].map((match) => match[1]!);
      expect(law).toEqual(["scripts/grade-ci.sh <run-id> <mirror HEAD sha> <mirror clone> <tag>"]);

      const canonical = join(ROOT, "skills/tickmarkr-overseer/scripts/grade-ci.sh");
      const installed = join(ROOT, ".claude/skills/tickmarkr-overseer/scripts/grade-ci.sh");
      const root = realpathSync(mkdtempSync(join(tmpdir(), "tickmarkr-release-grade-")));
      try {
        // a mirror clone holding the exported commit, and the recorded green CI run of that commit
        const c = candidateCheckout(root);
        const { serve, exec } = recordedRuns(root);
        const green = recordedRun(c.head);
        const expectGreen = (graded: { status: number | null; stdout: string; stderr: string }, label: string) => {
          expect(graded.status, `${label}\n${graded.stdout}${graded.stderr}`).toBe(0);
          expect(graded.stdout, label).toContain(`RUN head=${c.head} expected=${c.head} status=completed conclusion=success`);
          for (const job of ["test", "test-macos"]) expect(graded.stdout, label).toMatch(new RegExp(`^${job}: GREEN$`, "m"));
          expect(graded.stdout, label).toMatch(/^VERDICT rc=0 /m);
        };
        // the runbook's line verbatim but for the run id and the mirror clone's path, run from this checkout's root
        // after the `MIRROR_COMMIT=<sha>` line export-public.sh --onto printed for that clone's head (step 3)
        const runbookLine = `MIRROR_COMMIT=${c.head}\n${runbook[0]!.replace("<run-id>", RUN_ID).replaceAll("/path/to/tickmarkr-public-mirror", c.dir)}`;
        expectGreen(await exec(serve(green, greenArtifacts(c)), "bash", ["-c", runbookLine], ROOT), "runbook");
        // the law's command with its placeholders filled, run from the skill's own directory
        const lawLine = law[0]!.replace("<run-id>", RUN_ID).replace("<mirror HEAD sha>", c.head).replace("<mirror clone>", c.dir).replace("<tag>", "v-law");
        expect(lawLine).not.toMatch(/[<>]/);
        expectGreen(await exec(serve(green, greenArtifacts(c)), "bash", ["-c", lawLine], join(ROOT, "skills/tickmarkr-overseer")), "law");
        // the binding is live: the same runbook line against a green run of the mirror's previous head reads UNREADABLE
        const stale = await exec(serve({ ...green, headSha: c.parent }, greenArtifacts(c)), "bash", ["-c", runbookLine], ROOT);
        expect(stale.status, stale.stdout).toBe(2);
        expect(stale.calls.filter((call) => call.startsWith("run download "))).toEqual([]);
        // the installed copy, reached by the same line, grades the run GREEN from the same checkout
        const installedLine = runbookLine.replace("bash skills/tickmarkr-overseer/", "bash .claude/skills/tickmarkr-overseer/");
        expect(installedLine).not.toBe(runbookLine);
        expectGreen(await exec(serve(green, greenArtifacts(c)), "bash", ["-c", installedLine], ROOT), "installed");
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
      // G-F12: the installed grader copy is byte-identical to the canonical one, and both are executable
      expect(readFileSync(installed), installed).toEqual(readFileSync(canonical));
      for (const path of [canonical, installed]) expect(statSync(path).mode & 0o111, path).not.toBe(0);
    });
  });

  describe("CHANGELOG.md", () => {
    test("the changelog contains a curated summary of every release from the last documented entry through the current package version", () => {
      const content = readFile(CHANGELOG_MD);
      // Extract major.minor from the full version (e.g., "1.58" from "1.58.0")
      const currentVersion = getCurrentVersion();
      const majorMinor = currentVersion.split(".").slice(0, 2).join(".");
      expect(content).toContain(`v${majorMinor}`);
      // Should have entry for v1.38 (the previous documented entry) and v1.58+
      expect(content).toContain("v1.38");
      expect(content).toContain("v1.58");
      expect(content).toMatch(/v1\.\d+.*breaking changes/is);
    });

    test("the changelog points readers to github releases for per release detail", () => {
      const content = readFile(CHANGELOG_MD);
      expect(content).toContain("GitHub Releases");
      expect(content).toContain("github.com/alzahrani-khalid/tickmarkr/releases");
    });

    test("the changelog breaking change entries remain true against the current source tree", () => {
      const content = readFile(CHANGELOG_MD);
      // v1.38 breaking changes: state directory, global config, native spec marker, resume
      expect(content).toMatch(/\.tickmarkr/);
      expect(content).toMatch(/XDG_CONFIG_HOME/);
      expect(content).toMatch(/tickmarkr:spec/);
      // Verify breaking changes are documented in detail
      expect(content).toContain("State directory");
      expect(content).toContain("Global config");
      expect(content).toContain("Native spec marker");
      expect(content).toContain("Resume");
    });
  });

  describe("release workflow publish guard and provenance", () => {
    test("the release workflow's publish job runs only when the repository matches the public identity", () => {
      const workflow = parseYaml(readFile(RELEASE_YML));
      const jobs = Object.values(workflow.jobs) as Array<{ if?: string; steps: Array<{ run?: string }> }>;
      const publishJobs = jobs.filter((job) =>
        job.steps.some((step) => step.run?.includes("npm publish"))
      );
      expect(publishJobs.length).toBeGreaterThan(0);
      for (const job of publishJobs) {
        expect(job.if).toBe("github.repository == 'alzahrani-khalid/tickmarkr'");
      }
    });

    test("the release workflow's publish step always includes the provenance flag", () => {
      const workflow = parseYaml(readFile(RELEASE_YML));
      const steps = (Object.values(workflow.jobs) as Array<{ steps: Array<{ run?: string }> }>)
        .flatMap((job) => job.steps)
        .filter((step) => step.run?.includes("npm publish"));
      expect(steps.length).toBeGreaterThan(0);
      for (const step of steps) {
        expect(step.run).toContain("--provenance");
      }
    });

    test("the release workflow contains no comment describing provenance as conditional on a future repository move", () => {
      const content = readFile(RELEASE_YML);
      const comments = content
        .split("\n")
        .filter((line) => line.trimStart().startsWith("#"));
      for (const comment of comments) {
        expect(comment).not.toMatch(/restore the flag|pending the squashed public export|stays private/i);
        expect(comment).not.toMatch(/provenance.*(when|until|pending|requires a PUBLIC)/i);
      }
    });

    test("the publish gate's comment states, beside the teardown-timeout evidence it already carries, that release trees have carried genuine assertion failures the subset does not run, so a comment left explaining the substitution by infrastructure alone fails", () => {
      const comment = publishGateComment();
      expect(comment).toMatch(/teardown.*timeout/is);
      expect(comment).toMatch(/release trees.*genuine assertion failures/is);
      expect(comment).toMatch(/artifact-scoped\s*#?\s*\n?\s*#?\s*subset does not run/is);
      expect(comment).toMatch(/v2\.1\.2.*three such failures/is);
      expect(comment).toMatch(/same failures on ubuntu and macOS/is);
      // N3 (ANL-022 X8): the cores are the measured ones, and no comment keeps the stale 2-core claim
      expect(comment).toContain("`fork cap 1 of 4 cores` on ubuntu-latest");
      expect(comment).toMatch(/`fork cap 1 of 3 cores` on macos-latest/);
      expect(readFile(RELEASE_YML)).not.toMatch(/2-core/);
    });

    test("that comment's ledger citation is qualified so it names exactly one of the two findings this project issued under that identifier, so a citation left ambiguous points a reader at either and fails", () => {
      const comment = publishGateComment();
      expect(comment.match(/\bOBS-148\b/g)).toHaveLength(1);
      expect(comment).toContain(
        "OBS-148 (release-runner CPU-starvation finding, 2026-07-24)"
      );
    });
  });

  // Behavioral check of `export-public.sh --onto <mirror>` against a synthetic source repo and a
  // local origin+clone pair. Skipped inside the exported public tree (the script never ships).
  describe("scripted mirror publish mode", { skip: !existsSync(EXPORT_SCRIPT) }, () => {
    const PAGES = [
      "ARCHITECTURE.md", "CLI-DESIGN.md", "CONVENTIONS.md", "INTEGRATIONS.md",
      "STACK.md", "STRUCTURE.md", "TESTING.md",
    ];
    const git = (cwd: string, ...args: string[]) =>
      execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@test.local", ...args], {
        cwd, encoding: "utf8",
      }).trim();
    const installMirrorIdentityGuard = (mirrorPath: string) =>
      execFileSync("bash", [MIRROR_HOOK_INSTALLER, mirrorPath], {
        cwd: ROOT, encoding: "utf8",
      });
    // v2.8.2 T6 (ANL-022 §7.5): --onto publishes only behind the export proof verify-export.sh writes. These
    // fixtures exercise the mirror guards, so each source checkout carries the proof of its HEAD over the tree the
    // bare exporter builds from it; the proof's own write and every refusal for a missing or stale one run through
    // the production entries in tests/repo/release-chain.test.ts.
    const proveExport = (repo: string) => {
      const exported = /^export path: (.+)$/m.exec(execFileSync("bash", [EXPORT_SCRIPT], { cwd: repo, encoding: "utf8" }))![1]!;
      try {
        const proof = git(repo, "rev-parse", "--path-format=absolute", "--git-path", "tickmarkr-release/export-proof.json");
        mkdirSync(dirname(proof), { recursive: true });
        writeFileSync(proof, `${JSON.stringify({
          schema: "tickmarkr-export-proof/1", source_head: git(repo, "rev-parse", "HEAD"), export_tree: git(exported, "rev-parse", "HEAD^{tree}"),
          version: "9.9.9", record_verdict: "RECORD_VERDICT verdict=CLEAN files=1 tests=1 failed=0 unfinished=0 unhandled=0 rpc=0 reason=passed",
          set_oracle: "SET_ORACLE verdict=GREEN expected=1 actual=1 defects=0",
        }, null, 2)}\n`);
      } finally {
        rmSync(exported, { recursive: true, force: true });
      }
    };

    let originDir: string;
    let mirror: string;
    let originMain: string;
    let divergentSha: string;
    let publishOutput: string;
    const cleanup: string[] = [];

    beforeAll(() => {
      // synthetic private repo satisfying everything the export reads (version + docs allowlist)
      const privRepo = makeRepo({
        "package.json": JSON.stringify({ name: "fixture", version: "9.9.9" }, null, 2) + "\n",
        "src.txt": "fixture source\n",
        ...Object.fromEntries(PAGES.map((p) => [`docs/codebase/${p}`, `# ${p}\n`])),
      });
      proveExport(privRepo);
      // "public repo" remote with one prior release commit, and its persistent mirror clone
      originDir = makeRepo({ "previous-release.txt": "previous public release\n" });
      originMain = git(originDir, "rev-parse", "HEAD");
      const base = mkdtempSync(join(tmpdir(), "tickmarkr-mirror-"));
      cleanup.push(privRepo, originDir, base);
      mirror = join(base, "mirror");
      git(base, "clone", "-q", originDir, mirror);
      // Production pins the public GitHub identity. Keep this fixture offline by storing that raw
      // origin while git's standard insteadOf rewrite sends fetches to the synthetic local remote.
      git(mirror, "remote", "set-url", "origin", PUBLIC_HTTPS);
      git(mirror, "config", `url.${originDir}.insteadOf`, PUBLIC_HTTPS);
      installMirrorIdentityGuard(mirror);
      // diverge the mirror locally — the script must discard this via reset to origin/main
      writeFileSync(join(mirror, "divergent.txt"), "local-only divergence\n");
      git(mirror, "add", "-A");
      git(mirror, "commit", "-q", "--no-gpg-sign", "-m", "local divergence");
      divergentSha = git(mirror, "rev-parse", "HEAD");

      publishOutput = execFileSync("bash", [EXPORT_SCRIPT, "--onto", mirror], {
        cwd: privRepo,
        encoding: "utf8",
        env: { ...process.env, TMPDIR: base },
      });
    }, 60_000);

    afterAll(() => {
      for (const dir of cleanup) rmSync(dir, { recursive: true, force: true });
    });

    test("the scripted mirror publish mode resets the mirror clone to its own remote main before applying the export", () => {
      // the export commit sits directly on origin/main — the divergent local commit was discarded
      expect(git(mirror, "rev-parse", "HEAD~1")).toBe(originMain);
      expect(git(mirror, "log", "--format=%H")).not.toContain(divergentSha);
      expect(existsSync(join(mirror, "divergent.txt"))).toBe(false);
      // and nothing was pushed: the remote's main is untouched
      expect(git(originDir, "rev-parse", "main")).toBe(originMain);
    });

    test("the scripted mirror publish mode never deletes the mirror clone's own git metadata directory", () => {
      expect(existsSync(join(mirror, ".git"))).toBe(true);
      // metadata is intact and functional: the clone still knows its remote and passes fsck
      expect(git(mirror, "config", "--get", "remote.origin.url")).toBe(PUBLIC_HTTPS);
      git(mirror, "fsck", "--no-progress");
      // tracked files are replaced via git rm, never a filesystem glob that can match .git
      // (comments quote the retired glob as a warning, so only command lines are scanned)
      const script = readFile(EXPORT_SCRIPT);
      expect(script).toContain('git -C "$MIRROR" rm -rq -- .');
      const commandLines = script.split("\n").filter((l) => !l.trimStart().startsWith("#"));
      expect(commandLines.join("\n")).not.toMatch(/rm -rf -- \*/);
    });

    test("the scripted mirror publish mode's commit message contains the version read from the export's own package manifest", () => {
      const exportedPkg = JSON.parse(git(mirror, "show", "HEAD:package.json")) as { version: string };
      expect(exportedPkg.version).toBe("9.9.9");
      expect(git(mirror, "log", "-1", "--format=%s")).toBe(
        `tickmarkr ${exportedPkg.version} — public export`
      );
      // the version is read from the export tree's manifest, not the private checkout's
      expect(readFile(EXPORT_SCRIPT)).toContain('"$EXPORT_DIR/package.json"');
    });

    test("test: a mirror carrying the installed guard is written and handed over for push, so a check refusing every mirror halts working machinery and fails", () => {
      expect(existsSync(join(mirror, ".git", "hooks", "pre-push"))).toBe(true);
      expect(git(mirror, "rev-parse", "HEAD~1")).toBe(originMain);
      expect(publishOutput).toMatch(new RegExp(`^MIRROR_COMMIT=${git(mirror, "rev-parse", "HEAD")}$`, "m"));
      expect(publishOutput).toContain("review the mirror diff, then push manually");
    });

    describe("--onto target guard", () => {
      const cleanup2: string[] = [];
      afterAll(() => {
        for (const dir of cleanup2) rmSync(dir, { recursive: true, force: true });
      });

      function runOnto(cwd: string, mirrorPath: string): { status: number; stdout: string; stderr: string } {
        const result = spawnSync("bash", [EXPORT_SCRIPT, "--onto", mirrorPath], {
          cwd,
          encoding: "utf8",
          stdio: ["pipe", "pipe", "pipe"],
        });
        return { status: result.status ?? 1, stdout: result.stdout ?? "", stderr: result.stderr ?? "" };
      }

      // source checkout satisfying every file the export reads (version + docs allowlist)
      function makeSourceRepo(): string {
        const repo = makeRepo({
          "package.json": JSON.stringify({ name: "fixture", version: "9.9.9" }, null, 2) + "\n",
          "src.txt": "fixture source\n",
          ...Object.fromEntries(PAGES.map((p) => [`docs/codebase/${p}`, `# ${p}\n`])),
        });
        cleanup2.push(repo);
        proveExport(repo);
        return repo;
      }

      test("refuses a target inside the source checkout itself", () => {
        const src = makeSourceRepo();
        const result = runOnto(src, ".");
        expect(result.status).not.toBe(0);
        expect(result.stderr).toMatch(/inside the source checkout/);
        // and nothing was touched: the checkout still has its own history intact
        expect(existsSync(join(src, "src.txt"))).toBe(true);
      });

      test("refuses a target whose origin remote matches the source checkout's own origin", () => {
        // a "public" remote, one clone playing the source checkout, another playing the (wrong) mirror
        const sharedRemote = makeRepo({ "seed.txt": "seed\n" });
        const base = mkdtempSync(join(tmpdir(), "tickmarkr-shared-origin-"));
        cleanup2.push(sharedRemote, base);

        const src = join(base, "src");
        git(base, "clone", "-q", sharedRemote, src);
        for (const [rel, content] of [
          ["package.json", JSON.stringify({ name: "fixture", version: "9.9.9" }, null, 2) + "\n"],
          ...PAGES.map((p): [string, string] => [`docs/codebase/${p}`, `# ${p}\n`]),
        ] as Array<[string, string]>) {
          const full = join(src, rel);
          mkdirSync(dirname(full), { recursive: true });
          writeFileSync(full, content);
        }
        git(src, "add", "-A");
        git(src, "commit", "-q", "--no-gpg-sign", "-m", "fixture content");

        const wrongMirror = join(base, "wrong-mirror");
        git(base, "clone", "-q", sharedRemote, wrongMirror);

        const result = runOnto(src, wrongMirror);
        expect(result.status).not.toBe(0);
        expect(result.stderr).toMatch(/matches the source checkout's own origin/);
      });

      test("refuses a clean mirror whose origin is not the expected public repository", () => {
        const src = makeSourceRepo();
        const wrongOrigin = makeRepo({ "wrong-repo.txt": "must survive\n" });
        const base = mkdtempSync(join(tmpdir(), "tickmarkr-wrong-public-origin-"));
        cleanup2.push(wrongOrigin, base);
        const wrongMirror = join(base, "mirror");
        git(base, "clone", "-q", wrongOrigin, wrongMirror);
        const before = git(wrongMirror, "rev-parse", "HEAD");

        const result = runOnto(src, wrongMirror);
        expect(result.status).not.toBe(0);
        expect(result.stderr).toMatch(/expected public repository.*alzahrani-khalid\/tickmarkr/i);
        expect(git(wrongMirror, "rev-parse", "HEAD")).toBe(before);
        expect(existsSync(join(wrongMirror, "wrong-repo.txt"))).toBe(true);
      });

      test("accepts the expected public repository in SSH remote form", () => {
        const src = makeSourceRepo();
        const publicOrigin = makeRepo({ "previous-release.txt": "previous public release\n" });
        const base = mkdtempSync(join(tmpdir(), "tickmarkr-public-ssh-origin-"));
        cleanup2.push(publicOrigin, base);
        const publicMirror = join(base, "mirror");
        git(base, "clone", "-q", publicOrigin, publicMirror);
        git(publicMirror, "remote", "set-url", "origin", PUBLIC_SSH);
        git(publicMirror, "config", `url.${publicOrigin}.insteadOf`, PUBLIC_SSH);
        installMirrorIdentityGuard(publicMirror);

        const result = runOnto(src, publicMirror);
        expect(result.status).toBe(0);
        // the test configures an insteadOf rewrite; it should surface the divergence note
        expect(result.stderr).toMatch(/insteadOf rewrites the mirror origin/);
        expect(result.stderr).toContain("configured: " + PUBLIC_SSH);
        expect(git(publicMirror, "log", "-1", "--format=%s")).toBe("tickmarkr 9.9.9 — public export");
      });

      test("test: the export script refuses to write a mirror whose identity guard is absent and names the installer that repairs it, so writing a fresh clone that carries no hook and handing it over for push fails", () => {
        const src = makeSourceRepo();
        const publicOrigin = makeRepo({ "previous-release.txt": "must survive\n" });
        const base = mkdtempSync(join(tmpdir(), "tickmarkr-unguarded-mirror-"));
        cleanup2.push(publicOrigin, base);
        const freshMirror = join(base, "mirror");
        git(base, "clone", "-q", publicOrigin, freshMirror);
        git(freshMirror, "remote", "set-url", "origin", PUBLIC_HTTPS);
        git(freshMirror, "config", `url.${publicOrigin}.insteadOf`, PUBLIC_HTTPS);
        const before = git(freshMirror, "rev-parse", "HEAD");
        expect(existsSync(join(freshMirror, ".git", "hooks", "pre-push"))).toBe(false);

        const result = runOnto(src, freshMirror);
        expect(result.status).not.toBe(0);
        expect(result.stderr).toMatch(/identity guard is absent/i);
        expect(result.stderr).toContain(".planning/install-mirror-hooks.sh");
        expect(git(freshMirror, "rev-parse", "HEAD")).toBe(before);
        expect(existsSync(join(freshMirror, "previous-release.txt"))).toBe(true);
      });

      test("test: the refusal reports the guard's absence and never compares an address itself, so an export script re-implementing the identity comparison keeps a second copy of a rule the hook already owns and fails", () => {
        const script = readFile(EXPORT_SCRIPT);
        const guard = script.match(
          /mirror_identity_guard_installed\(\) \{[\s\S]*?\n\}[\s\S]*?if ! mirror_identity_guard_installed; then[\s\S]*?\n  fi/
        );
        expect(guard, "mirror identity guard presence check not found").toBeTruthy();
        expect(guard![0]).toMatch(/identity guard is absent/i);
        expect(guard![0]).toContain(".planning/install-mirror-hooks.sh");
        expect(guard![0]).not.toMatch(
          /@|user\.email|%(?:ae|ce)|\bauthor\b|\bcommitter\b|\bDENY\b|\bGLOBAL_ID\b|git (?:log|show|rev-list)/i
        );
      });

      test("refuses a mirror subdirectory instead of partially replacing that repository", () => {
        const src = makeSourceRepo();
        const publicOrigin = makeRepo({ "nested/keep.txt": "must survive\n" });
        const base = mkdtempSync(join(tmpdir(), "tickmarkr-mirror-subdir-"));
        cleanup2.push(publicOrigin, base);
        const publicMirror = join(base, "mirror");
        git(base, "clone", "-q", publicOrigin, publicMirror);
        const before = git(publicMirror, "rev-parse", "HEAD");

        const result = runOnto(src, join(publicMirror, "nested"));
        expect(result.status).not.toBe(0);
        expect(result.stderr).toMatch(/repository toplevel/i);
        expect(git(publicMirror, "rev-parse", "HEAD")).toBe(before);
        expect(existsSync(join(publicMirror, "nested", "keep.txt"))).toBe(true);
      });

      test("refuses a target with an uncommitted or untracked local change", () => {
        const src = makeSourceRepo();
        const base = mkdtempSync(join(tmpdir(), "tickmarkr-dirty-mirror-"));
        cleanup2.push(base);
        const dirtyMirror = join(base, "mirror");
        git(base, "clone", "-q", originDir, dirtyMirror);
        writeFileSync(join(dirtyMirror, "stray-untracked.txt"), "should block the run\n");

        const result = runOnto(src, dirtyMirror);
        expect(result.status).not.toBe(0);
        expect(result.stderr).toMatch(/local or untracked changes/);
        // and it was never reset — the stray file is still there, untouched
        expect(existsSync(join(dirtyMirror, "stray-untracked.txt"))).toBe(true);
      });

      test("refuses a mirror with a non-main branch checked out", () => {
        // reset --hard origin/main moves the CURRENT branch; off main, the export commit would
        // land on the wrong branch while `git push origin main` pushes nothing new
        const src = makeSourceRepo();
        const base = mkdtempSync(join(tmpdir(), "tickmarkr-branch-mirror-"));
        cleanup2.push(base);
        const branchedMirror = join(base, "mirror");
        git(base, "clone", "-q", originDir, branchedMirror);
        git(branchedMirror, "checkout", "-q", "-b", "release-work");
        const before = git(branchedMirror, "rev-parse", "HEAD");

        const result = runOnto(src, branchedMirror);
        expect(result.status).not.toBe(0);
        expect(result.stderr).toMatch(/checked out, not main/);
        expect(git(branchedMirror, "rev-parse", "HEAD")).toBe(before);
      });

      test("refuses a mirror holding a gitignored leftover file invisible to plain status", () => {
        // ignored files survive reset + git rm; if the export's replacement .gitignore stops
        // covering one, git add -A would publish it past the export-dir secret scan
        const src = makeSourceRepo();
        const ignoringOrigin = makeRepo({ ".gitignore": "secret.log\n", "tracked.txt": "x\n" });
        const base = mkdtempSync(join(tmpdir(), "tickmarkr-ignored-mirror-"));
        cleanup2.push(ignoringOrigin, base);
        const ignoredMirror = join(base, "mirror");
        git(base, "clone", "-q", ignoringOrigin, ignoredMirror);
        writeFileSync(join(ignoredMirror, "secret.log"), "would bypass the export-dir scan\n");
        // precondition: plain porcelain is blind to it — exactly the bypass being closed
        expect(git(ignoredMirror, "status", "--porcelain")).toBe("");

        const result = runOnto(src, ignoredMirror);
        expect(result.status).not.toBe(0);
        expect(result.stderr).toMatch(/including ignored files/);
        expect(existsSync(join(ignoredMirror, "secret.log"))).toBe(true);
      });

      test("a mirror publish that fails after replacement begins restores the mirror to its pristine remote main", () => {
        // Plant a failing pre-commit hook (invisible to the cleanliness guard) to trigger mid-replacement
        // failure. The trap should restore the mirror completely — both staged changes and untracked debris.
        const src = makeSourceRepo();
        const failOrigin = makeRepo({ "baseline.txt": "baseline public\n" });
        const base = mkdtempSync(join(tmpdir(), "tickmarkr-trap-restore-"));
        cleanup2.push(failOrigin, base);

        const failMirror = join(base, "mirror");
        git(base, "clone", "-q", failOrigin, failMirror);
        git(failMirror, "remote", "set-url", "origin", PUBLIC_HTTPS);
        git(failMirror, "config", `url.${failOrigin}.insteadOf`, PUBLIC_HTTPS);
        installMirrorIdentityGuard(failMirror);

        // Snapshot the clean state before planting the hook
        const beforeSha = git(failMirror, "rev-parse", "HEAD");
        const beforeBranch = git(failMirror, "symbolic-ref", "--short", "HEAD");
        const beforeFiles = new Set(readdirSync(failMirror).filter((f) => f !== ".git"));

        // Plant a failing pre-commit hook in .git/hooks — invisible to status --porcelain --ignored
        mkdirSync(join(failMirror, ".git", "hooks"), { recursive: true });
        writeFileSync(
          join(failMirror, ".git", "hooks", "pre-commit"),
          "#!/bin/bash\nexit 1\n",
          { mode: 0o755 }
        );

        // Verify: the cleanliness guard (status --porcelain --ignored) sees nothing
        expect(git(failMirror, "status", "--porcelain")).toBe("");
        expect(git(failMirror, "status", "--porcelain", "--ignored")).toBe("");

        // Run export-public.sh --onto; the commit will fail at pre-commit hook, trap fires
        const result = runOnto(src, failMirror);
        expect(result.status).not.toBe(0);
        expect(result.stderr).toContain("failed — restoring");

        // Verify the mirror was restored: same commit, no divergence
        expect(git(failMirror, "rev-parse", "HEAD")).toBe(beforeSha);
        expect(git(failMirror, "symbolic-ref", "--short", "HEAD")).toBe(beforeBranch);

        // Verify all tracked and untracked content is gone (trap did reset --hard + clean -qfdx)
        // Files should match the baseline (minus .git which we exclude from comparison)
        const afterFiles = new Set(readdirSync(failMirror).filter((f) => f !== ".git"));
        expect(afterFiles).toEqual(beforeFiles);

        // Verify the index is clean (no staged changes left from the failed replacement)
        expect(git(failMirror, "status", "--porcelain")).toBe("");
        // Verify untracked debris is gone (trap ran clean -qfdx on extraction leftovers)
        expect(git(failMirror, "status", "--porcelain", "--ignored")).toBe("");

        // Verify git metadata survived intact (not clobbered by filesystem ops)
        git(failMirror, "fsck", "--no-progress");
      });

      test("the restore path is forced through a planted hook failure the cleanliness guard cannot see", () => {
        // Focused test: verify that hook failures bypass the pre-run cleanliness guard and still
        // get caught and restored. This proves the guard's status --porcelain --ignored is blind
        // to .git/hooks, and the trap path handles recovery.
        const src = makeSourceRepo();
        const guardOrigin = makeRepo({ "public.txt": "public\n" });
        const base = mkdtempSync(join(tmpdir(), "tickmarkr-hook-guard-check-"));
        cleanup2.push(guardOrigin, base);

        const guardMirror = join(base, "mirror");
        git(base, "clone", "-q", guardOrigin, guardMirror);
        git(guardMirror, "remote", "set-url", "origin", PUBLIC_HTTPS);
        git(guardMirror, "config", `url.${guardOrigin}.insteadOf`, PUBLIC_HTTPS);
        installMirrorIdentityGuard(guardMirror);

        const beforeSha = git(guardMirror, "rev-parse", "HEAD");

        // Plant hook after clone — so it's definitely not visible to any pre-run checks
        mkdirSync(join(guardMirror, ".git", "hooks"), { recursive: true });
        writeFileSync(
          join(guardMirror, ".git", "hooks", "pre-commit"),
          "#!/bin/bash\nexit 1\n",
          { mode: 0o755 }
        );

        // Precondition: verify the guard (invoked by export-public before any mutation) is blind to it
        const guardResult = git(guardMirror, "status", "--porcelain", "--ignored");
        expect(guardResult).toBe("");

        // But the export-public command should still fail when git commit tries to run
        const result = runOnto(src, guardMirror);
        expect(result.status).not.toBe(0);

        // Verify the trap was invoked by checking for the restore message
        expect(result.stderr).toMatch(/failed — restoring.*origin\/main/);

        // Verify mirror was restored to exactly its prior state
        expect(git(guardMirror, "rev-parse", "HEAD")).toBe(beforeSha);
      });

      test("the mirror publish success path surfaces the origin-rewrite divergence note in its captured diagnostic output", () => {
        // When the mirror has an insteadOf rewrite configured, the script observes the divergence
        // between the configured URL and the effective URL, and emits a warning to stderr.
        // This test verifies the diagnostic is actually captured and observable.
        const src = makeSourceRepo();
        const publicOrigin = makeRepo({ "baseline.txt": "baseline\n" });
        const base = mkdtempSync(join(tmpdir(), "tickmarkr-divergence-note-"));
        cleanup2.push(publicOrigin, base);

        const publicMirror = join(base, "mirror");
        git(base, "clone", "-q", publicOrigin, publicMirror);
        git(publicMirror, "remote", "set-url", "origin", PUBLIC_HTTPS);
        // Configure an insteadOf rewrite so EFFECTIVE_ORIGIN differs from MIRROR_ORIGIN
        git(publicMirror, "config", `url.${publicOrigin}.insteadOf`, PUBLIC_HTTPS);
        installMirrorIdentityGuard(publicMirror);

        const result = runOnto(src, publicMirror);
        expect(result.status).toBe(0);
        // The divergence note should be observable in stderr, not a hardcoded empty literal
        expect(result.stderr).toContain("insteadOf rewrites the mirror origin");
        expect(result.stderr).toContain(publicOrigin);
        expect(result.stderr).toContain("configured: " + PUBLIC_HTTPS);
      });

      describe("nothing-to-publish re-export", () => {
        // First publish + manual push (the operator's documented step), then re-run --onto with
        // an unchanged source: nothing stages, and the script must say so instead of letting an
        // empty commit exit 1 and misfire the failure-restore trap.
        let bareOrigin: string;
        let reMirror: string;
        let publishedSha: string;
        let rerun: { status: number; stdout: string; stderr: string };

        beforeAll(() => {
          const src = makeSourceRepo();
          const seedRepo = makeRepo({ "previous-release.txt": "previous public release\n" });
          const base = mkdtempSync(join(tmpdir(), "tickmarkr-reexport-"));
          cleanup2.push(seedRepo, base);
          // bare origin so the mirror's push lands like it would on GitHub
          bareOrigin = join(base, "origin.git");
          git(base, "clone", "-q", "--bare", seedRepo, bareOrigin);
          reMirror = join(base, "mirror");
          git(base, "clone", "-q", bareOrigin, reMirror);
          git(reMirror, "remote", "set-url", "origin", PUBLIC_HTTPS);
          git(reMirror, "config", `url.${bareOrigin}.insteadOf`, PUBLIC_HTTPS);
          installMirrorIdentityGuard(reMirror);

          const first = runOnto(src, reMirror);
          expect(first.status).toBe(0);
          git(reMirror, "push", "-q", "origin", "main");
          publishedSha = git(reMirror, "rev-parse", "HEAD");

          rerun = runOnto(src, reMirror);
        }, 60_000);

        test("re-running the mirror publish for an already-published unchanged export reports nothing to publish and exits successfully", () => {
          expect(rerun.status).toBe(0);
          expect(rerun.stdout).toContain("nothing to publish");
          // the failure-restore message can no longer appear on a run where nothing actually failed
          expect(rerun.stderr).not.toContain("failed — restoring");
          expect(rerun.stdout + rerun.stderr).not.toContain("failed — restoring");
        });

        test("a nothing-to-publish re-export leaves the mirror at its remote main with no new commit", () => {
          const remoteMain = git(bareOrigin, "rev-parse", "main");
          expect(remoteMain).toBe(publishedSha);
          expect(git(reMirror, "rev-parse", "HEAD")).toBe(remoteMain);
          expect(git(reMirror, "rev-parse", "origin/main")).toBe(remoteMain);
          // and it left no debris behind — tree and index clean, metadata intact
          expect(git(reMirror, "status", "--porcelain", "--ignored")).toBe("");
          git(reMirror, "fsck", "--no-progress");
        });
      });

      // No offline test covers the note's ABSENCE without a rewrite: the identity guard requires
      // the configured origin to be the real GitHub URL, so a rewrite-free success path would
      // `git fetch` the live repository — a network dependency the suite must not carry. Absence
      // follows by construction from the guard's strict-inequality condition, pinned below.

      // The effective-origin divergence guard: its leading comment block and its code.
      function divergenceGuard(): { comment: string; body: string } {
        const match = readFile(EXPORT_SCRIPT).match(
          /((?:[ \t]*#[^\n]*\n)+)([ \t]*EFFECTIVE_ORIGIN=[^\n]*\n[ \t]*if \[\[ -n "\$EFFECTIVE_ORIGIN"[^\n]*\n[\s\S]*?\n[ \t]*fi)/
        );
        expect(match, "effective-origin divergence guard not found in export-public.sh").toBeTruthy();
        return { comment: match![1], body: match![2] };
      }

      test("a rewritten mirror origin is detected and handled by the shipped divergence policy in a fixture that runs without network access", () => {
        // The configured origin is the real GitHub URL, but git's insteadOf rewrite sends every
        // network operation (the script's own `git fetch origin` included) to a local stand-in —
        // the entire run needs no network access.
        const src = makeSourceRepo();
        const localOrigin = makeRepo({ "previous-release.txt": "previous public release\n" });
        const base = mkdtempSync(join(tmpdir(), "tickmarkr-divergence-policy-"));
        cleanup2.push(localOrigin, base);
        const rewrittenMirror = join(base, "mirror");
        git(base, "clone", "-q", localOrigin, rewrittenMirror);
        git(rewrittenMirror, "remote", "set-url", "origin", PUBLIC_HTTPS);
        git(rewrittenMirror, "config", `url.${localOrigin}.insteadOf`, PUBLIC_HTTPS);
        installMirrorIdentityGuard(rewrittenMirror);

        const result = runOnto(src, rewrittenMirror);
        // Shipped policy is the retained warning: the rewrite is detected (the note names the
        // real rewritten target) and handled by completing the publish rather than refusing.
        expect(result.status).toBe(0);
        expect(result.stderr).toContain("insteadOf rewrites the mirror origin");
        expect(result.stderr).toContain(localOrigin);
        expect(result.stderr).toContain("configured: " + PUBLIC_HTTPS);
        expect(git(rewrittenMirror, "log", "-1", "--format=%s")).toBe("tickmarkr 9.9.9 — public export");
      });

      test("the shipped policy is either a hard refusal on effective-origin divergence with every fixture passing offline, or the retained warning with the retention reason recorded in the guard's own comment", () => {
        const { comment, body } = divergenceGuard();
        if (/\bexit 1\b/.test(body)) {
          // Hard-refusal arm: the offline insteadOf fixtures throughout this suite are the
          // "every fixture passing offline" proof; the refusal must say what it refuses.
          expect(body).toMatch(/refus/i);
        } else {
          // Retained-warning arm: the decision and its rationale live in the guard's own comment.
          expect(comment).toMatch(/warning retained/i);
          expect(comment).toMatch(/never pushes/);
          expect(comment).toMatch(/insteadOf/);
          expect(body).toContain(">&2");
        }
      });

      test("the decision recorded in the guard comment matches what the code actually does", () => {
        const { comment, body } = divergenceGuard();
        // The comment records a retained warning, so the code must warn — and must not refuse.
        // Flipping either side alone (code to hard-fail, or comment to claim refusal) fails here.
        expect(comment).toMatch(/warning retained/i);
        expect(comment).toMatch(/NOT a hard refusal/i);
        expect(body).toContain('echo "export-public: note');
        expect(body).toContain(">&2");
        expect(body).not.toMatch(/\bexit\b/);
      });
    });
  });

});

test("RELEASING.md's per-release steps gain one appended numbered step, after step 5, that names the `TICKMARKR_TEST_FORCE_STALL=1` single-file command and the manifest-to-retry receipt proof it must produce before a release is complete.", () => {
  const steps = perReleaseSteps();
  expect([...steps.matchAll(/^([0-9]+)\. /gm)].map(match => Number(match[1]))).toEqual([1, 2, 3, 4, 5, 6]);
  const appended = steps.slice(steps.indexOf("\n6. "));
  expect(appended).toContain("Before a release is complete");
  expect(appended).toContain("TICKMARKR_TEST_FORCE_STALL=1 npx --no-install vitest run tests/e2e/forced-stall.e2e.test.ts -t 'the enabled forced-stall release proof makes the integration tip verifier recover a real RPC-stranded serial file as parallel exit1 then serial-only exit0 under distinct nonces, so a helper-only green or a full-suite retry fails'");
  for (const evidence of ["verifyIntegrationTip", "two-file manifest", "parallel exit1", "serial-only retry exit0", "distinct nonces", "both expected manifests", "original reporter certificates", "hashed receipts", "manifest-to-retry", "skipped expensive leaf is not release proof"]) {
    expect(appended).toContain(evidence);
  }
  expect(steps).toContain("the single-fork projects `ci.public.yml` runs by name");
  expect(steps).toContain("multi-project, tree-count-asserted full-suite proof");
  expect(steps).not.toContain("the three single-fork projects");
  expect(steps).not.toContain("four-project");
});

// v2.8.2 T6 (ANL-022 §7.5 Named leaves; N7, V02): a release proof whose named leaf skipped exits 0 under Vitest, so
// the forced-stall and Orca-smoke proofs pass only through the verdict command RELEASING.md step 6 and the overseer
// law print, over the record their Vitest run writes. The leaves' titles are read from the e2e sources, as
// tests/scripts/ci-verdict.test.ts reads them; each record carries the named leaf beside an always-run sibling.
test("test: the verdict command the release runbook and the overseer law print for the forced-stall and Orca smoke proofs, run over a record whose named leaf passed, exits zero, and over a record whose stall leaf or live leg was recorded skipped, a drifted -t filter included, exits one (C-P3 C-F9)", { timeout: 300_000 }, async () => {
  const titleIn = (file: string, pattern: RegExp): string => {
    const match = pattern.exec(readFile(join(ROOT, file)));
    expect(match, `${file}: ${pattern}`).toBeTruthy();
    return JSON.parse(match![1]!) as string;
  };
  const STALL = "tests/e2e/forced-stall.e2e.test.ts";
  const SMOKE = "tests/e2e/orca-smoke.e2e.test.ts";
  const leaf: Record<string, string> = {
    [STALL]: titleIn(STALL, /test\.skipIf\(process\.env\.TICKMARKR_TEST_FORCE_STALL !== "1"\)\(("[^"]+")/),
    [SMOKE]: `${titleIn(SMOKE, /\ndescribe\(("e2e: orca driver smoke")/)} > ${titleIn(SMOKE, /const LIVE_TITLE = ("[^"]+")/)}`,
  };

  // what each document prints: per proof, one Vitest run writing a record and one verdict over that record
  const steps = perReleaseSteps();
  const runbook = steps.slice(steps.indexOf("\n6. ")).split("\n").map((line) => line.trim())
    .filter((line) => /^TICKMARKR_CI_RECORD=|cli\.ts verdict /.test(line));
  const law = [...skillCorpus(join(ROOT, "skills/tickmarkr-overseer")).matchAll(/`((?:TICKMARKR_CI_RECORD=|npx --no-install tsx scripts\/ci\/cli\.ts verdict )[^`\n]*)`/g)].map((match) => match[1]!);
  expect([...law].sort()).toEqual([...runbook].sort());
  const commands = Object.entries(leaf).map(([file, name]) => {
    const run = runbook.filter((line) => line.includes(` vitest run ${file}`));
    const verdict = runbook.filter((line) => line.includes(`--require-test '${file}::`));
    expect([run.length, verdict.length], file).toEqual([1, 1]);
    const record = /^TICKMARKR_CI_RECORD=(\S+) /.exec(run[0]!)?.[1];
    const required = /^npx --no-install tsx scripts\/ci\/cli\.ts verdict --require-test '([^']+)::([^']+)' (\S+)$/.exec(verdict[0]!);
    // the verdict reads the record that run writes and requires the leaf the source names; a -t filter names it too
    expect([required?.[1], required?.[2], required?.[3]], file).toEqual([file, name, record]);
    const filter = / -t '([^']+)'$/.exec(run[0]!)?.[1];
    if (filter !== undefined) expect(name.endsWith(filter), `${file}: -t '${filter}'`).toBe(true);
    return { file, name, command: verdict[0]!, record: record! };
  });
  expect(runbook[0]).toMatch(/ TICKMARKR_TEST_FORCE_STALL=1 npx --no-install vitest run tests\/e2e\/forced-stall\.e2e\.test\.ts -t '/);
  expect(runbook).toContain(`TICKMARKR_CI_RECORD=${commands[1]!.record} TICKMARKR_E2E=1 npx --no-install vitest run ${SMOKE}`);

  const dir = mkdtempSync(join(tmpdir(), "tickmarkr-named-leaf-"));
  try {
    for (const { file, name, command, record } of commands) {
      const recorded = (tests: Array<[string, string]>) => `${JSON.stringify({
        schema: "tickmarkr-ci-record/2", head: "a".repeat(40), shard: null,
        files: [{ file, project: "e2e", state: tests.some(([, state]) => state === "passed") ? "passed" : "skipped", durationMs: 1 }],
        reason: "passed", unhandled: [],
        tests: tests.map(([test, state]) => ({ file, project: "e2e", name: test, state })),
      })}\n`;
      const sibling = `${file} control leaf`;
      const cases: Array<[label: string, text: string, exit: number, defect: string | null]> = [
        ["passed", recorded([[name, "passed"], [sibling, "passed"]]), 0, null],
        ["the named leaf skipped", recorded([[name, "skipped"], [sibling, "passed"]]), 1, "required-not-passed"],
        ["a drifted -t filter: every leaf skipped", recorded([[name, "skipped"], [sibling, "skipped"]]), 1, "required-not-passed"],
        ["a drifted title: the named leaf absent", recorded([[`${name} (renamed)`, "passed"], [sibling, "passed"]]), 1, "required-absent"],
      ];
      for (const [label, text, exit, defect] of cases) {
        const path = join(dir, `${cases.findIndex(([l]) => l === label)}-${file.split("/").at(-1)}.record.json`);
        writeFileSync(path, text);
        const ran = await runOwned("bash", ["-c", command.replace(record, path)], { cwd: ROOT, env: childEnv(), ms: 120_000 });
        expect(ownedFailures(ran, label)).toEqual([]);
        expect(ran.exitCode, `${file}: ${label}\n${ran.out}${ran.err}`).toBe(exit);
        expect(ran.out, `${file}: ${label}`).toMatch(new RegExp(`^RECORD_VERDICT verdict=${exit === 0 ? "CLEAN" : "RED"} `, "m"));
        if (defect !== null) expect(ran.out, `${file}: ${label}`).toContain(`"kind":"${defect}"`);
      }
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});


test("the release guide keeps the check before the export apart from the public run after it and recommends no container", () => {
  const guide = readFileSync(RELEASING_MD, "utf8");
  const preflight = guide.indexOf("Before the release cut, require a green Linux export check for the exact private candidate SHA");
  const publish = guide.indexOf("bash scripts/export-public.sh --onto", preflight);
  expect(preflight).toBeGreaterThan(0);
  expect(publish).toBeGreaterThan(preflight);
  const before = guide.slice(preflight, publish).replace(/\s+/g, " ");
  expect(before).toContain("private CI job");
  expect(before).toContain("Linux virtual machine where root owns process 1 and the caller is not root");
  expect(before).toContain("could not prove that the tests cannot signal process 1");
  expect(before).not.toMatch(/ubuntu:|docker run|use (?:a )?container/i);
  expect(guide.slice(publish)).toContain("After the push**, the exact mirror commit needs its own public CI proof");
});
