#!/usr/bin/env node
import { runCli } from "./main.ts";

const exitCode = await runCli(process.argv);

if (exitCode !== 0) {
  process.exitCode = exitCode;
}
