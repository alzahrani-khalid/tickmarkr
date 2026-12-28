import { FAILURE_HEAD_BYTES } from "./host-fault.js";

/** Loaded by the configured Vitest process. Atomic snapshots expose live lifecycle records to
 * the supervisor; only onTestRunEnd emits the terminal record. This is a completeness protocol,
 * not authentication against the installed runner (which the gate already trusts). */
export function testReporterSource(capture?: { path: string; nonce: string; titles?: true; only?: string }): string {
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
  }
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
`}  onTestRunStart(specifications) {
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
      const failures = (module.result?.errors ?? []).map(e => 'FAIL ' + file + ': ' + e?.message);
      const walk = (tasks, path) => {
        for (const task of tasks) {
          const title = [...path, task.name];
          if (task.tasks) { walk(task.tasks, title); continue; }
          const state = task.result?.state;
          if (state === 'pass') { tests.passed++; passedTitles.push(title); }
          else if (state === 'fail') { tests.failed++; failures.push(...(task.result.errors ?? [{}]).map(e => 'FAIL ' + file + ' > ' + title.join(' ') + ': ' + e?.message)); }
          else tests.skipped++;
        }
      };
      walk(module.tasks ?? [], []);
      const status = module.result?.state === 'fail' || failures.length ? 'failed' : tests.passed ? 'passed' : 'skipped';
      const before = this.report.completed[file];
      if (before) this.report.duplicateCompletions.push(file);
      this.report.started[file] = Date.now();
      this.report.completed[file] = { at: Date.now(), status, failures, tests, passedTitles: [...(before?.passedTitles ?? []), ...passedTitles] };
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
    if (failed && !failures.length) failures.push('FAIL ' + file);
    const status = failed ? 'failed' : tests.passed + tests.failed === 0 ? 'skipped' : 'passed';
    const durationMs = module.diagnostic?.()?.duration;
    if (Number.isFinite(durationMs) && durationMs >= 0) {
      this.report.fileDurations[JSON.stringify([file, project])] = { file, project, durationMs, status, ...(failed ? { failed: true } : {}) };
    }
    const before = this.report.completed[file];
    if (before) this.report.duplicateCompletions.push(file);
    // A file that several projects run completes once for each. A title that passed in one of them stays.
    passedTitles?.unshift(...(before?.passedTitles ?? []));
    this.report.completed[file] = { at: Date.now(), status, failures, tests, recordedTests, ...(passedTitles ? { passedTitles } : {}), ...(evidence.length ? { evidence, failureHeads } : {}) };
    this.save();
  }
  onTestRunEnd(modules, errors, reason) {
    // A run somebody stopped ends with its own reason, and the files it never reached are missing, not failed.
    const failed = (reason !== undefined && reason !== 'passed') || errors.length > 0 || Object.values(this.report.completed).some(c => c.status === 'failed');
    // Collection failures can reach run end without a module start/end event. Keep their
    // identity as diagnostics, without inventing lifecycle records or changing the verdict.
    const loadErrors = modules.flatMap(module => module.errors().map(e => this.file(module) + ': ' + e.message));
    const suiteErrors = modules.reduce((count, module) => {
      for (const suite of module.children.allSuites?.() ?? []) count += suite.errors().length;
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
