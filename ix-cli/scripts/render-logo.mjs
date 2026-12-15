#!/usr/bin/env node
// Copyright 2026 Ix Infrastructure Inc.

// Compatibility entry point for source-checkout imports and CLI invocations.
// The renderer itself lives under runtime/ so release packages can ship the
// entire CLI runtime as one relocatable directory.
export * from "../runtime/render-logo.mjs";

import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { main } from "../runtime/render-logo.mjs";

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main();
}
