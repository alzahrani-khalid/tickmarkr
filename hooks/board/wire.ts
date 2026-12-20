// R239, PORT-RULES R15: src/board/wire.ts is canonical and hooks/board/wire.ts is its byte-identical copy.
export type BoardCheck =
  | { ok: true; kind: "empty" }
  | { ok: true; kind: "snapshot"; recency: "absent" | "null" | "number" }
  | { ok: false; code: "not-object" | "version" | "empty-shape" }
  | { ok: false; code: "snapshot-field"; field: string };

type WireObject = Record<string, unknown>;
// A check returns the first failing schema path, or undefined on success.
type Check = (value: unknown, path: string) => string | undefined;
type FieldCheck = (value: unknown, path: string, parent: WireObject) => string | undefined;

const isRecord = (value: unknown): value is WireObject =>
  typeof value === "object" && value !== null && !Array.isArray(value);
const finite = (value: unknown): value is number => typeof value === "number" && Number.isFinite(value);
const matches = (predicate: (value: unknown) => boolean): Check =>
  (value, path) => predicate(value) ? undefined : path;
const str = matches(value => typeof value === "string");
const num = matches(finite);
const bool = matches(value => typeof value === "boolean");
const epoch = matches(value => finite(value) && Math.abs(value) <= 8640000000000);
const oneOf = (...allowed: unknown[]): Check => matches(value => allowed.includes(value));
const nullable = (check: Check): Check => (value, path) => value === null ? undefined : check(value, path);

const list = (check: Check): Check => (value, path) => {
  if (!Array.isArray(value)) return path;
  for (let index = 0; index < value.length; index++) {
    if (!(index in value)) continue;
    const failure = check(value[index], `${path}[${index}]`);
    if (failure !== undefined) return failure;
  }
  return undefined;
};

const shape = (required: Record<string, FieldCheck>, optional: Record<string, FieldCheck> = {}): Check => {
  const fields = [...Object.entries(required), ...Object.entries(optional)];
  return (value, path) => {
    if (!isRecord(value)) return path;
    for (const [key, check] of fields) {
      const field = path ? `${path}.${key}` : key;
      if (!Object.hasOwn(value, key)) {
        if (Object.hasOwn(required, key)) return field;
        continue;
      }
      const failure = check(value[key], field, value);
      if (failure !== undefined) return failure;
    }
    return undefined;
  };
};

const HALTED = shape({
  at: epoch,
  cause: oneOf("deliberate", "unrecorded"),
  signal: nullable(str),
  line: matches(value => typeof value === "number" && Number.isInteger(value) && value > 0),
});

const NEXT_SPEC = shape({
  kind: oneOf("spec"),
  name: matches(value => typeof value === "string" && /^v\d+\.\d+\.\d+-[^/]+\.spec\.md$/u.test(value)),
  atEpoch: epoch,
});

const HOST = shape({
  name: matches(value => typeof value === "string" && value.trim().length > 0),
  relation: oneOf("foreign", "unknown"),
  boundSec: matches(value => finite(value) && value > 0),
});

