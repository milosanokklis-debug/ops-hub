#!/usr/bin/env node
import { run } from "./cli.js";

run(process.argv.slice(2), {
  env: process.env,
  stdout: (s) => process.stdout.write(s + "\n"),
  stderr: (s) => process.stderr.write(s + "\n"),
}).then((code) => process.exit(code));
