import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { neverEnds, watches } from "../../src/gates/watches.js";
import { makeRepo, makeTestTempDir } from "../helpers/tmprepo.js";

/** Each command was given to the real runner without a terminal: what it says here is what happened there (v3.1.3). */
const project = (scripts: Record<string, string> = {}): string => {
  const dir = makeTestTempDir("watches-");
  writeFileSync(join(dir, "package.json"), JSON.stringify({ name: "shop", scripts }));
  return dir;
};
const NEVER_END: readonly [command: string, instead: string | undefined][] = [
  ["vitest --watch", "npx vitest"], ["vitest -w", "npx vitest"], ["vitest watch", "npx vitest run"], ["vitest dev", "npx vitest run"], ["vitest run --watch", "npx vitest run"],
  ["vitest run -w", "npx vitest run"], ["vitest --watch=true", "npx vitest"], ["NODE_ENV=test vitest --watch", "NODE_ENV=test npx vitest"], ["npx vitest watch", "npx vitest run"],
  ["vitest watch t", "npx vitest run t"], ["vitest run && vitest --watch", undefined], ["jest --watch", "npx jest"], ["jest --watchAll", "npx jest"], ["jest --watchAll=true", "npx jest"],
  ["jest --watch -w 2", "npx jest -w 2"], ["jest --watch true", "npx jest"], ["npx jest --watchAll", "npx jest"], ["sh -c 'jest --watchAll'", "npx jest"], ["react-scripts test --watchAll", "CI=true npx react-scripts test"],
  ["CI=true react-scripts test --watchAll", "CI=true npx react-scripts test"], ["react-scripts test", "CI=true npx react-scripts test"], ["react-scripts test --verbose", "CI=true npx react-scripts test --verbose"],
  ["CI= react-scripts test", "CI=true npx react-scripts test"], ["react-scripts test --watch=false", "CI=true npx react-scripts test"], ["node --test --watch", "node --test"], ["node --watch --test", "node --test"],
  ["node --test --watch t/a.test.js", "node --test t/a.test.js"], ["node --no-warnings --test --watch", "node --no-warnings --test"], ["bun test --watch", "bun test"], ["bun --watch test", "bun test"],
  ["deno test --watch", "deno test"], ["mocha --watch", "npx mocha"], ["mocha -w", "npx mocha"], ["ava --watch", "npx ava"], ["cross-env NODE_ENV=test jest --watch", "npx cross-env NODE_ENV=test jest"],
  ["jest --watch -t 'free at'", "npx jest -t 'free at'"],
  // The runner's own words count, and what stands there is kept as it is written.
  ["node --import tsx --test --watch", "node --import tsx --test"], ["node --test --test-reporter spec --watch", "node --test --test-reporter spec"], ["cross-env NODE_ENV=test node --test --watch", "npx cross-env NODE_ENV=test node --test"],
  ["env NODE_ENV=test jest --watch", "env NODE_ENV=test npx jest"], ["env NODE_ENV=test npx jest --watch", "env NODE_ENV=test npx jest"], ["env NODE_ENV=test bun test --watch", "env NODE_ENV=test bun test"], ["env NODE_ENV=test bun --watch test", "env NODE_ENV=test bun test"], ["NODE_OPTIONS='--no-warnings --trace-uncaught' jest --watch", "NODE_OPTIONS='--no-warnings --trace-uncaught' npx jest"],
  ["./node_modules/.bin/jest --watch", "./node_modules/.bin/jest"], ["vitest --watch t/*.test.js", "npx vitest t/*.test.js"], ["pnpm -w exec vitest --watch", "pnpm -w exec vitest"], ["(jest --watch)", undefined], ["env -u CI jest --watch", undefined], ["nice -n 10 jest --watch", undefined],
  ["pnpm vitest --watch", "pnpm vitest"], ["pnpm vitest watch", "pnpm vitest run"], ["yarn jest --watch", "yarn jest"], ["yarn run jest --watch", "yarn run jest"], ["bun vitest --watch", "bun vitest"], ["bun run vitest --watch", "bun run vitest"],
  ["jest --watchAll --watch=false", "npx jest"], ["jest --watchAll --no-watch", "npx jest --no-watch"], ["jest --watchAll=false --watch", "npx jest"], ["jest --watch=false --watchAll", "npx jest"],
];
const END = ["vitest", "vitest run", "vitest --run --watch", "vitest --watch --run", "vitest --watch=false", "vitest --watch false", "vitest --no-watch", "vitest --watch --no-watch", "vitest -t watch", "vitest run -t watch",
  "vitest watch --run", "jest", "jest -w 2", "jest --watch=false", "jest --watchAll false", "jest --watchAll --watchAll=false", "jest -t watch", "jest --watchman=false", "react-scripts test --watchAll=false",
  "react-scripts test --watchAll false", "CI=true react-scripts test", "export CI=1; react-scripts test", "CI=true react-scripts test --watch=false", "react-scripts build", "node --test", "node --test t/a.test.js --watch", "bun test", "bun test -t watch",
  "deno test", "make test", "echo --watch", "tsc && jest", "pytest -q",
  "pnpm vitest run", "yarn jest", "jest --watch --watchAll=false", "jest --watch --no-watchAll", "npm exec -w web -- vitest run", "npx -w packages/web vitest run", "npx -w packages/web mocha", "pnpm -w exec vitest run", "node --import tsx --test", "node --import tsx --test t/a.test.js --watch", "cross-env NODE_ENV=test node --test"];

