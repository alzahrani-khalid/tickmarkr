import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { pi, piCliproxyExtensionPath } from "../../src/adapters/pi.js";
import { allAdapters } from "../../src/adapters/registry.js";
import {
  resolveSeatPermission, seatPermissionLine, seatProbeRecord, seatRoles, withSeatPermission,
  type SeatLaunchMode, type SeatPermissionRequest,
} from "../../src/adapters/seat-permissions.js";

const adapters = allAdapters({ operatorPath: false });
const headlessArgs = {
  "cursor-agent": ["-p", "@PROMPT@", "--model", "probe-model", "--output-format", "text"],
  opencode: ["run", "-m", "probe-model", "@PROMPT@"],
  pi: ["-p", "--model", "probe-model", "@PROMPT@"],
  grok: ["-p", "@PROMPT@", "--model", "probe-model", "--output-format", "plain"],
  kimi: ["-p", "@PROMPT@", "--model", "probe-model", "--output-format", "text"],
  qwen: ["--safe-mode", "-m", "probe-model", "-o", "json", "-p", ""],
  omp: ["-p", "--model", "probe-model", "@@PROMPT_FILE@"],
  "prime-agent": ["-p", "--model", "probe-model", "@PROMPT@"],
};
const paneArgs = {
  "cursor-agent": ["--model", "probe-model", "@PROMPT@"],
  opencode: ["-m", "probe-model", "--prompt", "@PROMPT@"],
  pi: ["--model", "probe-model", "@PROMPT@"],
  grok: ["--model", "probe-model", "@PROMPT@"],
  omp: ["--model", "probe-model", "@@PROMPT_FILE@"],
};

const probeRelease = "fake-cli 1.0";
const model = "test/provider-model";
const sessionId = "session 'one'";
const prompt = "literal 'brief' with $(shell syntax)";
const unattendedObservations = { allowedReadUnprompted: true, writeRefusedNotPrompted: true, promptSeen: false };

function fakeRow(adapter: string, role: SeatPermissionRequest["role"], launchMode: SeatLaunchMode, args: string[]) {
  return {
    adapter, role, launchMode, cliRelease: probeRelease,
    argv: [adapter, ...args, "--fake-profile", role, launchMode, "@CWD@"],
    observations: unattendedObservations,
    generatingCommand: "fake launcher fixture",
  };
}

const rows = seatProbeRecord.parse({
  schemaVersion: 1,
  rows: [
    ...Object.entries(headlessArgs).flatMap(([adapter, args]) =>
      seatRoles.map((role) => fakeRow(adapter, role, "headless", args))),
    ...Object.entries(paneArgs).map(([adapter, args]) => fakeRow(adapter, "worker", "pane", args)),
    fakeRow("kimi", "worker", "interactive-seed", ["-m", "probe-model"]),
    fakeRow("kimi", "worker", "resume", ["-S", "@SESSION@", ...headlessArgs.kimi]),
  ],
}).rows;

