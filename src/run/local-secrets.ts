import { readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { givenLocalFiles, type Git, SETTINGS, settingsFilesOf } from "./local-files.js";
import { MASK, SECRET_NAME } from "./redact.js";

/**
 * v2.60.0: a check runs with the `.env` of the main checkout, so it can print what is in there. What it prints is kept, shown to a worker
 * and sent to a reviewer. The secrets are taken out before anybody reads it, at the base and on the branch alike. The name of the setting
 * stands in the place of each, so that two errors which differ in nothing else stay two.
 */
export interface Secret { value: string; mask: string }
const KEYS = /(?:^|\/)[^/]*(?:secret|credential|service[-_]?account|\.npmrc|\.netrc|\.pem|\.key|\.p8)[^/]*$/i, MAX_BYTES = 1024 * 1024;
/** What `.worktreeinclude` names can be data as well, such as a list of ids. In these files only a setting with the name of a secret holds one. */
const CONFIG = /(?:^|\/)(?:[^/]*\.(?:jsonc?|ya?ml|toml|ini|conf|cfg|properties|local|env)|[^/.]+)$/i;
/** `postgres`, `3600`, `127.0.0.1:80`, `/Users/me/key`, `auth.example.com`, `$OTHER`: ordinary words, without which nobody can read the output. */
const ORDINARY = /^(?:[a-z]{1,15}|[\d.,:_-]+|\$\{?\w+\}?|(?:\.{0,2}|~)\/.*|localhost(?::\d+)?(?:\/.*)?|(?:[a-z0-9-]{1,30}\.)+[a-z]{2,}(?::\d+)?(?:\/.*)?|[^@\s]+@[a-z0-9.-]+\.[a-z]{2,})$/i;
/** Behind such a name stands the secret itself. Fewer values are ordinary there: `abc123.XyZ987` is no host. */
const ITSELF = /(?:PASSWORD|PASSWD|PASSPHRASE|SECRET|TOKEN|(?:API|PRIVATE|ACCESS|SECRET)[_-]?KEY|(?:^|_)PASS|_PWD)$/i;
const PLAIN = /^(?:[A-Za-z]?[a-z]{1,14}|[A-Z]{1,15}|\d{1,7}|\$\{?\w+\}?|(?:\.{0,2}|~)\/(?:[\w.-]+\/)*[\w-]+\.[a-z]{2,5})$/;
const long = (value: string): boolean => value.length >= 8 || (value.length >= 6 && ((/\d/.test(value) && /[a-z]/i.test(value)) || /[a-z].*[A-Z]/.test(value)));
/** A key as a service makes one: long, and of letters and digits in no order. */
const made = (piece: string): boolean => /^[\w-]{20,}$/.test(piece) && /\d/.test(piece) && ((/[a-z]/.test(piece) && /[A-Z]/.test(piece)) || /^[0-9a-f]+$/i.test(piece));
const unescaped = (text: string): string => { try { return decodeURIComponent(text); } catch { return text; } };

function secretsOfSetting(name: string, value: string): string[] {
  const address = /^[a-z][a-z0-9+.-]*:\/\/(?:[^/\s:@]*:([^\s@]+)@)?/i.exec(value), pieces = value.split(/[^\w-]+/).filter(made);
  // A program takes the password out of an address, and can print it alone.
  if (address) return [...(address[1] ? [address[1], unescaped(address[1])].filter((one) => !PLAIN.test(one)) : []), ...pieces];
  if (!SECRET_NAME.test(name) || (ITSELF.test(name) ? PLAIN : ORDINARY).test(value)) return pieces;
  // A key in PEM can be printed line by line. Its first and last lines are the same in every key.
  return [value, ...value.split(/\\n|\n/).filter((line) => line.length >= 20)].filter((one) => !/^["'`]?-+(?:BEGIN|END) [^-]*-+["'`]?$/.test(one));
}
/** Each text in a file of JSON, with its name. */
const inObject = (value: unknown, name: string): [string, string][] => typeof value === "string" ? [[name, value]]
  : value && typeof value === "object" ? Object.entries(value).flatMap(([key, one]) => inObject(one, Array.isArray(value) ? name : key)) : [];
const LOOSE = /^[A-Za-z0-9+/]{40,}={0,2}$/;
function settingsOf(text: string, known: boolean): [string, string][] {
  const key = known || /-----BEGIN [A-Z ]*KEY/.test(text);
  try { const whole: unknown = JSON.parse(text); if (whole && typeof whole === "object") return inObject(whole, ""); } catch { /* it is of another form */ }
  return text.split(/\r?\n/).flatMap((line): [string, string][] => {
    // A line of a key in PEM, .npmrc's `//registry.npmjs.org/:_authToken=...`, and .netrc.
    if (LOOSE.test(line.trim())) return key ? [["PRIVATE_KEY", line.trim()]] : [];
    const [, npm, theirs] = /^\s*(?:\/\/\S+:)?(_authToken|_password|_auth)\s*=\s*"?([^\s"]+)/.exec(line) ?? [], login = /^\s*(?:machine\s+\S+\s+)?(?:login\s+\S+\s+)?password\s+(\S+)/.exec(line)?.[1];
    if (npm || login) return [[npm ? "TOKEN" : "PASSWORD", (theirs ?? login)!]];
    const [, name, rest] = /^\s*(?:export\s+)?["']?([A-Za-z_][\w.-]*)["']?\s*[=:]\s*(.+?)\s*,?\s*$/.exec(line) ?? [];
    if (!name || !rest) return [];
    const quoted = /^(['"`])(.*)\1(?:\s*#.*)?$/.exec(rest)?.[2];
    // Some readers take a `#` within a value for the start of a comment, and others do not.
    return [...new Set(quoted !== undefined ? [quoted] : [rest.replace(/\s+#.*$/, ""), rest.replace(/\s*#.*$/, "")])].map((value) => [name, value]);
  });
}

/** The secrets in the text of such a file, each with the name of its setting. In one that is not known to hold any, a long value alone is none. */
const namedIn = (text: string, known = true): [string, string][] => settingsOf(text, known).filter(([name, value]) => known || SECRET_NAME.test(name) || /^[a-z][a-z0-9+.-]*:\/\/[^/\s:@]*:[^\s@]+@/i.test(value)).flatMap(([name, value]) => secretsOfSetting(name, value).filter(long).map((secret): [string, string] => [name, secret]));
export const secretsInFile = (text: string): string[] => [...new Set(namedIn(text).map(([, secret]) => secret))].sort((a, b) => b.length - a.length);

const read = new Map<string, { stamp: string; named: [string, string][] }>();
/** Those of these files in a folder. A file is read again when it changed. */
const namedOf = (dir: string, files: readonly string[]): [string, string][] => files.flatMap((path) => {
  const known = SETTINGS.test(path) || KEYS.test(path), at = join(dir, path);
  if (!known && !CONFIG.test(path)) return [];
  try {
    const about = statSync(at), { size, mtimeMs, ctimeMs, ino } = about, stamp = [size, mtimeMs, ctimeMs, ino].join(" "), before = read.get(at);
    if (size > MAX_BYTES || !about.isFile()) return [];
    if (before?.stamp === stamp) return before.named;
    const text = readFileSync(at, "utf8"), named = text.includes("\0") ? [] : namedIn(text, known);
    if (read.size > 5_000) read.clear();
    read.set(at, { stamp, named });
    return named;
  } catch { return []; } // it is gone
});
const lists = new Map<string, { at: number; files: string[] }>();
function localOf(dir: string, git: Git): string[] {
  const before = lists.get(dir), now = Date.now();
  if (before && now - before.at < 2_000) return before.files;
  const files = settingsFilesOf(dir, git);
  if (lists.size > 200) lists.clear();
  lists.set(dir, { at: now, files });
  return files;
}
/** Letters alone: where outputs are compared, one number is as good as another. */
const letters = (n: number): string => [...n.toString(26)].map((digit) => String.fromCharCode(97 + parseInt(digit, 26))).join("");
/** Those of the copies in a worktree and of the same files where they come from, the longest first. */
export function secretsOf(dir: string, git: Git): Secret[] {
  const { from, files } = givenLocalFiles(dir), theirs = [...new Set([...localOf(from ?? dir, git), ...files])].sort(), masks = new Map<string, string>(), used = new Map<string, number>();
  // The copy can be another one by now, and a check may have printed what it held before. A task can also have moved it, so that it is none any more.
  for (const [name, value] of [...namedOf(from ?? dir, theirs), ...(from === undefined ? [] : namedOf(dir, files))]) {
    if (masks.has(value)) continue;
    const shown = `${MASK.slice(0, -1)}-${name.replace(/\d/g, "_").replace(/[^\w.]/g, "_").slice(0, 60) || "SECRET"}`, times = used.get(shown) ?? 0;
    used.set(shown, times + 1);
    masks.set(value, `${shown}${times ? `-${letters(times)}` : ""}]`);
  }
  return [...masks].map(([value, mask]) => ({ value, mask })).sort((a, b) => b.value.length - a.value.length);
}
/** Those that can stand in one line of a commit. */
export const secretsAt = (from: string, files: readonly string[]): string[] => [...new Set(namedOf(from, files).map(([, secret]) => secret).filter((secret) => !secret.includes("\n")))];

/** As it stands in the file, and as JSON writes it. */
export const formsOf = (secret: string): string[] => [...new Set([JSON.stringify(secret).slice(1, -1), secret])];
export function withoutSecretsOf(text: string, secrets: readonly Secret[]): string {
  let shown = text;
  // A short secret can stand in the name behind which a longer one was found, so the names come last.
  for (const [i, { value }] of secrets.entries()) for (const form of formsOf(value)) shown = shown.replaceAll(form, `\uE000${i}\uE001`);
  return shown === text ? text : shown.replace(/\uE000(\d+)\uE001/g, (all, i: string) => secrets[Number(i)]?.mask ?? all);
}
/** What a command printed, without the secrets of the checkout it ran in. */
export function hidden<T extends { stdout: string; stderr: string }>(result: T, dir: string, git: Git): T {
  const secrets = secretsOf(dir, git);
  return secrets.length ? { ...result, stdout: withoutSecretsOf(result.stdout, secrets), stderr: withoutSecretsOf(result.stderr, secrets) } : result;
}
/** The report that a runner wrote for tickmarkr is kept beside the result. */
export function hideIn(path: string, dir: string, git: Git): void {
  const secrets = secretsOf(dir, git);
  if (!secrets.length) return;
  try { const text = readFileSync(path, "utf8"), shown = withoutSecretsOf(text, secrets); if (shown !== text) writeFileSync(path, shown); } catch { /* it wrote none */ }
}
/** The same as a script would set them, for what counts how much was taken out (classifyGateOutput). */
export const asSettings = (secrets: readonly Secret[]): string[] => secrets.flatMap(({ value }, i) => value.split("'").filter((part) => part.length >= 6 && part.length <= 2_000).map((part) => `CHECKOUT_SECRET_${i}='${part}'`));
