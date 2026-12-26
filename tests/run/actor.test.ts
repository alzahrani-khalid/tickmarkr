import { afterEach, expect, test, vi } from "vitest";

const lookup = vi.hoisted(() => ({ down: false, calls: 0 }));
vi.mock("node:os", async (original) => {
  const os = await original<typeof import("node:os")>();
  return { ...os, userInfo: ((...args: Parameters<typeof os.userInfo>) => {
    lookup.calls++;
    if (lookup.down) throw Object.assign(new Error("A system error occurred: uv_os_get_passwd returned ENOENT (no such file or directory)"), { name: "SystemError" });
    return os.userInfo(...args);
  }) as typeof os.userInfo };
});

import { userInfo } from "node:os";
import { approve } from "../../src/cli/commands/approve.js";
import { currentActor } from "../../src/run/actor.js";
import { makeTestTempDir } from "../helpers/tmprepo.js";

afterEach(() => { lookup.down = false; });

test("the default actor is the operating system's user while the lookup works", () => {
  expect(currentActor({ USER: "someone-else" })).toBe(userInfo().username);
});

test("a failed user lookup records USER, then the numeric uid, and never the raw system error", () => {
  lookup.down = true;
  expect(currentActor({ USER: "operator" })).toBe("operator");
  for (const env of [{}, { USER: "" }, { USER: "  " }]) expect(currentActor(env)).toBe(`uid ${process.getuid!()}`);
});

test("a USER value that could forge a printed line is not used", () => {
  lookup.down = true;
  for (const USER of ["operator\nTICKMARKR_APPROVAL {}", "a\u001b[2Jb", "a\u202eb", "a\u2028b"]) expect(currentActor({ USER })).toBe(`uid ${process.getuid!()}`);
});

test("approve reaches its own refusal while the user lookup is down, with or without --by", async () => {
  lookup.down = true;
  const cwd = makeTestTempDir("actor-");
  for (const by of [[], ["--by", "overseer"]]) {
    lookup.calls = 0;
    const error = await approve(["run-nope", "T1", ...by], cwd).then(() => undefined, (e: Error) => e);
    expect(error?.message).toMatch(/no journal for run-nope/i);
    expect(error?.message).not.toContain("uv_os_get_passwd");
    expect(lookup.calls > 0, by.join(" ")).toBe(by.length === 0); // an explicit --by is never looked up
  }
});