describe("a test command that never ends (v3.1.3)", () => {
  it.each(NEVER_END)("%s waits for changes, given by itself or as the script of the project", (command, instead) => {
    expect(watches(command, project(), {})?.instead).toBe(instead);
    const script = watches("npm run -s test", project({ test: command }), {});
    expect(script).toBeDefined();
    // The project's own command stays where the variable alone is enough.
    if (/^react-scripts test(?! --watchAll)/.test(command)) expect(script!.instead).toBe("CI=true npm run -s test");
    else expect(script!.instead).toBe(instead);
  });
  it.each(END)("%s ends by itself", (command) => {
    expect(watches(command, project(), {})).toBeUndefined();
    expect(watches("npm test", project({ test: command }), {})).toBeUndefined();
  });
  it("what is suggested ends by itself", () => {
    for (const [command] of NEVER_END) for (const [given, dir] of [[command, project()], ["npm test", project({ test: command })]] as const) {
      const { instead } = watches(given, dir, {})!;
      if (instead !== undefined) expect(watches(instead, dir, {}), `${command}: ${instead}`).toBeUndefined();
    }
  });
  it("react-scripts ends by itself where CI is set in the environment, and a named watch does not", () => {
    const dir = project({ test: "react-scripts test", all: "react-scripts test --watchAll" });
    expect(watches("npm test", dir, { CI: "true" })).toBeUndefined();
    expect(watches("npm run all", dir, { CI: "true" })?.instead).toBe("CI=true npx react-scripts test");
  });
  it("knows that npm keeps an option for itself", () => {
    const dir = project({ test: "node --test", watching: "node --test --watch", react: "react-scripts test", through: "npm run test --watch", unit: "npm run react", exec: "npm exec jest --watch", execs: "npm exec jest -- --watch" });
    for (const one of ["npm test --watch", "npm run test --watch", "npm run -s test --watch", "npm run through", "npm run exec", "npm exec vitest --watch", "npm x -- vitest run", "npm -w web exec vitest --watch", "npm exec vitest -- run", "npm exec vitest -w web run", "npm exec -w web mocha", "react-scripts test $ARGS", "jest --watch=${WATCH:-false}", "vitest --watch \"${WATCH:-false}\"", "vitest --watch \"$WATCH\"", "WATCH=false vitest --watch $WATCH", "jest --watch $TESTS", "npm run jest -- $ARGS", "node --test --watch $(ls t)"]) expect(watches(one, dir, {}), one).toBeUndefined();
    expect(watches("npm test -- --watch", dir, {})).toEqual({ says: "node --test --watch", instead: "node --test" });
    expect(watches("pnpm test --watch", dir, {})).toEqual({ says: "node --test --watch", instead: "node --test" });
    expect(watches("npm run watching --watch", dir, {})).toEqual({ says: "node --test --watch", instead: "node --test" });
    expect(watches("npm run react -- --watchAll=false", dir, {})).toBeUndefined();
    expect(watches("npm run execs", dir, {})).toEqual({ says: "npm exec jest -- --watch", instead: "npm exec jest --" });
    expect(watches("npm exec -- jest --watch", dir, {})).toEqual({ says: "npm exec -- jest --watch", instead: "npm exec -- jest" });
    expect(watches("npm exec vitest -- watch", dir, {})).toEqual({ says: "npm exec vitest -- watch", instead: "npm exec vitest -- run" });
    expect(watches("npm -w web exec react-scripts test --watchAll=false", dir, {})?.says).toBe("react-scripts test --watchAll=false without CI=true");
    // The inner npm keeps what the outer one hands on.
    expect(watches("npm run unit -- --watchAll=false", dir, {})).toEqual({ says: "react-scripts test without CI=true", instead: "CI=true npm run unit -- --watchAll=false" });
    expect(watches("npm run unit -- -- --watchAll=false", dir, {})).toBeUndefined();
    expect(watches("npm -s run react --watchAll=false", dir, {})).toEqual({ says: "react-scripts test without CI=true", instead: "CI=true npm -s run react --watchAll=false" });
    expect(watches("npm run react --watchAll=false", dir, {})).toEqual({ says: "react-scripts test without CI=true", instead: "CI=true npm run react --watchAll=false" });
  });
  it("names no command that would lose a variable on the way", () => {
    const dir = project({ test: "jest --watch", utc: "TZ=UTC npm test", react: "react-scripts test" });
    expect(watches("NODE_ENV=test npm test", dir, {})).toEqual({ says: "jest --watch" });
    expect(watches("npm run utc", dir, {})).toEqual({ says: "jest --watch" });
    expect(watches("PORT=1 npm run react", dir, {})).toEqual({ says: "react-scripts test without CI=true", instead: "CI=true PORT=1 npm run react" });
  });
  it("finds it in a script behind a script and in another package, and suggests no command for another folder", () => {
    const dir = project({ test: "npm run unit", unit: "jest --watch", web: "cd web && npm test" });
    mkdirSync(join(dir, "web"));
    writeFileSync(join(dir, "web/package.json"), JSON.stringify({ name: "web", scripts: { test: "jest --watchAll" } }));
    expect(watches("npm test", dir, {})).toEqual({ says: "jest --watch", instead: "npx jest" });
    expect(watches("npm run web", dir, {})).toEqual({ says: "jest --watchAll" });
    expect(watches("npm test --prefix web", dir, {})).toEqual({ says: "jest --watchAll" });
  });
  it("asks only the packages that a command runs, and refuses none for what it cannot know", () => {
    const pack = (test: string, more = {}): string => JSON.stringify({ name: "x", scripts: { test }, ...more });
    const files = { "package.json": pack("node --test", { workspaces: ["packages/*"] }), "packages/api/package.json": pack("node --test"), "packages/web/package.json": pack("node --test"), "examples/app/package.json": pack("jest --watch") };
    const dir = makeRepo(files), waits = makeRepo({ ...files, "packages/web/package.json": pack("jest --watchAll") });
    // Outside the workspaces, npm does not run it. Which ones pnpm chooses is not read.
    for (const one of ["npm test --workspaces", "npm test --workspaces --if-present", "npm test -ws", "pnpm -r test", "pnpm --filter './packages/*' test", "npm test -w packages/api"]) expect(watches(one, dir, {}), one).toBeUndefined();
    expect(watches("npm test --workspaces", waits, {})).toEqual({ says: "jest --watchAll" });
    expect(watches("npm test --workspaces", makeRepo({ ...files, "package.json": pack("node --test", { workspaces: ["./packages/*", "!./packages/demo"] }), "packages/demo/package.json": pack("jest --watch") }), {})).toBeUndefined();
    expect(watches("npm run build --workspaces --if-present && pnpm --filter ...api test", waits, {})).toBeUndefined();
    expect(watches("npm test -w packages/web", waits, {})).toEqual({ says: "jest --watchAll" });
    expect(watches("pnpm -r test", waits, {})).toBeUndefined();
    expect(watches("pnpm -r test", makeRepo({ "package.json": pack("jest --watch"), "packages/a/package.json": pack("jest --watch"), "packages/b/package.json": pack("vitest --watch") }), {})?.says).toBe("jest --watch");
  });
  it("prints no token that a script sets, and names no command with a hole in it", () => {
    const dir = project({ test: "API_TOKEN=demoSecret123 jest --watch", react: "API_TOKEN=demoSecret123 react-scripts test" });
    const { says, instead } = watches("npm test", dir, {})!;
    expect(says).toBe("jest --watch");
    expect(instead).toBeUndefined();
    for (const secret of ['DB_PASS="Cloud\\$Tr33Blossom"', "DATABASE_URL='postgres://me:Tr33Blossom@db/shop'", "PASSWORD=Tr33Blossom", "DB_PW=Tr33Blossom", "PIN='Tr33Blossom'", "LOGIN=\"me Tr33Blossom\"", "NODE_ENV=test DB_PW=Tr33Blossom", "env DB_PW=Tr33Blossom", "env 'DB_PW=Tr33Blossom'", "cross-env DB_PW=Tr33Blossom", "NODE_OPTIONS=--import=http://me:Tr33Blossom@db"]) for (const run of ["vitest --watch", "react-scripts test", "env A=1 jest --watch", "node --test --watch", "npx jest --watch", "npx bun@1 test --watch"])
      for (const [command, test] of [["npm test", `${secret} ${run}`], [`${secret} npm test`, run], [`${secret} ${run}`, ""]]) expect(JSON.stringify(watches(command!, project({ test: test! }), {})), `${command} | ${test}`).toMatch(/^\{"says":(?!.*Tr33Blossom)/);
    expect(JSON.stringify(watches("sh -c 'npm test'", project({ test: 'API_TOKEN="demoSecret123" jest --watch' }), {}))).not.toContain("demoSecret123");
    expect(watches("npm run react", dir, {})).toEqual({ says: "react-scripts test without CI=true", instead: "CI=true npm run react" });
  });
  it("prints no variable behind the runner or behind env -S, and leaves a command of several lines alone", () => {
    for (const run of ["vitest --watch", "react-scripts test"]) for (const line of [`${run} # DB_PW=Tr33Blossom`, `${run} DB_PW=Tr33Blossom`, `${run} #DB_PW=Tr33Blossom`, `env -SDB_PW=Tr33Blossom npx ${run}`, `env -S 'NODE_ENV=test "DB_PW=Tr33Blossom"' npx ${run}`]) expect(JSON.stringify(watches(line, project(), {})), line).toMatch(/^\{"says":(?!.*Tr33Blossom)/);
    expect(watches("npx vitest run unit\nDB_PW=Tr33Blossom npx vitest --watch integration", project(), {})).toBeUndefined();
    expect(watches("NODE_OPTIONS='--max-old-space-size=4096 --no-warnings' TZ=UTC jest --watch", project(), {})?.instead).toBe("NODE_OPTIONS='--max-old-space-size=4096 --no-warnings' TZ=UTC npx jest");
    expect(watches("npx vitest \\\n  --watch\n", project(), {})?.says).toBe("npx vitest --watch");
  });
  it("refuses nothing where the shell computes a word on the way to another folder", () => {
    const dir = makeRepo({ "package.json": JSON.stringify({ name: "shop", scripts: { test: "vitest" } }), "src/a.ts": "" });
    expect(watches('npm --prefix .. test -- --watch="$WATCH"', join(dir, "src"), {})).toBeUndefined();
    expect(watches("npm --prefix .. test -- --watch", join(dir, "src"), {})).toEqual({ says: "vitest --watch" });
  });
  it("says what to do in words that a shell takes", () => {
    expect(neverEnds({ says: "jest --watch -t free at", instead: "npx jest -t 'free at'" })).toContain("--test 'npx jest -t '\\''free at'\\'''");
    expect(neverEnds({ says: "jest --watch" })).toContain("with --test or with gates.test in .tickmarkr/config.yaml");
  });
});
