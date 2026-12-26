import { userInfo } from "node:os";

/**
 * Who a recorded decision names when --by is absent: the operating system's user. When that lookup fails
 * (a directory-service outage), $USER, then the numeric uid. The raw system error never reaches the operator.
 */
export function currentActor(env: NodeJS.ProcessEnv = process.env): string {
  try { return userInfo().username; }
  catch { /* The account database is unavailable; fall back to an attributable name. */ }
  const user = env.USER?.trim();
  // The name is printed in receipts, so one that could forge or restyle a line is not used.
  if (user && !/\p{C}|[\u2028\u2029]/u.test(user)) return user;
  const uid = process.getuid?.();
  if (uid === undefined) throw new Error("the current user is unavailable — name yourself with --by <who>");
  return `uid ${uid}`;
}
