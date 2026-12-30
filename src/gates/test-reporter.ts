import { MODEL_PROBE_ERRORS } from "../adapters/types.js";
import { FAILURE_HEAD_BYTES } from "./host-fault.js";

/** A file that did not load for one of these says nothing about the work. The names of system errors stand apart from a path that holds one. */
const MACHINE_ERROR = new RegExp(String.raw`\[vitest-(?:worker|pool|pool-runner|api)\]|\[birpc\]|Worker exited unexpectedly|out of memory|(?:^|\s)(?:${MODEL_PROBE_ERRORS.join("|")})(?=:|\s|$)`, "i");

/** Loaded by the configured Vitest process. Atomic snapshots expose live lifecycle records to
 * the supervisor; only onTestRunEnd emits the terminal record. This is a completeness protocol,
 * not authentication against the installed runner (which the gate already trusts). */
export function testReporterSource(capture?: { path: string; nonce: string; titles?: true; only?: string; /** Each test with its state, for a launch of a few files. */ every?: true }): string {
  // A capture binds its destination in the reporter passed to the parent CLI. No timing sink
  // is exported to the tests or to a nested runner they launch.
  return String.raw`
import { writeFileSync, renameSync, realpathSync } from 'node:fs';
import { relative, sep } from 'node:path';
export default class TickmarkrReporter {
  constructor() {
    this.report = { nonce: ${capture ? JSON.stringify(capture.nonce) : "process.env.TICKMARKR_TEST_NONCE"}, requested: [], started: {}, completed: {}, duplicateCompletions: [], fileDurations: {} };
    this.path = ${capture ? JSON.stringify(capture.path) : "process.env.TICKMARKR_TEST_REPORT"};
    this.cwd = realpathSync(process.cwd());
${capture?.every ? "    this.report.cwd = this.cwd; this.report.every = [];\n" : ""}  }
  // Every enclosing suite and the test, kept apart: joined, a title that merely ends in another one looks like it.
  titlePath(test) {
    const names = [];
    for (let task = test; task && task.type !== 'module'; task = task.parent) names.unshift(task.name);
    return names;
  }
  file(module) { return relative(this.cwd, module.moduleId).split(sep).join('/'); }
  failureHead(error) {
    if (typeof error?.name !== 'string' || typeof error.message !== 'string') return null;
    // Buffer.write only copies complete UTF-8 characters that fit in the shared byte budget.
    const bytes = Buffer.alloc(${FAILURE_HEAD_BYTES});
    const nameEnd = bytes.write(error.name);
    const firstLine = error.message.slice(0, bytes.length + 1).split(/[\r\n\u2028\u2029]/, 1)[0];
    const length = bytes.write(firstLine, nameEnd);
    return { name: bytes.toString('utf8', 0, nameEnd), message: bytes.toString('utf8', nameEnd, nameEnd + length),
      ...(length < Buffer.byteLength(firstLine) ? { truncated: true } : {}) };
  }
  // Bounded assertion evidence, kept BESIDE the failure fingerprint and never inside it: the
  // fingerprint is the failure's identity (the repeated-failure cap compares it), the evidence is
  // what the runner knew and the message elided. ONE 4096-byte budget per failed test, shared by
  // all of its errors (expect.soft yields several); never invented.
  evidence(test, errors) {
    const parts = [];
    for (const e of errors) {
      if (e && typeof e.diff === 'string' && e.diff) parts.push(e.diff);
      else for (const k of ['actual', 'expected']) if (e && e[k] !== undefined && e[k] !== null) parts.push(k + ': ' + (typeof e[k] === 'string' ? e[k] : JSON.stringify(e[k])));
      if (e && typeof e.stack === 'string' && e.stack) parts.push(e.stack.split('\n').slice(0, 8).join('\n'));
    }
    if (!parts.length) return { test, text: '', unavailable: true };
    const full = parts.join('\n').replace(/\x1b\[[0-9;]*m/g, '');
    if (Buffer.byteLength(full) <= 4096) return { test, text: full };
    let text = full.slice(0, 4096);
    while (Buffer.byteLength(text) > 4096) text = text.slice(0, -1);
    return { test, text, truncated: true };
  }
  save() {
    writeFileSync(this.path + '.tmp', JSON.stringify(this.report));
    renameSync(this.path + '.tmp', this.path);
  }
${capture?.only === undefined ? "" : String.raw`  // This launch may run one file, once, in this checkout. The runner says what it selected before it starts any of it,
  // whatever filter, configuration, project or package chose it, and names each file again before loading it. One too
  // old to say so is stopped as well.
  onInit(vitest) { if (!(Number.parseInt(vitest?.version, 10) >= 3)) process.exit(1); }
  bound(modules) { if (modules.length !== 1 || modules[0].moduleId !== ${JSON.stringify(capture.only)}) process.exit(1); }
  onTestModuleQueued(module) { this.bound([module]); }
`}  // What failed outside a test: the file did not load, or a hook of it or of one of its suites failed.
  // Each error is a failure of its own: a suite can fail before its tests and once more after them.
  outside(module, project, file) {
    const failed = (title, errors) => errors.filter(e => !this.machine(e)).map(e => ({ project, file, title, messages: [String(e?.message)] }));
    const suites = [...(module.children.allSuites?.() ?? [])];
    return [...failed('', this.errorsOf(module)), ...suites.flatMap(suite => failed(suite.fullName, this.errorsOf(suite)))];
  }
  errorsOf(node) { return node.errors?.() ?? []; }
  machine(error) { return ${MACHINE_ERROR}.test(String(error?.message)); }
  onTestRunStart(specifications) {
    this.report.requested = specifications.map(s => this.file(s));
    ${capture?.only === undefined ? "" : "this.bound(specifications);"}
    // The files-only CLI listing has no scheduling information. These are the resolved
    // specifications the pool will consume, including per-file pool overrides.
    this.report.scheduling = Object.fromEntries(specifications.filter(s => s.project?.config && typeof s.pool === 'string')
      .map(s => [this.file(s), { pool: s.pool, singleFork: s.project.config.poolOptions?.forks?.singleFork === true }]));
    this.save();
  }
${capture?.titles ? String.raw`  // Vitest before 3 calls this one and none of the others: every file with its tests, when the run is over.
  onFinished(files = [], errors = []) {
    if (this.report.scheduling) return;
    for (const module of files) {
      const file = relative(this.cwd, realpathSync(module.filepath)).split(sep).join('/');
      const tests = { passed: 0, failed: 0, skipped: 0 };
      const passedTitles = [];
      const recordedTests = [];
      const failures = (module.result?.errors ?? []).map(e => 'FAIL ' + file + ': ' + e?.message);
      const walk = (tasks, path) => {
        for (const task of tasks) {
          const title = [...path, task.name];
          if (task.tasks) { walk(task.tasks, title); continue; }
          const state = task.result?.state;
          this.report.every?.push({ project: task.projectName ?? '', file, path: title, state: state === 'pass' ? 'passed' : state === 'fail' ? 'failed' : 'skipped', ...(state === 'fail' ? { said: String(task.result.errors?.[0]?.message ?? '') } : {}) });
          if (state === 'pass') { tests.passed++; passedTitles.push(title); }
          else if (state === 'fail') { tests.failed++; recordedTests.push({ project: '', file, title: title.join(' > '), messages: (task.result.errors ?? []).map(e => String(e?.message)) }); failures.push(...(task.result.errors ?? [{}]).map(e => 'FAIL ' + file + ' > ' + title.join(' ') + ': ' + e?.message)); }
          else tests.skipped++;
        }
      };
      walk(module.tasks ?? [], []);
      const status = module.result?.state === 'fail' || failures.length ? 'failed' : tests.passed ? 'passed' : 'skipped';
      const before = this.report.completed[file];
      if (before) this.report.duplicateCompletions.push(file);
      this.report.started[file] = Date.now();
      this.report.completed[file] = { at: Date.now(), status, failures, tests, recordedTests: [...(before?.recordedTests ?? []), ...recordedTests], passedTitles: [...(before?.passedTitles ?? []), ...passedTitles] };
    }
    const failed = errors.length > 0 || Object.values(this.report.completed).some(c => c.status === 'failed');
    this.report.certificate = { at: Date.now(), exitCode: failed ? 1 : 0, errors: errors.length, diagnostics: errors.map(e => [e?.name, e?.message].filter(Boolean).join(': ')) };
    this.save();
  }
` : ""}  onTestModuleStart(module) {
    this.report.started[this.file(module)] = Date.now();
    this.save();
  }
  onTestModuleEnd(module) {
    const file = this.file(module);
    const project = module.project?.name ?? '';
    const failed = module.state() === 'failed';
    const failures = [];
    const evidence = [];
    const failureHeads = [];
    const recordedTests = [];
    // R41: count test bodies by their own state so a module whose every test was skipped (a
    // describe.skipIf gate) is recorded as SKIPPED — present in the lifecycle, but never as
    // executed test-body success. 'passed'/'failed' executed; anything else did not run.
    const tests = { passed: 0, failed: 0, skipped: 0 };
    // Only a launch that names its tests asks for their titles; a full run would repeat thousands on every save.
    const passedTitles = ${capture?.titles ? "[]" : "undefined"};
    for (const test of module.children.allTests()) {
      const state = test.result().state;
      this.report.every?.push({ project, file, path: this.titlePath(test), state: state === 'passed' || state === 'failed' ? state : 'skipped', ...(state === 'failed' ? { said: String(test.result().errors?.[0]?.message ?? '') } : {}) });
      if (state === 'failed') {
        tests.failed++;
        if (failed) {
          const errors = test.result().errors || [];
          const name = file + ' > ' + test.fullName;
          recordedTests.push({ project, file, title: test.fullName, messages: errors.map(e => e?.message) });
          failureHeads.push(this.failureHead(errors[0]));
          evidence.push(this.evidence(name, errors));
          failures.push(...(errors.length ? errors.map(e => 'FAIL ' + file + ' > ' + test.fullName + ': ' + e?.message) : ['FAIL ' + file + ' > ' + test.fullName]));
        }
      } else if (state === 'passed') { tests.passed++; passedTitles?.push(this.titlePath(test)); }
      else tests.skipped++;
    }
    const outside = failed ? this.outside(module, project, file) : [];
    for (const { title, messages } of outside) failures.push(...messages.map(message => 'FAIL ' + file + (title && ' > ' + title) + ': ' + message));
    if (outside.length && !tests.failed) failureHeads.push(this.failureHead(this.errorsOf(module)[0]));
    // Nothing failed but what the machine did to the file.
    const machine = failed && !failures.length
      ? [module, ...(module.children.allSuites?.() ?? [])].flatMap(node => this.errorsOf(node)).find(e => this.machine(e)) : undefined;
    if (failed && !failures.length && !machine) failures.push('FAIL ' + file);
    const status = failed ? 'failed' : tests.passed + tests.failed === 0 ? 'skipped' : 'passed';
    const durationMs = module.diagnostic?.()?.duration;
    if (Number.isFinite(durationMs) && durationMs >= 0) {
      this.report.fileDurations[JSON.stringify([file, project])] = { file, project, durationMs, status, ...(failed ? { failed: true } : {}) };
    }
    const before = this.report.completed[file];
    if (before) this.report.duplicateCompletions.push(file);
    // A file that several projects run completes once for each. A title that passed in one of them stays.
    passedTitles?.unshift(...(before?.passedTitles ?? []));
    this.report.completed[file] = { at: Date.now(), status, failures, tests, recordedTests, ...(passedTitles ? { passedTitles } : {}), ...(evidence.length ? { evidence, failureHeads } : outside.length ? { failureHeads } : {}), ...(outside.length ? { outside } : {}), ...(machine ? { machine: String(machine.message).split('\n', 1)[0] } : {}) };
    this.save();
  }
  onTestRunEnd(modules, errors, reason) {
    // Vitest 3 says neither that a file it could not load started nor that it ended; later versions say both.
    for (const module of modules) {
      const file = this.file(module);
      if (file in this.report.started || file in this.report.completed || module.state() !== 'failed' || !this.errorsOf(module).length) continue;
      this.onTestModuleStart(module);
      this.onTestModuleEnd(module);
    }
    // A run somebody stopped ends with its own reason, and the files it never reached are missing, not failed.
    const failed = (reason !== undefined && reason !== 'passed') || errors.length > 0 || Object.values(this.report.completed).some(c => c.status === 'failed');
    // The same errors once more as diagnostics, with those of files that have no record of their own.
    const loadErrors = modules.flatMap(module => this.errorsOf(module).map(e => this.file(module) + ': ' + e.message));
    const suiteErrors = modules.reduce((count, module) => {
      for (const suite of module.children.allSuites?.() ?? []) count += this.errorsOf(suite).length;
      return count;
    }, 0);
    this.report.certificate = { at: Date.now(), exitCode: failed ? 1 : 0,
      errors: errors.length + loadErrors.length,
      suiteErrors, ...(reason === 'interrupted' ? { interrupted: true } : {}),
      diagnostics: [...loadErrors, ...errors.map(e => [e.testPath, e.name, e.message].filter(Boolean).join(': '))] };
    this.save();
  }
}
`;
}

export const TEST_REPORTER_SOURCE = testReporterSource();
