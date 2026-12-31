#!/usr/bin/env node
// Copyright 2026 Ix Infrastructure Inc.

// Compatibility entry point. The runtime registry ships as one unit with the
// CLI; keep this source-checkout path for existing scripts and CI probes.
export * from "../runtime/skill-harnesses.mjs";

import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { main } from "../runtime/skill-harnesses.mjs";

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  main();
}