const strs = list(str);
const PART = shape({ text: str, tone: oneOf("pass", "fail", "wait", "open") }, { reason: str, since: num });
// queue row 398 (D-2187 add.24): a task row may read blocked, behind a failed or parked task
const TASK = shape({
  id: str, title: str, state: oneOf("pending", "worker", "waiting", "gates", "parked", "done", "failed", "blocked"),
  attempt: num, dispatched: bool, budget: num, launches: num,
  gates: matches(value => isRecord(value) && Object.values(value).every(mark => mark === "pass" || mark === "fail")),
  note: str, deps: strs, blocks: strs, worker: str, judge: str, reviewer: str, suiteWaiting: bool, now: str,
  nowSince: nullable(num), history: list(shape({ att: num, start: str, parts: list(PART) })),
  startEpoch: nullable(num), endEpoch: nullable(num), startedAt: str, endedAt: str,
  tokens: nullable(shape({ input: num, output: num, cacheRead: num })),
});
const RELEASE = shape({
  version: str, dir: str, ciRun: nullable(str), mirror: nullable(str), status: str, conclusion: str, polledAt: str,
  stages: list(shape({ name: str, state: oneOf("pending", "running", "done", "failed"), detail: str })),
});
// queue row 393 (D-2187 add.16): supersededBy is optional, so a pane over an older CLI still draws; absent reads as null
const SNAPSHOT = shape({
  version: oneOf(1), runId: str, alive: nullable(bool), pid: nullable(num), elapsedMin: num,
  ended: nullable(shape({
    done: strs, failed: strs, human: strs, blocked: strs, pending: strs, tipVerify: nullable(str), owed: nullable(num),
  })),
  tasks: list(TASK),
  needsYou: list(shape({ task: str, kind: str, reason: str, since: num, blocks: strs, cmd: str }, {
    offers: list(shape({ verb: oneOf("approve", "waive", "uphold", "recheck"), command: str })),
    noDecision: str,
  })),
  approvalWindow: nullable(shape({ closesAt: num, parked: strs })),
  // queue row 398 (D-2187 add.24): cannotFinish is optional, so a snapshot from an older CLI still draws
  eta: nullable(shape({ cleanMin: num, oneRepairMin: num, criticalPath: strs, stoppedBy: strs }, { cannotFinish: bool })),
  atEpoch: num, startEpoch: nullable(num), endEpoch: nullable(num), readAt: str, release: nullable(RELEASE),
  spec: nullable(str),
  // queue row 398 (D-2187 add.24): exclusions is optional, sent only while a channel stands excluded run-wide; absent
  // reads as none, so a snapshot from an older CLI still draws
}, {
  supersededBy: nullable(str),
  exclusions: list(shape({ channel: str, cause: str, line: num })),
  lastEventEpoch: nullable(epoch),
  halted: (value, path, snapshot) => {
    const field = HALTED(value, path);
    if (field !== undefined) return field;
    const halt = value as WireObject;
    if (Reflect.ownKeys(halt).length !== 4 || snapshot.ended !== null || snapshot.alive === true
      || !Object.hasOwn(snapshot, "lastEventEpoch") || halt.at !== snapshot.lastEventEpoch) return path;
    return undefined;
  },
  host: (value, path, snapshot) => {
    const field = HOST(value, path);
    if (field !== undefined) return field;
    if (Reflect.ownKeys(value as WireObject).length !== 3 || snapshot.alive !== null
      || Object.hasOwn(snapshot, "halted")) return path;
    return undefined;
  },
  next: (value, path, snapshot) => {
    if (value === null) return undefined;
    const field = NEXT_SPEC(value, path);
    if (field !== undefined) return field;
    const cutoff = snapshot.ended !== null ? snapshot.endEpoch
      : snapshot.alive === false && isRecord(snapshot.halted) ? snapshot.halted.at : null;
    if (Reflect.ownKeys(value as WireObject).length !== 3 || !finite(cutoff) || snapshot.supersededBy) return path;
    return undefined;
  },
  from: oneOf("local", "remote"),
  cli: matches(value => typeof value === "string" && value.trim().length > 0),
  roots: shape({
    problems: list(shape({
      root: str,
      state: oneOf("holds no run", "not found", "not a directory", "cannot be read", "matches nothing"),
    })),
    from: oneOf("configured", "session"),
  }),
});

/** The closed code table in R15, in first-failure order. */
export function checkBoard(value: unknown): BoardCheck {
  try {
    if (!isRecord(value)) return { ok: false, code: "not-object" };
    if (!Object.hasOwn(value, "version") || value.version !== 1) return { ok: false, code: "version" };
    if (Object.hasOwn(value, "empty")) {
      return Reflect.ownKeys(value).length === 2 && typeof value.empty === "string"
        ? { ok: true, kind: "empty" }
        : { ok: false, code: "empty-shape" };
    }
    const field = SNAPSHOT(value, "");
    if (field !== undefined) return { ok: false, code: "snapshot-field", field };
    const recency = !Object.hasOwn(value, "lastEventEpoch") ? "absent" : value.lastEventEpoch === null ? "null" : "number";
    return { ok: true, kind: "snapshot", recency };
  } catch {
    // Non-wire objects can throw during inspection (for example, a revoked proxy).
    return { ok: false, code: "not-object" };
  }
}
