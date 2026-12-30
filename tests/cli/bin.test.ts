import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, readlinkSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, describe, expect, test } from "vitest";
import { COMMANDS } from "../../src/cli/index.js";
import { commandHelp, PROFILE_HELP } from "../../src/cli/help.js";
import { buildInto, disposeBuiltCli, privateBuiltCli } from "../helpers/built-cli.js";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const BINS = ["tickmarkr", "tkr"]; // direct CLI aliases, distinct from the host launcher
const PI_ROAM_LAUNCHER = "hooks/pi-roam/launcher.mjs";
const retiredBanner = `${["dro", "vr"].join("")} —`;
const CONSUMER_SKILLS = ["skills/tickmarkr-loop/SKILL.md", "skills/tickmarkr-auto/SKILL.md"];
const OVERSEER_SKILLS = ["skills/tickmarkr-overseer/SKILL.md", "skills/tickmarkr-overseer/scripts/watch-panes.sh"];

// DERIVED, never listed. The literal pair above could not catch a skill file added after it was written:
// `watch-artifacts.sh` shipped while this guard stayed green, because a hardcoded closed set only ever
// proves what its author already knew (OBS-373). Walk the tree the package actually carries.
const shippedSkillFiles = (rel = "skills"): string[] =>
  readdirSync(join(ROOT, rel), { withFileTypes: true })
    .sort((a, b) => a.name.localeCompare(b.name))
    .flatMap((e) => e.isDirectory() ? shippedSkillFiles(`${rel}/${e.name}`) : [`${rel}/${e.name}`]);

// npm 11 prints `[{ files }]`; npm 12 prints `{ "<pkg>": { files } }`. Both reduce to one path list.
const packFiles = (json: string): string[] => {
  const parsed = JSON.parse(json) as unknown;
  const [pack] = (Array.isArray(parsed) ? parsed : Object.values(parsed as object)) as { files: { path: string }[] }[];
  return pack.files.map((file) => file.path);
};

const packedPaths = (): string[] => packFiles(execFileSync("npm", ["pack", "--dry-run", "--json"], { cwd: ROOT, encoding: "utf8" }));

const asArrayShape = (paths: string[]) => JSON.stringify([{ files: paths.map((path) => ({ path })) }]);
const asObjectShape = (paths: string[]) => JSON.stringify({ tickmarkr: { files: paths.map((path) => ({ path })) } });

// v2.29.0 T2 (SCOPE-2290 A3, R64 Q1): this file pools beside the fan-out, so it builds into a private tree it owns
// and never rewrites the ROOT dist other files read (OBS-96). Every file's bytes, or null when ROOT dist is absent.
const rootDistBytes = (): Record<string, string> | null => {
  const dist = join(ROOT, "dist");
  if (!existsSync(dist)) return null;
  return Object.fromEntries(readdirSync(dist, { recursive: true, withFileTypes: true }).filter((e) => e.isFile())
    .map((e) => join(e.parentPath, e.name))
    .sort()
    .map((path) => [path, createHash("sha256").update(readFileSync(path)).digest("hex")]));
};

afterAll(disposeBuiltCli);