test("every remaining adapter renders confined argv from its own recorded role and mode", () => {
  const cwd = mkdtempSync(join(tmpdir(), "tickmarkr-remaining-probe-"));
  try {
    const promptFile = join(cwd, "prompt 'one'.md");
    writeFileSync(promptFile, prompt);
    for (const row of rows) {
      const adapter = adapters.find(({ id }) => id === row.adapter)!;
      const request = { adapter: row.adapter, role: row.role, launchMode: row.launchMode, installedRelease: probeRelease };
      const profile = resolveSeatPermission(request, rows);
      expect(profile).toEqual({ state: "confined", requirement: row.role === "worker" ? "W" : "R", argv: row.argv });
      const command = withSeatPermission({ ...request, profile, invocation: { cwd, promptFile } }, () => {
        switch (row.launchMode) {
          case "headless": return adapter.headlessCommand(promptFile, model);
          case "pane": return adapter.interactiveCommand(promptFile, model);
          case "interactive-seed": return adapter.interactiveSeed!.launch(model);
          case "resume": return adapter.resumeCommand!(sessionId, promptFile, model);
        }
      });
      expect(command).toBeTruthy();
      const expected = row.argv.map((arg) => {
        if (arg === "probe-model") return model;
        if (arg === "@PROMPT@") return prompt;
        if (arg === "@CWD@") return cwd;
        if (arg === "@SESSION@") return sessionId;
        if (arg === "@@PROMPT_FILE@") return "@" + promptFile;
        return arg;
      });
      // A shell function records argv without looking up or executing the real CLI. qwen reads its
      // prompt on stdin: capture that stream in a file, since a host shell may add its own stderr lines
      // (a macOS runner printed Homebrew's missing-HOME error there, 2.34.0 public CI).
      const stdinCapture = join(cwd, "qwen.stdin");
      // A fixed relative name: the command runs in cwd, and no path text reaches the shell to expand.
      const stub = row.adapter === "qwen" ? 'cat > qwen.stdin' : ':';
      const capture = spawnSync("/bin/bash", ["-c",
        'cat() { /bin/cat "$@"; }\n' + row.adapter + '() { printf "%s\\0" "' + row.adapter + '" "$@"; ' + stub + '; }\n' + command],
        { cwd, encoding: "utf8", env: { PATH: "/nonexistent" } });
      expect(capture.status, command!).toBe(0);
      expect(capture.stdout.split("\0").slice(0, -1)).toEqual(expected);
      if (row.adapter === "qwen") expect(readFileSync(stdinCapture, "utf8")).toBe(prompt);
    }
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
});

test("confined pi launches retain cliproxy routing and their recorded arguments", () => {
  const cwd = mkdtempSync(join(tmpdir(), "tickmarkr-pi-probe-"));
  const baseUrl = "http://127.0.0.1:8317";
  const proxyModels = [{ id: "gpt-5", vendor: "openai" }, { id: "gemini-2.5-pro", vendor: "google" }];
  try {
    const promptFile = join(cwd, "brief.md");
    writeFileSync(promptFile, prompt);
    mkdirSync(join(cwd, ".tickmarkr"));
    writeFileSync(join(cwd, ".tickmarkr", "doctor.json"), JSON.stringify({
      gateway: { baseUrl, listing: { status: "succeeded" }, models: proxyModels },
    }));
    const seatRows = rows.filter((row) => row.adapter === "pi");
    for (const row of seatRows) {
      const request = { adapter: "pi", role: row.role, launchMode: row.launchMode, installedRelease: probeRelease };
      const profile = resolveSeatPermission(request, seatRows);
      for (const { id } of proxyModels) {
        const proxyModel = `cliproxy/${id}`;
        const build = () => row.launchMode === "pane"
          ? pi.interactiveCommand(promptFile, proxyModel, undefined, { cwd, branch: "worker", repoRoot: cwd })
          : pi.headlessCommand(promptFile, proxyModel);
        // Point the headless builder's gateway lookup at the scratch checkout.
        const processCwd = vi.spyOn(process, "cwd").mockReturnValue(cwd);
        let command;
        try {
          command = withSeatPermission({ ...request, profile, invocation: { cwd, promptFile } }, build);
        } finally {
          processCwd.mockRestore();
        }
        const capture = spawnSync("/bin/bash", ["-c",
          'pi() { printf "%s\\0" "${TICKMARKR_CLIPROXY_BASE_URL-absent}" "${TICKMARKR_CLIPROXY_MODEL-absent}" "$@"; }\n' + command],
          { cwd, encoding: "utf8", env: { PATH: "/usr/bin:/bin" } });
        expect(capture.status, capture.stderr).toBe(0);
        const recorded = row.argv.slice(1).map((arg) => {
          if (arg === "probe-model") return proxyModel;
          if (arg === "@PROMPT@") return prompt;
          if (arg === "@CWD@") return cwd;
          return arg;
        });
        expect(capture.stdout.split("\0").slice(0, -1)).toEqual([
          baseUrl, id, "-e", piCliproxyExtensionPath, ...recorded,
        ]);
      }
    }
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
});

test("an unprobed remaining adapter keeps its released argv and a prompting mode is unavailable", () => {
  const cwd = "/worktree";
  const promptFile = "/proof/brief.md";
  for (const adapter of adapters.filter(({ id }) => Object.hasOwn(headlessArgs, id))) {
    const request = { adapter: adapter.id, role: "worker", launchMode: "headless" } as const;
    const build = () => adapter.headlessCommand(promptFile, model);
    const profile = resolveSeatPermission(request, []);
    expect(profile).toEqual({ state: "legacy", requirement: "W", reason: "no probe for this launch mode" });
    expect(withSeatPermission({ ...request, profile, invocation: { cwd, promptFile } }, build)).toBe(build());
    expect(seatPermissionLine(request, [])).toContain("unconfined (no probe for this launch mode)");
  }

  const request = { adapter: "kimi", role: "worker", launchMode: "interactive-seed", installedRelease: "fake-cli 2.0" } as const;
  const seed = rows.find((row) => row.adapter === "kimi" && row.launchMode === "interactive-seed")!;
  for (const observations of [
    { ...seed.observations, promptSeen: true },
    { ...seed.observations, allowedReadUnprompted: null },
  ]) {
    const evidence = [...rows.filter((row) => row !== seed), { ...seed, observations }];
    const profile = resolveSeatPermission(request, evidence);
    expect(profile).toMatchObject({ state: "unavailable", drift: { probed: probeRelease, installed: "fake-cli 2.0" } });
    expect(() => withSeatPermission({ ...request, profile, invocation: { cwd, promptFile } }, () => {
      throw new Error("builder should be unreachable");
    })).toThrow(observations.promptSeen ? /probe prompted/ : /probe failed to start/);
    expect(resolveSeatPermission({ ...request, launchMode: "headless" }, evidence)).toMatchObject({
      state: "confined", drift: { probed: probeRelease, installed: "fake-cli 2.0" },
    });
    expect(seatPermissionLine(request, evidence)).toContain("CLI release drift");
  }
});

test("the auto and loop recipes describe confined and legacy role launches accurately", () => {
  for (const name of ["auto", "loop"]) {
    const skill = readFileSync(new URL("../../skills/tickmarkr-" + name + "/SKILL.md", import.meta.url), "utf8");
    expect(skill).toContain("Confined workers can write in their worktree");
    expect(skill).toContain("Confined reviews, judges, and consults are read-only with writable verdict transport and the existing dependency-cache leaf");
    expect(skill).toContain("Legacy seats keep the released argv and report why they are unconfined");
    expect(skill).toContain("Confinement is opt-in (`TICKMARKR_SEAT_CONFINEMENT`): an opted-in probe that prompts or fails blocks launch.");
    expect(skill).not.toContain("A probe that prompts or fails to start makes that launch unavailable");
    // Direct ORCH launches are restricted. Only the linked, single-seat exception can widen them.
    expect(skill).toMatch(/agent start orchestrator --kind claude [^`\n]*--permission-mode dontAsk/);
    expect(skill).not.toContain("--permission-mode bypassPermissions");
    expect(skill).toContain("--bypass-permissions=<seat>");
    expect(skill).toContain("../tickmarkr-overseer/SKILL.md#direct-agent-permissions");
    expect(skill).toContain("Optional Claude plugin");
  }
});

// Launch confinement is opt-in (activeSeatConfinement, queue row SEAT-PROFILES-ACTIVATE); this file exercises confined launches.
beforeEach(() => { vi.stubEnv("TICKMARKR_SEAT_CONFINEMENT", "all"); });
afterEach(() => { vi.unstubAllEnvs(); });
