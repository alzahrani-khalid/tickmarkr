#!/usr/bin/env node
// Opt-in only. No global shell edits, process discovery, or changes to Pi Roam.
import { spawn } from "node:child_process";
import { isAbsolute } from "node:path";
import { fileURLToPath } from "node:url";

const [command, executable, ...args] = process.argv.slice(2);
if (command === "--launch") {
  if (!executable || !isAbsolute(executable)) {
    console.error("Usage: tickmarkr-pi-roam --launch /absolute/path/to/Pi-Roam [args...]");
    process.exitCode = 2;
  } else {
    const child = spawn(executable, args, {
      env: { ...process.env, TICKMARKR_PI_ROAM: "1" }, stdio: "inherit", shell: false,
    });
    const forward = (signal) => { if (child.exitCode === null && !child.signalCode) child.kill(signal); };
    for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"]) process.on(signal, forward);
    child.once("error", error => { console.error(error.message); process.exitCode = 1; });
    child.once("close", (code, signal) => {
      for (const name of ["SIGINT", "SIGTERM", "SIGHUP"]) process.off(name, forward);
      if (signal) process.kill(process.pid, signal);
      else process.exitCode = code === 0 ? 0 : (code && code > 0 ? code : 1);
    });
  }
} else if (command === "--plugin") {
  // The folder of the plugin that ships with this version, for `pi-roam plugin install`.
  console.log(fileURLToPath(new URL("./panel", import.meta.url)));
} else {
  // Mark this invocation even when connecting to an already running server.
  process.env.TICKMARKR_PI_ROAM = "1";
  const entry = new URL("../../dist/cli/index.js", import.meta.url);
  process.argv[1] = fileURLToPath(entry);
  await import(entry.href);
}
