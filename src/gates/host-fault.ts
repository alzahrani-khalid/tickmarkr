import { MODEL_PROBE_ERRORS } from "../adapters/types.js";

/** Queue row 586 (D-2187 add.651): one first-error observation per failed test body. */
export interface FailureHead { name: string; message: string; truncated?: true }
export const FAILURE_HEAD_BYTES = 256;

const NPM_CACHE_COMPONENT = /[/\\]_cacache(?:[/\\]|['"`\s]|$)/;

/** npm's permission diagnostic must identify a path inside its content-addressable cache. */
export const isNpmCacheAccessDenial = (line: string): boolean =>
  /^\s*(?:npm (?:error|ERR!)\s+)?(?:Error:\s+)?EACCES: permission denied, [^\r\n]*$/.test(line)
  && NPM_CACHE_COMPONENT.test(line);

/** npm can emit the code, syscall and path as separate fields in one diagnostic. */
export function splitNpmCacheAccessDenial(lines: readonly string[]): string | undefined {
  for (const [index, line] of lines.entries()) {
    const prefix = /^\s*(npm (?:error|ERR!))\s+code EACCES\s*$/.exec(line)?.[1];
    if (!prefix) continue;
    const next = lines[index + 1]?.trim() ?? "";
    const syscall = next.startsWith(prefix + " syscall ");
    const pathLine = (syscall ? lines[index + 2]?.trim() : next) ?? "";
    const pathKey = prefix + " path ";
    if (pathLine.startsWith(pathKey) && NPM_CACHE_COMPONENT.test(pathLine.slice(pathKey.length))) {
      return `${prefix} EACCES: permission denied, ${pathLine.slice(pathKey.length)}`;
    }
  }
}

export function hostFaultSignature(head: unknown): string | undefined {
  if (typeof head !== "object" || head === null || !("name" in head) || !("message" in head)) return;
  const { name, message } = head;
  if ((name !== "SystemError" && name !== "Error") || typeof message !== "string"
    || Buffer.byteLength(name) + Buffer.byteLength(message) > FAILURE_HEAD_BYTES || /[\r\n\u2028\u2029]/.test(message)) return;

  // A cut after an apparent terminal code cannot establish where that code ended.
  const truncated = "truncated" in head;
  if (truncated && head.truncated !== true) return;
  if (name === "Error" && isNpmCacheAccessDenial(message)) return "npm-cache:EACCES";
  if (name === "SystemError") {
    // Node can append the parenthesized libuv description and path after the code.
    const match = /^A system error occurred: (uv_[a-z][a-z0-9_]*) returned ([A-Z][A-Z0-9_]*)(?=$| \()/.exec(message);
    if (match && (!truncated || match[0] !== message)) return `system:${match[1]}:${match[2]}`;
    return;
  }
  const code = /^([A-Z]+): \S/.exec(message)?.[1] ?? (truncated ? undefined : /^spawn \S+ ([A-Z]+)$/.exec(message)?.[1]);
  if (MODEL_PROBE_ERRORS.some(errno => errno === code)) return `errno:${code}`;
}

export function hostFaultMajority(failedModules: ReadonlyArray<{
  tests?: { failed: number };
  failureHeads?: ReadonlyArray<FailureHead | null>;
}>): { signature: string; matchingTests: number; totalFailingTests: number } | undefined {
  const counts = new Map<string, number>();
  let totalFailingTests = 0;
  for (const { tests, failureHeads } of failedModules) {
    if (!tests || !Number.isSafeInteger(tests.failed) || tests.failed < 0) return;
    if (tests.failed === 0) {
      // A load or hook error with no failed bodies contributes one failure, with the head of its first error if there is one.
      totalFailingTests++;
      const signature = failureHeads?.length === 1 ? hostFaultSignature(failureHeads[0]) : undefined;
      if (signature) counts.set(signature, (counts.get(signature) ?? 0) + 1);
      continue;
    }
    totalFailingTests += tests.failed;
    if (!Array.isArray(failureHeads) || failureHeads.length > tests.failed) continue;
    for (const head of failureHeads) {
      const signature = hostFaultSignature(head);
      if (signature) counts.set(signature, (counts.get(signature) ?? 0) + 1);
    }
  }
  for (const [signature, matchingTests] of counts) {
    if (matchingTests > totalFailingTests / 2) return { signature, matchingTests, totalFailingTests };
  }
}
