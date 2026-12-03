// Copyright 2026 Ix Infrastructure Inc.

import type { Command } from "commander";

interface InstallCommandOptions {
  dryRun: boolean;
  force: boolean;
  json: boolean;
  yes: boolean;
}

export function registerInstallCommand(program: Command): void {
  program
    .command("install")
    .description("Install the Ix skill into this machine's agent harnesses (a menu on a terminal)")
    .argument(
      "[harness-ids...]",
      "Only these harnesses (the ids `bash scripts/install-skill.sh --help` lists)",
    )
    .option("--dry-run", "Show what would be written, write nothing", false)
    .option("--force", "Overwrite a same-name skill that is not the Ix skill", false)
    .option(
      "--json",
      "Print the installer's per-host JSON report on stdout (prompts stay on stderr)",
      false,
    )
    .option("-y, --yes", "Skip the menu and apply now (needed off a terminal)", false)
    .addHelpText(
      "after",
      [
        "",
        "On a terminal this opens a menu: which harnesses, dry run or apply, and whether",
        "to overwrite a foreign skill named ix. The options above pre-fill it. Nothing is",
        "written until you confirm. Off a terminal there is no menu: --dry-run and --yes",
        "run bash scripts/install-skill.sh with the same options, and anything else",
        "prints a hint and writes nothing.",
        "",
        "Needs an Ix source checkout (the skill and its installer ship with the repo).",
        "MCP registration stays in `ix mcp install`.",
        "",
        "After an install that ran for real (not a dry run), if a replay of your most",
        "recent Claude Code transcripts says a prompt-cache setting would have saved",
        "money, it says so and names the command that sets it (`ix cost policy --apply`).",
        "It never changes the setting itself.",
      ].join("\n"),
    )
    .action(async (ids: string[], opts: InstallCommandOptions) => {
      const menu = await import("../install-menu.js");
      const script = menu.locateSkillInstaller();
      if (!script) {
        process.stderr.write(
          "error: ix install needs an Ix source checkout. scripts/install-skill.sh and skills/ix ship\n" +
            "       with the repository, not with this CLI build. From a clone, run:\n" +
            "         bash scripts/install-skill.sh --dry-run\n",
        );
        process.exitCode = 1;
        return;
      }
      const interactive = Boolean(process.stdin.isTTY && process.stderr.isTTY) && !opts.yes;
      const terminal = interactive ? menu.terminalAsk() : null;
      let applied = false;
      try {
        const { renderBanner } = await import("../banner.js");
        process.exitCode = await menu.runInstallMenu(
          { ids, dryRun: opts.dryRun, force: opts.force, json: opts.json, yes: opts.yes },
          {
            engine: menu.createSkillEngine(script),
            interactive,
            ask: terminal ? terminal.ask : async () => null,
            out: (text) => process.stdout.write(text),
            err: (text) => process.stderr.write(text.endsWith("\n") ? text : `${text}\n`),
            banner: renderBanner,
            applied: () => {
              applied = true;
            },
          },
        );
      } finally {
        terminal?.close();
      }
      // After an install that ran for real (not a dry run, not "nothing
      // selected"): whether a prompt-cache setting would have saved money,
      // from the most recent transcripts only, and the command that sets it.
      // Never applied here; silent when there is nothing to say.
      if (applied && process.exitCode === 0 && !opts.json) {
        const { policyHint } = await import("../cost/hint.js");
        for (const line of await policyHint(process.env, Date.now())) process.stderr.write(`${line}\n`);
      }
    });
}
