import { parseArgs } from "node:util";
import { cleanRepository } from "../../run/clean.js";
import { parseRunId, visibleControls } from "../../run/journal.js";

export async function clean(argv: string[], cwd = process.cwd()) {
  const { values, tokens } = parseArgs({
    args: argv, strict: true, allowPositionals: false, tokens: true,
    options: {
      apply: { type: "boolean" }, json: { type: "boolean" }, run: { type: "string" },
      "archive-staged": { type: "boolean" }, "logs-older-than": { type: "string" },
      "sessions-older-than": { type: "string" },
    },
  });
  const options = tokens.flatMap(token => token.kind === "option" ? [token.name] : []);
  if (new Set(options).size !== options.length) throw new Error("each option can be supplied only once");
  const days = (option: "logs-older-than" | "sessions-older-than") => {
    const age = values[option];
    if (age === undefined) return undefined;
    if (!/^[1-9]\d*$/.test(age) || !Number.isSafeInteger(Number(age) * 86_400_000)) {
      throw new Error(`--${option} requires a positive whole number of days`);
    }
    return Number(age);
  };
  const result = await cleanRepository(cwd, {
    apply: values.apply, archiveStaged: values["archive-staged"],
    logDays: days("logs-older-than"), sessionDays: days("sessions-older-than"),
    run: values.run === undefined ? undefined : parseRunId(values.run),
  });
  const code = result.items.some(i => i.error) ? 1 : 0;
  if (values.json) return { out: JSON.stringify(result), code };
  const out = [
    result.blocked ? "Repository in use or ownership unverified. All files kept."
      : `${result.apply ? "Cleanup" : "Preview only"} — ${result.reclaimableBytes} bytes estimated reclaimable before cleanup`,
    ...result.items.map(i => [
      i.error ? "failed" : i.removed ? (i.action === "compress" ? "compressed" : "removed") : i.action,
      i.bytes + " bytes", i.path, i.error ?? i.reason, ...i.refs ?? [],
    ].filter((value): value is string => !!value).map(visibleControls).join("  ")),
    ...(!result.apply && result.items.some(i => i.action !== "keep") ? ["Repeat with --apply to perform the listed actions."] : []),
  ].join("\n");
  return { out, code };
}
