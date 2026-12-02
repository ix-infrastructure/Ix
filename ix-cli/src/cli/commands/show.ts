// Copyright 2026 Ix Infrastructure Inc.

import type { Command } from "commander";
import { CliUsageError } from "../errors.js";
import { readOriginal } from "../runtime/store.js";

/**
 * `ix show <id>`: the exact output a tool printed, before the token runtime
 * shortened it. Every result the runtime replaces names its id, so the model
 * (or a person) is one command away from the original.
 */
export function registerShowCommand(program: Command): void {
  program
    .command("show <id>")
    .description("Print a tool output exactly as it was, before the Ix runtime shortened it")
    .addHelpText("after", `
The token runtime (ix hook runtime) replaces some tool results with shorter
ones: a stub for text already shown, a compacted test log or search. Each
replacement ends with "ix show <id>"; this prints the original, byte for byte.
Originals are kept in <IX_HOME>/runtime/out for 7 days. Needs no backend.`)
    .action((id: string) => {
      const text = readOriginal(id);
      if (text === undefined) {
        throw new CliUsageError(`No stored output ${id}`, "It is unknown or older than 7 days; run the original command again");
      }
      process.stdout.write(text.endsWith("\n") ? text : `${text}\n`);
    });
}
