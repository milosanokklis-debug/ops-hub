#!/usr/bin/env node
import { run } from "./cli.js";

// Do not call process.exit() after writing: on a pipe it drops output that is still buffered (cut at 64 KiB).
// Set the exit code and let the event loop drain stdout and stderr.
run(process.argv.slice(2), {
  env: process.env,
  stdin: process.stdin,
  stdout: (s) => process.stdout.write(s + "\n"),
  stderr: (s) => process.stderr.write(s + "\n"),
}).then(
  (code) => {
    process.exitCode = code;
  },
  (e) => {
    process.stderr.write(`ops-hub: ${e instanceof Error ? e.message : String(e)}\n`);
    process.exitCode = 1;
  },
);
