import { expect, test } from "vitest";
import { watches } from "../../src/gates/watches.js";
import { makeRepo } from "../helpers/tmprepo.js";

// Each case says what the sources of Angular 12, 15, 17, 19, 20 and 21 do without a terminal (v3.1.3, queue row 666). No Angular is installed here.
const KARMA = "@angular-devkit/build-angular:karma", UNIT = "@angular/build:unit-test";
const project = (target: object, more: Record<string, string> = {}, projects?: object): string => makeRepo({
  "package.json": JSON.stringify({ name: "shop", scripts: { test: "ng test", ci: "ng test --watch=false" } }),
  "angular.json": JSON.stringify({ version: 1, projects: projects ?? { shop: { architect: { test: target } } } }), ...more });
const says = (command: string, dir: string) => watches(command, dir, { CI: "true" });

test("ng test with Karma waits for changes, also with CI set, and the suggestion runs it once", () => {
  for (const builder of [KARMA, "@angular/build:karma", "@angular-builders/custom-webpack:karma"]) expect(says("npm test", project({ builder })), builder).toEqual({ says: "ng test", instead: "npx ng test --watch=false" });
  const dir = project({ builder: KARMA, options: { karmaConfig: "karma.conf.js" } }, { "karma.conf.js": "module.exports = (config) => config.set({ autoWatch: true, singleRun: false });\n" });
  expect(says("npx ng test shop --code-coverage", dir)).toEqual({ says: "npx ng test shop --code-coverage", instead: "npx ng test shop --code-coverage --watch=false" });
  expect(says("ng t --watch=true", dir)).toEqual({ says: "ng t --watch=true", instead: "npx ng t --watch=false" });
  expect(says("pnpm ng test", dir)).toEqual({ says: "pnpm ng test", instead: "pnpm ng test --watch=false" });
  // npm keeps the option, and would keep the suggested one too.
  expect(says("npm test --watch=false", dir)).toEqual({ says: "ng test", instead: "npx ng test --watch=false" });
  expect(says("npm exec ng test --watch=false", dir)).toEqual({ says: "npm exec ng test --watch=false" });
  for (const one of ["npm run ci", "npm test -- --watch=false", "ng test --no-watch", "ng test --watch false", "ng build", "ng e2e"]) expect(says(one, dir), one).toBeUndefined();
});

test("angular.json decides, and what it does not say for sure refuses nothing", () => {
  const settings = { builder: KARMA, options: { watch: true }, configurations: { ci: { watch: false }, dev: {} } };
  expect(says("ng test --configuration=ci", project(settings))).toBeUndefined();
  expect(says("ng test -c dev,ci", project(settings))).toBeUndefined();
  expect(says("ng test -c dev", project(settings))?.says).toBe("ng test -c dev");
  expect(says("ng test", project({ ...settings, defaultConfiguration: "ci" }))).toBeUndefined();
  expect(says("ng test", project({ builder: UNIT }))).toBeUndefined();
  expect(says("ng test --watch", project({ builder: UNIT }))).toEqual({ says: "ng test --watch", instead: "npx ng test --watch=false" });
  expect(says("ng test", project({ builder: "@angular-builders/jest:run" }))).toBeUndefined();
  const two = project({}, {}, { shop: { architect: { test: { builder: UNIT } } }, old: { targets: { test: { builder: KARMA } } } });
  expect(says("ng test shop", two)).toBeUndefined();
  for (const one of ["ng test --project=shop", "ng test --project shop", "ng test nowhere", "ng test ${PROJECT}", "ng test --watch=${WATCH:-false}"]) expect(says(one, two), one).toBeUndefined();
  expect(says("ng test --project=old", two)?.says).toBe("ng test --project=old");
  expect(says("ng test old", two)?.says).toBe("ng test old");
  expect(says("ng test", two)?.says).toBe("ng test");
  for (const config of ["module.exports = (config) => config.set({ singleRun: true });", "module.exports = (config) => config.set({ singleRun: !!process.env.CI });", "const base = require('./base.js'); module.exports = base;"])
    expect(says("ng test", project({ builder: KARMA, options: { karmaConfig: "karma.conf.js" } }, { "karma.conf.js": config })), config).toBeUndefined();
  expect(says("ng test", project({}, { "angular.json": "{ // a comment\n}" }))).toBeUndefined();
  expect(says("ng test", makeRepo({ "package.json": "{}" }))).toBeUndefined();
});
