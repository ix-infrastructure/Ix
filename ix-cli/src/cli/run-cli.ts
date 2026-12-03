// Copyright 2026 Ix Infrastructure Inc.

// The CLI proper. `main.ts` is the entry point: it checks the Node version and
// turns on the compile cache, then imports this module, so everything below
// -- every command module and its dependencies -- loads through the cache.
// Which command modules load at all is `planStartup`'s call
// (`register/oss-table.ts`): usually just the one being run.

import { Command } from "commander";
import { registerProStubs } from "./register/pro-stubs.js";
import { planStartup, registerForPlan } from "./register/oss-table.js";
import { tryLoadProCommands } from "./register/pro-loader.js";
import { registerOssFallbacks } from "./register/oss-fallbacks.js";
import { isRepairInvocation, skipsProLoading } from "./register/pro-failure.js";
import { buildHelpText } from "./help-text.js";
import { stderrIsTerminal } from "./stderr.js";
import {
  bindCommanderErrors,
  commandFormat,
  renderCliError,
  resolveErrorFormat,
  setErrorFormat,
  setErrorFormatFallback,
  throwCommanderExit,
  writeCommanderError,
} from "./errors.js";
import { getEndpoint, readConfiguredFormat } from "./config.js";
import { readCliVersion } from "./cli-version.js";

const cliVersion = readCliVersion();

// Set IX_DEBUG=1 to append stack traces to any rendered error.
const debug = process.env.IX_DEBUG === "1";

// Before anything can throw. The handlers below are installed for
// `unhandledRejection` and `uncaughtException`, which can fire before
// commander has parsed a thing, so until a command is parsed the error
// boundary resolves the format the way a command's default is resolved: the
// typed `--format`, then IX_FORMAT, then config.format. Lazily -- a run that
// never fails never reads config for it.
setErrorFormatFallback(() =>
  resolveErrorFormat(process.argv.slice(2), process.env, readConfiguredFormat));

// Resolving the endpoint reads config off disk, which can itself fail. An
// error renderer must never throw, so failure here just drops the endpoint
// from the message rather than replacing one crash with another.
function safeEndpoint(): string | undefined {
  try {
    return getEndpoint();
  } catch {
    return undefined;
  }
}

// Last line of defence. Without these, any rejection escaping a command — most
// commonly the backend not running — reaches Node's default handler and prints
// an undici stack trace that exposes internal paths and tells the user nothing.
process.on("unhandledRejection", (err: unknown) => {
  renderCliError(err, debug, safeEndpoint());
});
process.on("uncaughtException", (err: unknown) => {
  renderCliError(err, debug, safeEndpoint());
});

const program = new Command();
program
  .name("ix")
  .version(cliVersion)
  // Set before any command is registered, so every subcommand inherits both:
  // a usage error (unknown option, bad value) is thrown to the boundary below
  // and answered in the caller's format, rather than commander printing prose
  // and exiting on its own. Help and version still exit 0.
  .exitOverride(throwCommanderExit)
  .configureOutput({ outputError: writeCommanderError });

// Registered first, so it runs before the option checks in `applyOssSetup`:
// from here on a failure is answered in the format the payload would have
// been -- the command's own `--format`, whatever set it.
program.hook("preAction", (_thisCommand, actionCommand) => {
  setErrorFormat(commandFormat(actionCommand));
});

// Start with OSS-only help; updated after Pro probe.
program.helpInformation = () => buildHelpText();

// Every OSS command, or only the one this invocation runs. The second happens
// only with Pro absent, so `lazy` also means there is no Pro to load.
const lazy = await registerForPlan(program, planStartup(process.argv.slice(2)));