describe("package bins", () => {
  test("declares only tickmarkr, tkr and the opt-in Pi Roam launcher", () => {
    const pkg = JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8"));
    expect(pkg.name).toBe("tickmarkr");
    expect(pkg.description).toBe("Checks the commit, not the agent's claim.");
    expect(pkg.bin).toEqual({
      ...Object.fromEntries(BINS.map((name) => [name, "dist/cli/index.js"])),
      "tickmarkr-pi-roam": PI_ROAM_LAUNCHER,
    });
  });

  test("packs consumer skills and the Pi Roam launcher", () => {
    expect(packedPaths()).toEqual(expect.arrayContaining([...CONSUMER_SKILLS, PI_ROAM_LAUNCHER]));
  });

  test("the packaged distribution includes the overseer skill and its pane watcher script alongside the existing driving skills", () => {
    expect(packedPaths()).toEqual(expect.arrayContaining([...OVERSEER_SKILLS, ...CONSUMER_SKILLS]));
  });

  test("every file under skills/ reaches the tarball, over the set derived from the tree rather than a list written here", () => {
    const shipped = shippedSkillFiles();
    // The derivation must be non-vacuous, and it must cover the file the literal list above missed —
    // otherwise this test is a walk that happens to agree with nothing.
    expect(shipped.length).toBeGreaterThan([...OVERSEER_SKILLS, ...CONSUMER_SKILLS].length);
    expect(shipped).toContain("skills/tickmarkr-overseer/scripts/watch-artifacts.sh");
    expect(packedPaths()).toEqual(expect.arrayContaining(shipped));
  });

  test("the packing guard FAILS when a shipped skill file is absent from the tarball, proven against a pack list with exactly one such file removed", () => {
    const shipped = shippedSkillFiles();
    const dropped = "skills/tickmarkr-overseer/scripts/watch-artifacts.sh";
    expect(shipped).toContain(dropped);
    // The positive control for a guard whose failure mode is silence: the old literal-list assertion
    // passes on this same input, which is exactly how the real gap went unnoticed.
    const holed = packFiles(asArrayShape(shipped.filter((p) => p !== dropped)));
    expect(holed).toEqual(expect.arrayContaining([...OVERSEER_SKILLS, ...CONSUMER_SKILLS]));
    expect(() => expect(holed).toEqual(expect.arrayContaining(shipped))).toThrow();
  });

  test("the pack assertion parses an npm 11 array fixture and an npm 12 object fixture to the same file list", () => {
    const paths = [...OVERSEER_SKILLS, ...CONSUMER_SKILLS];
    expect(packFiles(asArrayShape(paths))).toEqual(paths);
    expect(packFiles(asObjectShape(paths))).toEqual(packFiles(asArrayShape(paths)));
  });

  test("both package-bin tests pass under whichever npm the host resolves, proven by running them against the normalizer with each fixture shape", () => {
    const paths = [...OVERSEER_SKILLS, ...CONSUMER_SKILLS];
    for (const fixture of [asArrayShape(paths), asObjectShape(paths)]) {
      expect(packFiles(fixture)).toEqual(expect.arrayContaining(CONSUMER_SKILLS));
      expect(packFiles(fixture)).toEqual(expect.arrayContaining([...OVERSEER_SKILLS, ...CONSUMER_SKILLS]));
    }
    expect(packedPaths()).toEqual(expect.arrayContaining([...OVERSEER_SKILLS, ...CONSUMER_SKILLS]));
  });

  // The bin symlink invocations: each bin name linked to `entry`, run bare and with `version`. Both tests below run
  // exactly this, so the root-bytes proof surrounds the same launch path the identity test asserts.
  const runThroughEveryBin = (entry: string) => {
    const dir = mkdtempSync(join(tmpdir(), "tickmarkr-bin-"));
    try {
      const runs = BINS.map((name) => {
        const bin = join(dir, name);
        symlinkSync(entry, bin);
        const result = spawnSync(process.execPath, [bin], { cwd: dir, encoding: "utf8" });
        expect(result.status, result.stderr).toBe(0);
        expect(result.stderr).toBe("");
        const version = spawnSync(process.execPath, [bin, "version"], { cwd: dir, encoding: "utf8", timeout: 30_000 });
        expect(version.status, version.stderr).toBe(0);
        expect(version.stdout).toBe(`${JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8")).version}\n`);
        return { target: readlinkSync(bin), stdout: result.stdout };
      });
      const outputs = runs.map((run) => run.stdout);
      expect(outputs).toEqual([outputs[0], outputs[0]]);
      expect(outputs[0]).toContain("usage: tickmarkr");
      expect(outputs[0]).not.toContain(retiredBanner);
      return runs.map((run) => run.target);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  };

  test("the built CLI responds identically through every bin symlink", () => {
    const entry = privateBuiltCli();
    expect(runThroughEveryBin(entry)).toEqual(BINS.map(() => entry));
  }, 300_000);

  test("the bin symlink test builds into a private output directory and runs that entry, leaving the root dist bytes unchanged", () => {
    const before = rootDistBytes();
    // a fresh private build inside the snapshot, never the memoized entry an earlier test built
    const entry = privateBuiltCli(buildInto);
    expect(entry.startsWith(ROOT + "/")).toBe(false);
    expect(existsSync(join(dirname(entry), "../../package.json"))).toBe(true);
    // the identity test's own invocations, and every link points at the private entry, never at ROOT dist
    expect(runThroughEveryBin(entry)).toEqual(BINS.map(() => entry));
    expect(rootDistBytes()).toEqual(before);
  }, 300_000);

  test("both installed bin names serve every command and profile operation's help on stdout without changing seeded state", () => {
    const entry = privateBuiltCli();
    const dir = mkdtempSync(join(tmpdir(), "tickmarkr-bin-help-"));
    try {
      mkdirSync(join(dir, ".tickmarkr"));
      mkdirSync(join(dir, "xdg"));
      const sentinels = {
        ".tickmarkr/config.yaml": "{}\n",
        ".tickmarkr/graph.lock": "operator garbage lock\n",
        ".tickmarkr/profile-since": "operator-cursor\n",
        "feature.spec.md": "operator-authored\n",
        "fake.json": '{"tasks":{}}\n',
      };
      for (const [path, bytes] of Object.entries(sentinels)) writeFileSync(join(dir, path), bytes);
      const operations = [
        ...Object.keys(COMMANDS).map((command) => [command]),
        ...Object.keys(PROFILE_HELP).map((operation) => ["profile", operation]),
      ];
      for (const name of BINS) {
        const bin = join(dir, name);
        symlinkSync(entry, bin);
        for (const [command, ...args] of operations) {
          for (const flag of ["--help", "-h"]) {
            const result = spawnSync(process.execPath, [bin, command, ...args, flag], {
              cwd: dir, encoding: "utf8", timeout: 10_000,
              // Keep PATH intact and an available fake adapter installed; help must intercept
              // even with executable adapters present, not succeed by hiding all CLIs.
              env: { ...process.env, XDG_CONFIG_HOME: join(dir, "xdg"), TICKMARKR_FAKE_SCRIPT: join(dir, "fake.json") },
            });
            expect(result.error, `${name} ${command} ${args.join(" ")} ${flag}`).toBeUndefined();
            expect(result.status, result.stderr).toBe(0);
            expect(result.stderr).toBe("");
            expect(result.stdout).toBe(`${commandHelp(command, args)}\n`);
          }
        }
      }
      for (const [path, bytes] of Object.entries(sentinels)) expect(readFileSync(join(dir, path), "utf8")).toBe(bytes);
      expect(readdirSync(join(dir, ".tickmarkr")).sort()).toEqual(["config.yaml", "graph.lock", "profile-since"]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 60_000);
});

test("board refusals write one fixed stderr line and discard the remote command's output", () => {
  const entry = privateBuiltCli();
  const credential = "synthetic-remote-credential";
  for (const [arg, reason] of [
    [`--remote=printf '%s\\n' '${credential}'; printf '%s\\n' '${credential}' >&2`, "remote board source: printed malformed JSON"],
    [`--${credential}`, "invalid board arguments; see tickmarkr board --help"],
  ]) {
    const result = spawnSync(process.execPath, [entry, "board", "--json", arg], { encoding: "utf8", timeout: 15_000 });
    expect(result.error).toBeUndefined();
    expect(result.status).toBe(1);
    expect(result.stdout).toBe("");
    expect(result.stderr).toBe(reason + "\n");
  }
});
