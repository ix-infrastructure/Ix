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
      "Only these harnesses (the ids `ix install --help` lists)",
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
        "run the bundled Node installer with the same options, and anything else",
        "prints a hint and writes nothing.",
        "",
        "Works from official release archives and Homebrew installs; no source checkout or Bash is needed.",
        "MCP registration stays in `ix mcp install`.",
      ].join("\n"),
    )
    .action(async (ids: string[], opts: InstallCommandOptions) => {
      // The banner comes first, before any check. A layout that is missing its
      // runtime still gets the same first-install surface as a healthy one, and
      // the error below is what a person actually reads.
      const { renderBanner } = await import("../banner.js");
      const banner = renderBanner();
      if (banner) process.stderr.write(`${banner}\n`);

      const menu = await import("../install-menu.js");
      const script = menu.locateSkillInstaller();
      if (!script) {
        process.stderr.write(
          "error: ix install could not find its bundled runtime or skill assets.\n" +
            "       Reinstall Ix from an official release archive or Homebrew package.\n",
        );
        process.exitCode = 1;
        return;
      }
      const interactive = Boolean(process.stdin.isTTY && process.stderr.isTTY) && !opts.yes;
      const terminal = interactive ? menu.terminalAsk() : null;
      try {
        process.exitCode = await menu.runInstallMenu(
          { ids, dryRun: opts.dryRun, force: opts.force, json: opts.json, yes: opts.yes },
          {
            engine: menu.createSkillEngine(script),
            interactive,
            ask: terminal ? terminal.ask : async () => null,
            out: (text) => process.stdout.write(text),
            err: (text) => process.stderr.write(text.endsWith("\n") ? text : `${text}\n`),
            // Already printed above, on every path.
            banner: () => null,
          },
        );
      } finally {
        terminal?.close();
      }
    });
}
