import { writeFileSync } from "node:fs";
import { availableParallelism } from "node:os";
import { join } from "node:path";
import { describe, expect, test } from "vitest";
import { herdrSealShellPrefix, MAX_BUF, sealHerdrEnv, SubprocessDriver } from "../../src/drivers/subprocess.js";
import { DEFAULT_FORK_CAP, FORK_CAP_ENV, runWithForkBudget } from "../../src/run/git.js";
import { makeTestTempDir } from "../helpers/tmprepo.js";

describe("SubprocessDriver", () => {
  test("run + waitOutput + read", async () => {
    const d = new SubprocessDriver();
    const slot = await d.slot("/tmp", "w1");
    await d.run(slot, "echo hello; echo 'TICKMARKR_EXIT:0'");
    expect(await d.waitOutput(slot, "TICKMARKR_EXIT:", 5000)).toBe(true);
    const out = await d.read(slot, 10);
    expect(out).toContain("hello");
    await d.close(slot);
  });

  test("waitOutput times out cleanly", async () => {
    const d = new SubprocessDriver();
    const slot = await d.slot("/tmp", "w2");
    await d.run(slot, "sleep 3");
    expect(await d.waitOutput(slot, "never-appears", 500)).toBe(false);
    await d.close(slot);
  });

  test("close after a waitOutput timeout kills the worker's whole process tree", async () => {
    const d = new SubprocessDriver();
    const slot = await d.slot("/tmp", "tree");
    let grandchild: number | undefined;
    const alive = () => {
      try { process.kill(grandchild!, 0); return true; } catch { return false; }
    };

    try {
      // The background sleep inherits bash's output pipes. Killing bash alone leaves both the process
      // and the pipe alive — the same orphan shape covered by sh() in src/run/git.ts.
      await d.run(slot, "sleep 30 & printf 'grandchild:%s\\n' $!; wait");
      expect(await d.waitOutput(slot, "grandchild:", 3000)).toBe(true);
      grandchild = Number(/grandchild:(\d+)/.exec(await d.read(slot, 10))?.[1]);
      expect(Number.isInteger(grandchild)).toBe(true);
      expect(await d.waitOutput(slot, "never-appears", 50)).toBe(false);

      await d.close(slot);
      const deadline = Date.now() + 2000;
      while (alive() && Date.now() < deadline) await new Promise((r) => setTimeout(r, 20));
      expect(alive()).toBe(false);
    } finally {
      await d.close(slot);
      if (grandchild && alive()) process.kill(grandchild, "SIGKILL");
    }
  });

  test("close on an already-exited slot is a safe no-op", async () => {
    const d = new SubprocessDriver();
    const slot = await d.slot("/tmp", "exited");
    await d.run(slot, "true");
    expect(await d.waitAgentStatus(slot, "done", 3000)).toBe(true);
    await expect(d.close(slot)).resolves.toBeUndefined();
    await expect(d.close(slot)).resolves.toBeUndefined();
  });

  test("chatty worker: buffer capped at MAX_BUF, trailer at tail still detected (HARD-03)", async () => {
    const d = new SubprocessDriver();
    const slot = await d.slot("/tmp", "chatty");
    // ~3MB of filler (>2× the 2MB cap) then the exit trailer at the very end.
    // awk is BSD/macOS-safe and generates the bytes in one process (fast, zero tokens).
    await d.run(slot, "awk 'BEGIN{s=sprintf(\"%99s\",\"\"); for(i=0;i<30000;i++) print s; print \"TICKMARKR_EXIT_x:0\"}'");
    expect(await d.waitOutput(slot, "TICKMARKR_EXIT_x:\\d", 15000, { regex: true })).toBe(true);
    const retained = await d.read(slot, 10_000_000);
    expect(retained.length).toBeLessThanOrEqual(MAX_BUF);
    await d.close(slot);
  });

  test("waitAgentStatus: done ⇔ process exit", async () => {
    const d = new SubprocessDriver();
    const slot = await d.slot("/tmp", "w3");
    await d.run(slot, "true");
    expect(await d.waitAgentStatus(slot, "done", 5000)).toBe(true);
    expect(await d.waitAgentStatus(slot, "blocked", 300)).toBe(false);
    await d.close(slot);
  });

  test("queue row 233 (D-2130): received bytes count both streams beyond retention and across slot reuse", async () => {
    const d = new SubprocessDriver();
    const slot = await d.slot("/tmp", "received-bytes");
    try {
      for (const channel of ["stdout", "stderr"] as const) {
        const before = (await d.transportState(slot)).bytes!;
        const size = MAX_BUF + 4096;
        await d.run(slot, `node -e 'process.${channel}.write(Buffer.alloc(${size}, 120)); process.${channel}.write("⠋\\r${channel}-end")'`);
        expect(await d.waitOutput(slot, `${channel}-end`, 10_000)).toBe(true);
        expect((await d.transportState(slot)).bytes! - before).toBe(size + Buffer.byteLength(`⠋\r${channel}-end`));
        expect((await d.read(slot, 10_000_000)).length).toBeLessThanOrEqual(MAX_BUF);
      }
    } finally {
      await d.close(slot);
    }
  });

  test("HARD-05: a worker that reads stdin reaches its trailer (no stdin hang)", async () => {
    const d = new SubprocessDriver();
    const slot = await d.slot("/tmp", "stdin-victim");
    // codex-shaped: reads fd 0 to EOF FIRST, then prints marker. Under default stdio ("pipe")
    // tickmarkr holds the write end open forever → marker never prints.
    await d.run(slot, "cat >/dev/null; printf 'TICKMARKR_''EXIT_x:0\n'");
    expect(await d.waitOutput(slot, "TICKMARKR_EXIT_x:\\d", 3000, { regex: true })).toBe(true);
    await d.close(slot);
  });

  test("HARD-05/D-05: a stdin-reading worker that emits no trailer exits loudly, it does not wait", async () => {
    const d = new SubprocessDriver();
    const slot = await d.slot("/tmp", "no-trailer");
    // daemon appends `; ${exitMarkerCmd}` — exit marker, NOT trailer, ends the headless wait.
    await d.run(slot, "cat >/dev/null; printf '\\nTICKMARKR_''EXIT_x:%s\\n' $?");
    expect(await d.waitOutput(slot, "TICKMARKR_EXIT_x:\\d", 3000, { regex: true })).toBe(true);
    const out = await d.read(slot, 100);
    expect(out).not.toMatch(/TICKMARKR_RESULT/);
    await d.close(slot);
  });

  test("a dispatched worker's environment carries the fork cap so its self-checks run capped", async () => {
    const before = process.env[FORK_CAP_ENV];
    delete process.env[FORK_CAP_ENV];
    const d = new SubprocessDriver();
    const slot = await d.slot("/tmp", "default-fork-cap");
    try {
      await d.run(slot, `printf '%s\\n' "\${${FORK_CAP_ENV}-unset}"`);
      expect(await d.waitAgentStatus(slot, "done", 5000)).toBe(true);
      expect((await d.read(slot, 10)).trim()).toBe(DEFAULT_FORK_CAP);
    } finally {
      await d.close(slot);
      if (before === undefined) delete process.env[FORK_CAP_ENV];
      else process.env[FORK_CAP_ENV] = before;
    }
  });

  test("an operator-set cap in the daemon environment reaches the worker unchanged rather than being overwritten by a default", async () => {
    const before = process.env[FORK_CAP_ENV];
    process.env[FORK_CAP_ENV] = "3";
    const d = new SubprocessDriver();
    const slot = await d.slot("/tmp", "operator-fork-cap");
    try {
      await d.run(slot, `printf '%s\\n' "\${${FORK_CAP_ENV}-unset}"`);
      expect(await d.waitAgentStatus(slot, "done", 5000)).toBe(true);
      expect((await d.read(slot, 10)).trim()).toBe("3");
    } finally {
      await d.close(slot);
      if (before === undefined) delete process.env[FORK_CAP_ENV];
      else process.env[FORK_CAP_ENV] = before;
    }
  });

  test("a login profile that exports its own cap does not raise a worker above its share", async () => {
    const home = makeTestTempDir("tickmarkr-fork-profile-");
    writeFileSync(join(home, ".bash_profile"), `export ${FORK_CAP_ENV}=64 PROFILE_RAN=yes\n`);
    const before = process.env.HOME;
    process.env.HOME = home;
    const d = new SubprocessDriver();
    const slot = await d.slot("/tmp", "profile-fork-cap");
    try {
      await runWithForkBudget(1000, () => d.run(slot, `printf '%s %s\n' "$PROFILE_RAN" "$${FORK_CAP_ENV}"`));
      expect(await d.waitAgentStatus(slot, "done", 5000)).toBe(true);
      expect((await d.read(slot, 10)).trim()).toBe("yes 1");
    } finally {
      await d.close(slot);
      if (before === undefined) delete process.env.HOME;
      else process.env.HOME = before;
    }
  });

  // T9: both worker-environment seals read the cap the ENCLOSING run resolved. The pane form is the
  // one herdr seeds its shells with, and herdr.ts only calls this helper — so pinning it here covers
  // the pane path without that file having to change.
  test("both worker env seals carry the enclosing run's derived cap, which the operator's export can lower and never raise", async () => {
    const before = process.env[FORK_CAP_ENV];
    delete process.env[FORK_CAP_ENV];
    try {
      const cores = availableParallelism();
      // OBS-618: the guarantee divides by the SPAWN FAN-OUT as well as by concurrency — one vitest
      // fork can hold a daemon and that daemon's git child, so counting forks under-counted the
      // processes the fork table actually sees. Restated here independently of git.ts on purpose.
      const cap = String(Math.max(1, Math.floor(cores / (4 * 3))));
      await runWithForkBudget(4, async () => {
        expect(sealHerdrEnv(process.env)[FORK_CAP_ENV]).toBe(cap);
        expect(herdrSealShellPrefix(process.env)).toMatch(new RegExp(`export ${FORK_CAP_ENV}='?${cap}'?;`));
      });
      // outside any run the standalone default stands, so the budget is scoped, not latched
      expect(sealHerdrEnv(process.env)[FORK_CAP_ENV]).toBe(DEFAULT_FORK_CAP);
      for (const [exported, given] of [["1", "1"], [String(cores), cap], ["many", cap]] as const) {
        process.env[FORK_CAP_ENV] = exported;
        await runWithForkBudget(4, async () => {
          expect(sealHerdrEnv(process.env)[FORK_CAP_ENV]).toBe(given);
          expect(herdrSealShellPrefix(process.env)).toMatch(new RegExp(`export ${FORK_CAP_ENV}='?${given}'?;`));
        });
        // outside any run the export stands as it is
        expect(sealHerdrEnv(process.env)[FORK_CAP_ENV]).toBe(exported);
      }
    } finally {
      if (before === undefined) delete process.env[FORK_CAP_ENV];
      else process.env[FORK_CAP_ENV] = before;
    }
  });
});
