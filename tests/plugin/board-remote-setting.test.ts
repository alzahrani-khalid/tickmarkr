import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { expect, test } from "vitest";
import { boardArgs } from "../../hooks/board/model.js";

test("test: the plugin manifest gains a remote board source setting defaulting empty after marks with every earlier field unchanged and no home path", () => {
  const manifest = readFileSync(new URL("../../.claude-plugin/plugin.json", import.meta.url), "utf8");
  const { version } = JSON.parse(readFileSync(new URL("../../package.json", import.meta.url), "utf8"));
  const { userConfig } = JSON.parse(manifest);
  expect(Object.keys(userConfig)).toEqual(["stateRoots", "releaseRoots", "marks", "remoteBoard"]);
  expect(userConfig.remoteBoard).toEqual({
    type: "string",
    title: "Remote board source",
    description: "A shell command that prints one tickmarkr board --json line from another host, for example ssh <host> 'cd <repo> && tickmarkr board --json', with credentials kept in your ssh config or agent. When set, the board shows that host's run, and this machine's run only when the host reports none; a failing, slow or malformed source shows an error.",
    default: "",
  });
  const addition = /,\n    "remoteBoard": \{[^}]*\}(?=\n  \}\n\}\n$)/;
  expect(manifest).toMatch(addition);
  // Restore the pre-R239 bytes and account for the version field updated by releases.
  const earlier = manifest.replace(addition, "").replace(`"version": "${version}"`, '"version": "2.30.0"')
    .replace(`"description": "Checks the commit, not the agent's claim."`, '"description": "Spec in, verified work out."') // v3.0.0
    .replace('"verification",\n    "code-review",\n    "git"', '"orchestration",\n    "automation"'); // v3.0.1
  expect(createHash("sha256").update(earlier).digest("hex"))
    .toBe("7a4c5dff0aa164e1b84b9c15cd315e6738e83b66f2f209157c826c8ab9c2f97c");
  expect(manifest).not.toMatch(/\/(?:Users|home)\//);
});

test("test: board arguments append one trimmed remote element after the root and release flags or nothing for a blank or non string setting", () => {
  const roots = { stateRoots: " /state/a, , /state/b ", releaseRoots: " /rel " };
  const flags = ["--root", "/state/a", "--root", "/state/b", "--release", "/rel"];
  const command = "ssh <host> 'cd <repo> && tickmarkr board --json --root state,a'";
  expect(boardArgs({ ...roots, remoteBoard: `  ${command}\t` })).toEqual([...flags, `--remote=${command}`]);
  expect(boardArgs(roots)).toEqual(flags);
  expect(boardArgs(undefined)).toEqual([]);
  for (const remoteBoard of ["", " \n\t", 42, false, null, [command]]) {
    expect(boardArgs({ ...roots, remoteBoard })).toEqual(flags);
  }
});
