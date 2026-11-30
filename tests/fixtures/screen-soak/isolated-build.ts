import { buildInto } from "../../helpers/built-cli.js";
import { makeTestTempDir } from "../../helpers/tmprepo.js";

let compiled: string | undefined;
/** Compile into a test-owned tree: the screen-soak files never depend on whether ROOT dist is current, and since
 * v2.29.0 T2 (SCOPE-2290 A3) no test writes ROOT dist at all. The build is the built-cli helper's own. */
export function isolatedBuild(): string {
  if (compiled) return compiled;
  const destination = makeTestTempDir("c6-production-build-");
  buildInto(destination);
  compiled = destination;
  return destination;
}
