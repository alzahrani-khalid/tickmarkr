import { expect, test } from "vitest";
import { ConfigError, DENY_SCOPES, DenyBlockSchema, loadConfig } from "../../src/config/config.js";
import { makeRepo } from "../helpers/tmprepo.js";

test("test: role deny blocks parse beside the worker block and a non-list value fails config load while the fleet deny scopes stay unchanged", () => {
  const repo = makeRepo({ "keep.txt": "x" });
  const load = (repoOverlayText: string) => loadConfig(repo, { globalDir: repo, repoOverlayText });
  const config = load(`
routing:
  deny:
    workers: { models: [worker-model] }
    review: { adapters: [review-adapter] }
    judge: { models: [judge-model] }
    consult: { adapters: [consult-adapter], models: [consult-model] }
`);
  expect(config.routing.deny).toEqual({
    workers: { models: ["worker-model"] },
    review: { adapters: ["review-adapter"] },
    judge: { models: ["judge-model"] },
    consult: { adapters: ["consult-adapter"], models: ["consult-model"] },
  });
  for (const role of ["review", "judge", "consult"]) {
    for (const leaf of ["adapters", "models"]) {
      expect(() => load(`routing: { deny: { ${role}: { ${leaf}: scalar } } }`)).toThrow(ConfigError);
    }
  }
  expect(Object.keys(DenyBlockSchema.shape)).toEqual(["adapters", "models", "workers"]);
  expect(DENY_SCOPES.map(({ key, dotted }) => [key, dotted])).toEqual([
    ["denyAdapters", "routing.deny.adapters"],
    ["denyModels", "routing.deny.models"],
    ["denyWorkersAdapters", "routing.deny.workers.adapters"],
    ["denyWorkersModels", "routing.deny.workers.models"],
  ]);
});