(async () => {
  const ossCmdNames = new Set(program.commands.map((c: Command) => c.name()));

  // An installed-but-broken Pro throws here rather than reporting absence, so
  // commands never run without its credential guard. Note this call sits
  // OUTSIDE the parseAsync try/catch below — render the failure here rather
  // than letting it reach the unhandledRejection handler by accident.
  let proLoaded = false;
  // `ix hook` and `ix capabilities` never load Pro (see skipsProLoading): a
  // broken Pro install would otherwise make the hook exit 1 before its action
  // runs, and capabilities promises to resolve Pro without initializing it.
  const skipPro = skipsProLoading(process.argv);
  try {
    if (!skipPro && !lazy) proLoaded = await tryLoadProCommands(program);
  } catch (err) {
    if (!isRepairInvocation(process.argv)) {
      renderCliError(err, debug, safeEndpoint()); // exits 1
    }
    // Repair invocation: continue OSS-only. proLoaded stays false, so the Pro
    // stubs register below and would misreport a broken Pro as absent — the
    // warning here is what distinguishes the two, and no command in the set
    // above reaches a stub.
    console.error(
      "[!!] Ix Pro is installed but failed to initialize; continuing with OSS " +
      "commands only so this one can repair the install.",
    );
  }
  if (proLoaded) {
    // Collect commands that Pro added (weren't in OSS set)
    const proCommands = program.commands
      .filter((c: Command) => !ossCmdNames.has(c.name()))
      .map((c: Command) => ({ name: c.name(), desc: c.description() }));

    program.helpInformation = () => buildHelpText(proCommands);
  } else {
    // `ix note` / `ix session` against the local backend, where Pro's would
    // otherwise be. A lazy plan already registered the one this run needs, if
    // any (see register/oss-fallbacks.ts).
    if (!lazy) await registerOssFallbacks(program);
    registerProStubs(program);
  }

  // Check for updates (non-blocking, cached 1hr). Only when a person is
  // watching stderr — see updateCheckEnabled for why, and for the
  // IX_NO_UPDATE_CHECK opt-out.
  // `updateCheckEnabled` is false whenever stderr is not a terminal, which is
  // every agent and hook call, so only a person's pays for loading it.
  const args = process.argv.slice(2);
  const updates = stderrIsTerminal() ? await import("./commands/upgrade.js") : undefined;
  if (updates?.updateCheckEnabled(args, process.env, true)) {
    // Deliberately not awaited — but it must still be caught here. The catch
    // inside checkForUpdate only guards its inner fetch chain; the function's
    // own promise covers the synchronous cached-read path, and a corrupt
    // ~/.ix/.version-check.json makes that throw. Uncaught, the new
    // unhandledRejection handler then aborts a command that already succeeded.
    updates.checkForUpdate().catch(() => {});
  }

  // Every command is registered now. Give each its own usage-error format, so
  // only a command that takes --format answers a bad flag in records: `ix hook`
  // and `ix mcp` print prose, whatever IX_FORMAT says.
  bindCommanderErrors(program, args);

  // Positional options on the root, so `ix cost policy --days 14 --json`
  // reaches `policy`. `ix cost` declares --days and --json too, and
  // `cost.enablePositionalOptions()` alone does not stop it taking them: a root
  // without positional options splits the arguments before `cost` sees them,
  // keeping the leading words (`cost policy`) as operands and handing `cost`
  // only what follows the first option (`--days 14 --json`). `cost` then
  // parses that list -- in which `policy` no longer appears -- and claims both
  // flags, and `policy` runs on its defaults. (With an option before `policy`,
  // `ix cost --days 7 policy --days 14`, the split happens to leave `policy`
  // in that list and the cost-level setting suffices, which is why that form
  // alone looks fine.) A positional root passes `cost` every argument after
  // its name, in order, so `cost` stops at `policy`.
  //
  // Set only now, after every command is registered, so no command inherits
  // it and every command parses its own arguments exactly as before. The root
  // itself would stop recognising its --version after a command's name, which
  // it used to answer anywhere before a `--` (`ix status -V`); that is kept
  // below. Its --help is unaffected: every command answers its own.
  program.enablePositionalOptions();
  const literal = args.indexOf("--");
  const versionAfterCommand = (literal === -1 ? args : args.slice(0, literal)).slice(1).some((a) => a === "-V" || a === "--version");

  // parseAsync (not parse) so rejections from async action handlers surface
  // here instead of floating off as unhandled rejections.
  try {
    await program.parseAsync(versionAfterCommand ? [...process.argv.slice(0, 2), "--version"] : process.argv);
  } catch (err) {
    renderCliError(err, debug, safeEndpoint());
  }
})();
