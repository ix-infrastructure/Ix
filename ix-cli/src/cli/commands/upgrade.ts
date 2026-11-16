// Copyright 2026 Ix Infrastructure Inc.

import { Command } from "commander";
import { execFileSync } from "child_process";
import { randomUUID } from "crypto";
import { readFileSync, writeFileSync, existsSync, mkdirSync, rmSync, mkdtempSync, lstatSync, realpathSync, renameSync, readdirSync, rmdirSync, openSync, fstatSync, closeSync } from "fs";
import { basename, dirname, join } from "path";
import { fileURLToPath } from "url";
import { homedir } from "os";
import chalk from "chalk";
import { BACKEND_IMAGE, checkBackendImage, isNonStandardBackend } from "../backend-status.js";
import { canRenderProgress } from "../stderr.js";
import { ChecksumError, attestationCommand, downloadVerified, verifyAttestation } from "../integrity.js";
import type { IxClient } from "../../client/api.js";
import {
  VERSION_RE,
  backendVersionFile,
  fetchBackendHealth,
  getTrackedVersion,
  writeVersionStamp,
} from "../backend-version.js";
import { backendComposeArgs } from "../backend-compose.js";
import { assertNoSymlinkComponents, isPathWithin, ixHome } from "../ix-home.js";
import { DEFAULT_ENDPOINT } from "../endpoint.js";
import { envFlag } from "../env.js";
import {
  extractTarArchive,
  extractZipArchive,
  verifyPinnedArchiveSha256,
  verifyTarArchive,
  verifyZipArchive,
} from "../../../runtime/archive-safety.mjs";

// Re-exported for the existing importers of this module (tests and call sites
// that predate backend-version.ts). recordBackendRelease is deliberately NOT
// among them: it is reached only through fetchBackendHealth, and re-exporting
// it here would advertise a second way in.
export { VERSION_RE, backendVersionFile, writeVersionStamp } from "../backend-version.js";

/**
 * Fetch health and record what the backend says it is running.
 *
 * The one entry point commands use, so the cache lookup and the version
 * comparison live in exactly one place — and so no call site can fetch health
 * without recording, which is the mistake a grep-based guard could only detect
 * after the fact.
 */
/** The newest backend release the CLI knows of; the ceiling a container may claim. */
export function backendCeiling(): string | null {
  return readCache()?.backendLatest ?? null;
}

export async function readBackendHealth(client: IxClient, timeoutMs?: number) {
  // backendLatest, NOT latest: `latest` is the CLI's own release series, so a
  // ceiling taken from it would refuse every legitimate container report for
  // ever — silently reinstating the bug this exists to fix.
  return fetchBackendHealth(client, backendCeiling(), isNewer, timeoutMs);
}

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);

const GITHUB_ORG = "ix-infrastructure";
const GITHUB_REPO = "Ix";
const COMPASS_DIST_REPO = "ix-compass-dist";
const MEMORY_LAYER_DIST_REPO = "ix-memory-layer-dist";
const MAX_PINNED_ARCHIVE_BYTES = 512 * 1024 * 1024;
// State paths are functions, not consts, so they follow IX_HOME as it is when
// a command runs rather than when this module was imported -- see `ixHome()`.
const versionCacheFile = (): string => join(ixHome(), ".version-check.json");
const compassDir = (): string => join(ixHome(), "cli", "compass");
const compassVersionFile = (): string => join(compassDir(), ".version");

/** Read an archive through one open file descriptor into an immutable snapshot. */
function readPinnedArchiveBytes(archivePath: string): Buffer {
  const fd = openSync(archivePath, "r");
  try {
    const initialSize = fstatSync(fd).size;
    if (!Number.isSafeInteger(initialSize) || initialSize <= 0 || initialSize > MAX_PINNED_ARCHIVE_BYTES) {
      throw new Error(`archive size is outside the supported pinned-read limit (${MAX_PINNED_ARCHIVE_BYTES} bytes)`);
    }
    const bytes = readFileSync(fd);
    const finalSize = fstatSync(fd).size;
    if (bytes.length !== initialSize || finalSize !== initialSize) {
      throw new Error("archive changed size while its verified byte snapshot was being read");
    }
    return bytes;
  } finally {
    closeSync(fd);
  }
}

interface VersionCache {
  latest: string;
  compassLatest?: string;
  backendLatest?: string;
  checkedAt: number;
}

function getCurrentVersion(): string {
  try {
    const pkg = JSON.parse(
      readFileSync(join(__dirname, "../../../package.json"), "utf-8")
    );
    return pkg.version || "0.0.0";
  } catch {
    return "0.0.0";
  }
}

// Strict semver (X.Y.Z with optional -prerelease/+build). The release tag comes
// from the network and later flows into file paths, the install shim, and
// download URLs, so it is validated here at the source: anything that isn't a
// plain version is rejected (CodeQL js/http-to-file-access barrier + general
// hardening against a tampered/unexpected tag).
// The pre-release and build parts are separate optional groups. Written as one
// `(?:[-+]...)?` group, the character class had no `+`, so a tag carrying both
// — `0.9.0-rc.1+abc1234`, valid semver — failed the test. fetchLatestRelease
// then returned null and `ix upgrade` reported "Could not reach GitHub to check
// for updates" and exited 1 against a perfectly reachable GitHub.

async function fetchLatestRelease(
  repo: string,
  timeoutMs: number = 30_000,
): Promise<string | null> {
  try {
    // Bounded: undici's default headersTimeout is 300s, so a proxy or captive
    // portal that accepts the connection and never answers stalls whatever is
    // waiting for five minutes with nothing printed. Every other fetch in this
    // codebase bounds itself. The default stays generous because `ix upgrade`
    // awaits three of these and the user chose to wait; the stamp path, which
    // runs behind `ix docker start` after the containers are already up, passes
    // a short one instead of making a slow link look like an unreachable GitHub.
    const resp = await fetch(
      `https://api.github.com/repos/${GITHUB_ORG}/${repo}/releases/latest`,
      { signal: AbortSignal.timeout(timeoutMs) }
    );
    if (!resp.ok) return null;
    const data = (await resp.json()) as { tag_name?: string };
    const version = data.tag_name?.replace(/^v/, "") ?? null;
    if (version === null || !VERSION_RE.test(version)) return null;
    return version;
  } catch {
    return null;
  }
}

function readCache(): VersionCache | null {
  try {
    if (!existsSync(versionCacheFile())) return null;
    const parsed = JSON.parse(readFileSync(versionCacheFile(), "utf-8"));
    // JSON.parse only proves it is JSON, not that it is *this* shape. A cache
    // file holding `{"latest": 123}` used to reach isNewer() and throw
    // "latest.split is not a function", which surfaced as a successful command
    // exiting 1. Every field that reaches isNewer() has to be checked, not just
    // `latest` — the optional two get there behind a bare truthiness test.
    const optionalString = (v: unknown) => v === undefined || typeof v === "string";
    if (
      typeof parsed?.latest !== "string" ||
      typeof parsed?.checkedAt !== "number" ||
      !optionalString(parsed.compassLatest) ||
      !optionalString(parsed.backendLatest)
    ) {
      return null;
    }
    return parsed as VersionCache;
  } catch {
    return null;
  }
}

function writeCache(latest: string, compassLatest?: string, backendLatest?: string): void {
  try {
    mkdirSync(ixHome(), { recursive: true });
    const data: VersionCache = { latest, checkedAt: Date.now() };
    if (compassLatest) data.compassLatest = compassLatest;
    if (backendLatest) data.backendLatest = backendLatest;
    writeFileSync(versionCacheFile(), JSON.stringify(data));
  } catch {
    // non-critical
  }
}

/**
 * Split a version into its numeric release triple and its pre-release
 * identifiers. `0.9.0-rc.1` -> `[[0,9,0], ["rc","1"]]`.
 */
function splitVersion(v: string): [number[], string[]] {
  // Build metadata (`+sha`) never participates in precedence.
  const withoutBuild = v.split("+")[0]!;
  // Split at the FIRST hyphen and keep everything after it. `split("-", 2)`
  // looks right and is not: the limit truncates rather than capturing the
  // remainder, so `0.9.0-rc-1` would yield pre-release "rc" and drop the "-1"
  // — making 0.9.0-rc-1 and 0.9.0-rc-2 compare equal, which is the same
  // stranded-on-a-candidate bug this function exists to fix.
  const hyphen = withoutBuild.indexOf("-");
  const core = hyphen === -1 ? withoutBuild : withoutBuild.slice(0, hyphen);
  const pre = hyphen === -1 ? "" : withoutBuild.slice(hyphen + 1);
  const nums = core.split(".").map((n) => {
    const parsed = Number(n);
    return Number.isFinite(parsed) ? parsed : 0;
  });
  return [nums, pre ? pre.split(".") : []];
}

/** Is the running CLI's entry point inside a Homebrew Cellar? */
export function homebrewInstall(entryPoint: string): boolean {
  let real = entryPoint;
  try {
    real = realpathSync(entryPoint);
  } catch {
    // keep the path as given
  }
  return /[\\/]Cellar[\\/]ix[\\/]/.test(real);
}

/**
 * Is `latest` a higher version than `current`?
 *
 * The old implementation was `split(".").map(Number)`, which turns
 * `0.9.0-rc.1` into `[0, 9, NaN, 1]`. Every NaN compared false and was then
 * coerced to 0 by `(l[i] || 0)`, so `isNewer("0.9.0", "0.9.0-rc.1")` returned
 * false: anyone running a release candidate was never told the GA shipped, and
 * `ix upgrade` reported them already current. `0.9.0-rc.2` over `0.9.0-rc.1`
 * failed the same way, so candidates could not even be updated to each other.
 *
 * Follows semver precedence: compare the release triple numerically; a version
 * with no pre-release outranks one that has it; otherwise compare pre-release
 * identifiers left to right, numeric ones numerically and below alphanumeric
 * ones, and a longer identifier list wins when all preceding fields are equal.
 */
export function isNewer(latest: string, current: string): boolean {
  const [lNums, lPre] = splitVersion(latest);
  const [cNums, cPre] = splitVersion(current);

  for (let i = 0; i < 3; i++) {
    const a = lNums[i] ?? 0;
    const b = cNums[i] ?? 0;
    if (a > b) return true;
    if (a < b) return false;
  }

  // Same release triple. A release outranks any pre-release of itself.
  if (lPre.length === 0 && cPre.length === 0) return false;
  if (lPre.length === 0) return true;
  if (cPre.length === 0) return false;

  for (let i = 0; i < Math.max(lPre.length, cPre.length); i++) {
    const a = lPre[i];
    const b = cPre[i];
    if (a === undefined) return false; // shorter list is lower
    if (b === undefined) return true;
    if (a === b) continue;

    const aNum = /^\d+$/.test(a);
    const bNum = /^\d+$/.test(b);
    if (aNum && bNum) {
      // Only return once the comparison is actually decided. Two identifiers
      // can differ as text but not as numbers (`01` vs `1`), and returning
      // here would end the whole comparison as "not newer" instead of moving
      // on to the next identifier.
      const na = Number(a);
      const nb = Number(b);
      if (na !== nb) return na > nb;
      continue;
    }
    // Numeric identifiers always rank below alphanumeric ones.
    if (aNum !== bNum) return bNum;
    return a > b;
  }
  return false;
}

/**
 * The compass version actually on disk.
 *
 * A `.version` stamp is only meaningful if the bundle it describes is really
 * there. Installers used to write the stamp without installing anything, which
 * made every version comparison below report "already current" and skip the
 * download that would have fixed it — `ix view` then failed permanently. Treat
 * a stamp with no `index.html` beside it as "not installed" so the repair path
 * always runs.
 */
function getInstalledCompassVersion(): string {
  return installedCompass().version;
}

/**
 * The installed bundle's stamp, plus whether there is a bundle at all.
 *
 * `present` is carried separately rather than being encoded as version "0.0.0".
 * Overloading the version number conflates two states that need opposite
 * answers: a *missing* bundle must be repaired from dist, while a *present*
 * release bundle whose stamp is unreadable must not be — 0.0.0 is also what
 * `parseCompassStamp` returns for a stamp truncated by a full disk or a kill
 * during the non-atomic write, and repairing that downgrades a working bundle.
 *
 * Returns the whole stamp rather than just the number because the source marker
 * is half the answer, and reading the file once keeps the two from disagreeing.
 */
function installedCompass(): CompassStamp & { present: boolean } {
  const present = existsSync(join(compassDir(), "index.html"));
  if (!present) return { source: "dist", version: "0.0.0", present };
  return { ...readCompassStamp(), present };
}

/**
 * What `compass/.version` says about the bundle beside it.
 *
 * The stamp is written by two different producers in two different version
 * series, and until now it recorded no way to tell them apart (#376):
 *
 * - the **release** workflow stamps the bundle it ships with the **Ix** version
 *   (`0.9.2`), because the bundle is built from system-compass `main` at release
 *   time and has no dist release number of its own;
 * - **install.sh** and the compass-upgrade path below stamp the
 *   **ix-compass-dist** release they downloaded (`0.3.0`).
 *
 * `isNewer(distLatest, stamp)` is only meaningful for the second. Against the
 * first it compares two unrelated series and is correct purely by accident of
 * Ix's numbers currently being the larger ones: the first ix-compass-dist tag
 * above the running Ix version makes `isNewer` true and replaces a *newer*
 * bundled compass with an older dist build. That is the same class of failure
 * as #365/#366, reached from the other end.
 *
 * So the stamp declares its own provenance, and the comparison only runs where
 * it means something. The provenance rides in **semver build metadata**, on one
 * line, because this file has readers we cannot upgrade:
 *
 *     0.9.3+release.7f98724     a bundle built from system-compass main
 *     0.3.0                     an ix-compass-dist download
 *
 * That shape is load-bearing. Every already-shipped CLI reads this file with
 * `getTrackedVersion` — `readFileSync(...).trim()`, the *whole file* — and hands
 * the result straight to `splitVersion`. A multi-line `key=value` stamp makes
 * that return the entire blob, whose major parses as `Number("source=release…")`
 * = NaN → 0; the old CLI then sees a 1.x release as `[0,0,0]` and downloads
 * ix-compass-dist over the newer bundle it just installed — reintroducing #376
 * through the format change itself, on exactly the upgrade that ships the fix.
 * `splitVersion` already drops everything after `+` ("Build metadata (`+sha`)
 * never participates in precedence"), so an old CLI reads `0.9.3+release.7f98724`
 * as `0.9.3` and behaves precisely as it does today.
 *
 * A bare version number is both the legacy stamp (everything up to v0.9.2) and
 * the dist form going forward, read as dist-series either way — which is what
 * install.sh wrote, is the majority of installs in the wild, and leaves those
 * exactly as correct as they are today. Release-bundled legacy stamps stay
 * accidentally-correct until compass-dist passes the Ix version, and no worse
 * than before; new releases carry the marker and are immune.
 */
export type CompassStamp = { source: "release" | "dist"; version: string };

export function parseCompassStamp(raw: string): CompassStamp {
  // First line only. Nothing writes a second one, but a stray trailing line
  // must not turn the version into an unparseable blob — that is the failure
  // this format exists to avoid, and it should not survive in our own reader.
  const text = (raw.split(/\r?\n/)[0] ?? "").trim();
  if (!text) return { source: "dist", version: "0.0.0" };

  const plus = text.indexOf("+");
  if (plus < 0) return { source: "dist", version: text };

  const version = text.slice(0, plus).trim();
  // No version means the stamp tells us nothing, marker or not — don't let a
  // bare `+release` assert provenance it has no version to attach to.
  if (!version) return { source: "dist", version: "0.0.0" };

  const build = text.slice(plus + 1).trim();
  // `release` or `release.<sha>`. Matched on the first dot-separated identifier
  // so the commit stays free to change shape.
  const source = build.split(".")[0] === "release" ? "release" : "dist";
  return { source, version };
}

function readCompassStamp(): CompassStamp {
  try {
    if (!existsSync(compassVersionFile())) return { source: "dist", version: "0.0.0" };
    return parseCompassStamp(readFileSync(compassVersionFile(), "utf-8"));
  } catch {
    return { source: "dist", version: "0.0.0" };
  }
}

/**
 * Should `ix upgrade` offer to replace the installed compass with the latest
 * ix-compass-dist release?
 *
 * Only when the two numbers are in the same series. A release-bundled compass
 * is never replaced: it was built from system-compass `main` when the CLI was
 * cut, so it is at least as new as any dist release published before it, and a
 * dist release published *after* it arrives with the next Ix release, which
 * bundles `main` again. The dist download stays the **repair** path for a
 * missing or gutted bundle, and `present` — `index.html` on disk — is what
 * decides that, deliberately ahead of the source check so a gutted *release*
 * bundle is still repaired.
 *
 * `present` rather than version "0.0.0": that number is also what
 * `parseCompassStamp` yields for a stamp truncated by a full disk or a kill
 * during the non-atomic write, and a present, perfectly serviceable release
 * bundle must not be "repaired" with an older dist build on the strength of a
 * damaged stamp. An unreadable stamp beside a real bundle falls through to the
 * dist comparison, which is what every shipped CLI already does with it.
 *
 * Takes the stamp as an argument rather than reading it: this decision is the
 * whole point of #376, and with the file read inlined the only thing a test
 * could reach was parseCompassStamp — so deleting the source check left every
 * test passing while the inversion came straight back.
 */
export function shouldOfferCompassUpgradeFor(
  compassLatest: string | undefined,
  installed: CompassStamp & { present: boolean },
): boolean {
  if (!compassLatest) return false;
  // Missing or gutted: repair. A Homebrew install ships no compass at all, and
  // the formula's caveats send the user here to fetch one.
  if (!installed.present) return true;
  if (installed.source === "release") return false;
  return isNewer(compassLatest, installed.version);
}

function shouldOfferCompassUpgrade(compassLatest: string | undefined): boolean {
  return shouldOfferCompassUpgradeFor(compassLatest, installedCompass());
}



/**
 * Whether to tell the user their backend is behind.
 *
 * The two branches of `checkForUpdate` — cached and freshly fetched — each made
 * this decision inline, so a change to one silently did not apply to the other.
 * Pure, so the thing the user actually sees is testable without a clock, a
 * cache file or a network.
 *
 * The tracked version is the whole input on purpose. It is written wherever the
 * image is installed or pulled, so it is the record of what is running; nothing
 * else available locally improves on it, and the one thing that looks like it
 * would — comparing the container against `docker image inspect ...:latest` —
 * is registry-blind and reports a months-old image as current.
 */
export function backendUpdateAvailable(
  backendLatest: string | undefined,
  trackedVersion: string,
): boolean {
  return !!backendLatest && isNewer(backendLatest, trackedVersion);
}

/**
 * One wording for one condition, used by both callers that branch on
 * `writeVersionStamp` returning false. Two literals for the same failure is how
 * they drift.
 *
 * It does not promise a nag. A stamp stuck BEHIND makes the notice fire on every
 * command; a stamp stuck AHEAD makes it stay silent through the next release
 * the user should have been told about. Both are wrong and neither is fixable
 * without the write, so the sentence has to cover both.
 *
 * Takes no file: both callers can only ever be about the backend stamp, and the
 * sentence says "backend update notices". A parameter would make it look reusable
 * for the compass stamp, which it is not.
 */
function stampFailureMessage(): string {
  // States the consequence, not a cause: the write's errno is swallowed, so
  // "until it is writable" would be a guess — and a wrong one for the case the
  // tests actually reproduce, a directory sitting where the file belongs, which
  // no permission change fixes.
  return `[!!] Could not record the version in ${backendVersionFile()}; until it can be written, backend update notices will be wrong.`;
}

/**
 * Whether the stamp disagrees with the release we just pulled.
 *
 * Deliberately NOT `backendUpdateAvailable`. That answers "is there an upgrade
 * to offer", which is silent when the stamp is stuck AHEAD — a state this module
 * documents as reachable, since the GHCR tag and the release feed are published
 * separately — and an ahead stamp is equally wrong and equally uncorrectable
 * once the write has failed.
 *
 * Compared by PRECEDENCE, not as text, and precedence is what the notice this
 * warns about uses. The reachable divergence is a PRE-RELEASE: a stamp left at
 * `1.0.16-rc1` by an earlier pull disagrees with a pulled `1.0.16`, and it must
 * keep disagreeing — `backendUpdateAvailable` says an upgrade is available, so
 * the notice really will fire. A comparison that only looked at the numeric
 * triple would call those equal and swallow the one warning that explains it.
 *
 * Build metadata and leading zeros go the other way: `VERSION_RE` admits both
 * and `splitVersion` ignores both, so `1.0.16+abc` and `1.0.16` are one release
 * and must NOT warn. That one is reachable too, by the same route: all three
 * writers stamp the feed's `tag_name` with only a leading `v` stripped, so a
 * release tagged `v1.0.16+build77` lands in this file verbatim — and VERSION_RE
 * admits it deliberately, after a tag carrying both a pre-release and build
 * metadata once broke `ix upgrade` outright.
 *
 * Symmetric, so the argument order carries no meaning and a swapped call cannot
 * change the answer; it reads (tracked, pulled) to match its name. Named and
 * exported rather than inlined so it is testable and so its divergence from the
 * notice predicate is visible rather than accidental.
 */
export function stampDisagreesWithPull(trackedVersion: string, pulled: string): boolean {
  return isNewer(trackedVersion, pulled) || isNewer(pulled, trackedVersion);
}


/**
 * Whether this compose file runs the backend from the moving `:latest` tag.
 *
 * The premise of stamping after a pull is that `--pull always` fetched the
 * current release — which holds only if the file being started actually tracks
 * `:latest`. The user may have edited ~/.ix/backend/docker-compose.yml, so it
 * may well not: a compose that pins `:1.0.13`, pins a
 * digest, or points at a locally-built image pulls something that is not the
 * latest release, and stamping it would put a version in the file that the
 * running container does not have.
 *
 * That is the one way this file must never be wrong, so the check is on the
 * image reference itself rather than on which path the compose came from — a
 * user is free to edit the copy under IX_HOME, and it is what the file *says*
 * that decides what gets pulled.
 */
export function composeTracksLatestBackend(composeText: string): boolean {
  // Compared as a whole string rather than matched as a pattern: BACKEND_IMAGE
  // is interpolated, and its dots are regex wildcards, so a pattern here would
  // also accept `ghcrXio/...` and anything else that happened to line up.
  const wanted = `${BACKEND_IMAGE}:latest`;
  return composeText.split(/\r?\n/).some((line) => {
    const declared = /^\s*image:\s*(.+?)\s*$/.exec(line);
    if (!declared) return false;
    return declared[1].replace(/^["']|["']$/g, "") === wanted;
  });
}

/**
 * Whether `ix upgrade` may manage the backend without replacing the user's
 * compose file. A missing file keeps the existing pull-only behavior. An
 * existing file is safe only when it follows the released `:latest` image;
 * unreadable files fail closed so a user-managed choice is never overwritten.
 */
function backendComposeAllowsUpgrade(composeFile: string): boolean {
  try {
    return composeTracksLatestBackend(readFileSync(composeFile, "utf-8"));
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === "ENOENT";
  }
}

/**
 * Record the backend release after something has pulled `:latest`.
 *
 * `.backend-version` is written at install time (install.sh, install.ps1) and by
 * `ix upgrade` — but not by `ix docker start`, which pulls `:latest` on every
 * cold start. So anyone who took a newer image that way kept a file naming the
 * release they installed while running a later one, and was told to upgrade on
 * every command for ever.
 *
 * The fix belongs at the write, not at the read. Having just pulled `:latest`,
 * the running image IS the current release, so the release is simply what to
 * record; nothing has to be inferred about it afterwards. Inferring it is what
 * cannot be done safely here — `docker image inspect ...:latest` never contacts
 * a registry, so a container matching the local `:latest` proves only that
 * nothing has been pulled since, which is equally true of a months-old image.
 *
 * Always asks the release feed rather than reading the version cache, on a short
 * bound. Preferring the cache looked like a free saving and was not: a cache up
 * to an hour old can name an EARLIER release than the file already holds (an
 * installer stamps the true latest without touching the cache), so it needed a
 * "never go backwards" rule to be safe — and that rule then pinned a file that
 * had got AHEAD, which is a state this very module documents as reachable, since
 * the GHCR tag and the release feed are published separately. Fetching keeps the
 * write self-healing in both directions, and only on a cold start.
 *
 * If the release cannot be established the stamp is left alone: the user keeps a
 * notice they may not need, which is the failure worth having. A write that
 * fails says so, because "update available" for ever with no explanation is the
 * symptom this whole change is about.
 */
export async function stampBackendVersionAfterPull(composeFile: string): Promise<void> {
  try {
    if (!composeTracksLatestBackend(readFileSync(composeFile, "utf-8"))) return;
    // Short bound: this is awaited behind `ix docker start`, whose containers
    // are already up, so a proxy that accepts and never answers must not hold
    // the command open for the generous default the upgrade path wants.
    const latest = await fetchLatestRelease(MEMORY_LAYER_DIST_REPO, 10_000);
    // `latest` first: it decides whether there is anything to write at all, so
    // it reads in the order it applies and does not lean on the writer's own
    // falsy check to make a null call a no-op.
    if (latest && !writeVersionStamp(backendVersionFile(), latest)) {
      // Must not fail the start, and only worth saying when the file really is
      // wrong: a root-owned stamp already holding what we just pulled fails to
      // write on every cold start with nothing actually out of date.
      //
      // "Differs from what we pulled" rather than "is behind the release we
      // fetched": a stamp stuck AHEAD is also wrong and also cannot be
      // corrected here, and the notice this warns about is computed from the
      // CACHED release, which can be up to an hour out of step with `latest`.
      if (stampDisagreesWithPull(getTrackedVersion(backendVersionFile()), latest)) {
        console.error(chalk.yellow(stampFailureMessage()));
      }
    }
  } catch {
    // In practice only the compose read: fetchLatestRelease and
    // writeVersionStamp swallow their own failures, so offline and rate-limited
    // arrive as `latest === null` on the normal path above. Kept broad rather
    // than narrowed to that one call, because nothing here is worth failing a
    // start the user already got containers out of.
  }
}

/**
 * Render a failed `execFileSync` as something a user can act on.
 *
 * Two shapes matter. A missing binary throws `ENOENT` with a message that names
 * the spawn but not the cause, so the fix — put it on PATH — has to be spelled
 * out. A binary that ran and exited non-zero puts the real explanation on
 * stderr, which is lost unless the caller piped it and reads it back here.
 */
export function describeExecFailure(err: unknown): string {
  if (!(err instanceof Error)) return String(err);
  const e = err as NodeJS.ErrnoException & { stderr?: Buffer | string };
  // ENOENT on its own does not mean "no such binary" — every filesystem miss
  // carries it too (`ENOENT: ... open '...\.version'`, syscall "open"). Only a
  // spawn failure is a PATH problem, and advising someone to put their version
  // file on PATH sends them nowhere. The syscall is what separates the two.
  if (e.code === "ENOENT" && e.syscall?.startsWith("spawn")) {
    return `${e.message} — is it installed and on PATH?`;
  }
  // execFileSync folds piped stderr into `message` already, so appending it
  // unconditionally printed the command's entire complaint twice. Only reach
  // for `.stderr` when the message did not already carry it.
  const stderr = e.stderr?.toString().trim();
  return stderr && !e.message.includes(stderr) ? `${e.message}: ${stderr}` : e.message;
}

/**
 * Extract a Windows release ZIP from one bounded byte snapshot. The shared
 * parser validates and writes each member from that same snapshot, avoiding
 * the verifier/extractor pathname reopen and platform-specific parser drift.
 */
function extractZipOnWindows(zipPath: string, destDir: string, expectedRoot: string, expectedSha256: string): void {
  const archiveBytes = readPinnedArchiveBytes(zipPath);
  verifyPinnedArchiveSha256(archiveBytes, expectedSha256);
  verifyZipArchive(archiveBytes, expectedRoot);
  assertNoSymlinkComponents(dirname(destDir));
  rmSync(destDir, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
  assertNoSymlinkComponents(destDir);
  mkdirSync(destDir);
  assertNoSymlinkComponents(destDir);
  extractZipArchive(archiveBytes, destDir, expectedRoot, expectedSha256, ixHome());
}

/**
 * Delete a directory without letting the failure escape.
 *
 * Used only for housekeeping — staging leftovers and the previous install once
 * the swap has already succeeded. On Windows `rmSync` defaults to no retries
 * and an AV or indexer handle on a tree the process was running from moments
 * ago is enough to throw, so the retries matter and the failure must not.
 */
function rmQuiet(target: string): void {
  try {
    assertNoSymlinkComponents(dirname(target));
    rmSync(target, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  } catch {
    /* a leftover directory is reclaimed by sweepUpgradeOrphans on the next run */
  }
}

/**
 * The single top-level directory an archive extracted into, if there is exactly
 * one. Windows release zips nest everything under `ix-<version>-<platform>/`,
 * and reading it back beats assuming the name — the shim has to point inside it.
 */
/**
 * The body of `%IX_HOME%\bin\ix.cmd`, which is the launcher every native
 * Windows shell actually runs.
 *
 * It checks its own target before invoking it, because the failure it is
 * guarding against is unrecoverable from inside the CLI. `ix upgrade` on any
 * version before 0.9.0 refreshed only the *bash* shim under Git Bash and left
 * this file pointing at a `cli\ix.cmd` that the upgrade had just replaced with
 * a version-nested directory (Ix#385). The user is then holding a launcher that
 * cannot start the program that would have told them what to do — cmd.exe says
 * only:
 *
 *   '"C:\Users\...\.ix\bin\..\cli\ix.cmd"' is not recognized as an internal or
 *   external command, operable program or batch file.
 *
 * which names the wrapper rather than the cause and reads like a broken install
 * rather than a broken upgrade. So the recovery instruction has to live in the
 * batch file itself. Nothing else in the system can reach them at that point:
 * `ix doctor` is exactly as unreachable as `ix`.
 *
 * `^|` is an escaped pipe — cmd.exe would otherwise treat it as a pipeline.
 */
export function windowsShimBody(inner: string): string {
  return [
    "@echo off",
    "REM Ix installer-managed launcher",
    `if not exist "${inner}" goto :ix_missing`,
    `"${inner}" %*`,
    "exit /b %errorlevel%",
    "",
    ":ix_missing",
    "echo(",
    `echo   The Ix CLI is not at "${inner}".`,
    "echo(",
    "echo   An 'ix upgrade' from a version before 0.9.0 moved the CLI and left",
    "echo   this launcher pointing at the old path. Reinstalling repairs it:",
    "echo(",
    "echo     irm https://ix-infra.com/install.ps1 ^| iex",
    "echo(",
    "exit /b 1",
    "",
  ].join("\r\n");
}

export function soleChildDir(dir: string): string | null {
  let entries;
  try {
    entries = readdirSync(dir, { withFileTypes: true });
  } catch (err) {
    // A directory that is not there genuinely has no sole child. Anything else
    // — EACCES from a group-policy ACL, EMFILE — is a fault on this machine,
    // and swallowing it would surface downstream as "the release archive is
    // malformed", pointing the user at the wrong thing entirely.
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw err;
  }
  const dirs = entries.filter((e) => e.isDirectory());
  return dirs.length === 1 && dirs[0] ? join(dir, dirs[0].name) : null;
}

/**
 * Characters we are willing to interpolate into a launcher script.
 *
 * The version directory is read back out of the downloaded archive rather than
 * derived from the VERSION_RE-validated tag, so it has not been through that
 * barrier. `cmd.exe` splits a batch line on `&` and expands `%VAR%`, so a
 * directory name carrying either would change what the launcher runs.
 */
const SAFE_DIR_NAME = /^[A-Za-z0-9._-]+$/;

/**
 * Replace `installDir` with the tree staged in `stagingDir`.
 *
 * Cleanup of the previous install deliberately sits *outside* the failure
 * boundary. Once the second rename returns, the upgrade has happened; deleting
 * the old tree is housekeeping, and on Windows it is the single step most
 * likely to fail. Letting that failure propagate would abort the caller before
 * it repoints the launcher shims, leaving them aimed at a directory that no
 * longer exists — precisely the brick this path exists to prevent.
 *
 * Throws only when the install is still intact (or has been put back).
 */
export function swapInStagedTree(installDir: string, stagingDir: string, backupDir: string): void {
  assertNoSymlinkComponents(installDir);
  assertNoSymlinkComponents(stagingDir);
  assertNoSymlinkComponents(backupDir);
  // A PID-derived backup path can survive a crash and collide after PID reuse.
  // Never recursively reclaim an existing path here: it may be the only copy
  // of a prior install or contain operator data. Callers use unique names; an
  // unexpected collision fails closed before moving the active installation.
  if (existsSync(backupDir)) {
    const backupStat = lstatSync(backupDir);
    if (backupStat.isSymbolicLink() || !backupStat.isDirectory()) {
      throw new Error(`backup path already exists and is not a directory: ${backupDir}`);
    }
    if (readdirSync(backupDir).length > 0) {
      throw new Error(`backup path already exists and is not empty: ${backupDir}`);
    }
    rmdirSync(backupDir);
  }
  if (existsSync(installDir)) {
    assertNoSymlinkComponents(installDir);
    assertNoSymlinkComponents(backupDir);
    renameSync(installDir, backupDir);
  }
  try {
    assertNoSymlinkComponents(stagingDir);
    assertNoSymlinkComponents(installDir);
    renameSync(stagingDir, installDir);
  } catch (err) {
    try {
      if (existsSync(backupDir) && !existsSync(installDir)) renameSync(backupDir, installDir);
    } catch {
      /* caller reports where the surviving copy is */
    }
    throw err;
  }
  rmQuiet(backupDir);
}

/**
 * The staged tree to install, given the directory an archive extracted into.
 *
 * Windows zips nest everything under `ix-<version>-<platform>/`; POSIX tarballs
 * are already flattened by `--strip-components`. Resolve either shape.
 */
export function resolveStagedRoot(stagingDir: string, isWindows: boolean): string {
  return isWindows ? (soleChildDir(stagingDir) ?? stagingDir) : stagingDir;
}

/**
 * Install the tree staged in `stagingDir` at `installDir`.
 *
 * The choice of *which* directory to swap in lives here rather than at the call
 * site, because that choice was the bug. The upgrade path resolved the staged
 * root to read the CLI entry point out of it, then handed `swapInStagedTree`
 * the *outer* staging directory — reproducing inside `cli\` exactly the nesting
 * it had just seen through. compassDir() and findCompassDist read `cli\compass`
 * and nothing else, so `ix view` broke.
 *
 * Keeping the composition in one function is what makes it testable. A test
 * that resolves the staged root itself and then calls `swapInStagedTree`
 * directly passes just as happily against the bug as against the fix, because
 * the defect was never in either helper — it was in the line that joined them.
 */
export function installStagedTree(
  installDir: string,
  stagingDir: string,
  backupDir: string,
  isWindows: boolean
): void {
  swapInStagedTree(installDir, resolveStagedRoot(stagingDir, isWindows), backupDir);
  // The staged root moved out from under stagingDir, so on Windows the outer
  // directory survives the swap as an empty husk. Before the fix the swap
  // consumed it whole and there was nothing left to clear.
  if (isWindows) rmQuiet(stagingDir);
}

/**
 * Replace the installed compass with the bundle in `tarPath`.
 *
 * Unpack beside the live copy and swap, rather than emptying `compassDir` and
 * extracting into the hole. The old order deleted the working compass first, so
 * a tar that failed — the exact failure the caller now bothers to report — left
 * no compass at all and `ix view` broken. That cost nothing while the Windows
 * bundle sat unreachable at `cli\ix-<version>-<platform>\compass`, but
 * install.ps1 now puts it exactly here, so the repair path would destroy the
 * copy the install just got right.
 *
 * `stagingDir` and `backupDir` belong under IX_HOME so the swap is a
 * same-filesystem rename; the OS temp dir can be on another volume.
 *
 * Throws with the working compass still in place.
 */
export interface TarAttempt {
  bin: string;
  file: string;
  dest: string;
}

/**
 * Windows' own bsdtar, or null if this box predates it.
 *
 * Present since Windows 10 1803. It takes native paths and is not reached
 * through any MSYS argument rewriting, so it is the one combination on Windows
 * that cannot be mismatched.
 */
export function systemTarPath(
  env: NodeJS.ProcessEnv = process.env,
  exists: (p: string) => boolean = existsSync
): string | null {
  const root = env.SystemRoot || env.windir;
  if (!root) return null;
  const candidate = join(root, "System32", "tar.exe");
  return exists(candidate) ? candidate : null;
}

/**
 * The ways to invoke tar, best first, as matched (binary, path-form) pairs.
 *
 * The binary and the shape of the paths handed to it have to be chosen
 * together, and they used to be decided independently: the paths were rewritten
 * to Cygwin form whenever `cygpath` existed, while the binary was left to
 * whatever PATH resolved. Git for Windows supplies `cygpath`, and Windows 10
 * 1803+ supplies System32\tar.exe, so on an ordinary Windows dev box the
 * rewrite happened and then bsdtar — which has never heard of `/cygdrive/c` —
 * was asked to open the result:
 *
 *     tar: Error opening archive: Failed to open '/cygdrive/c/Users/...'
 *
 * So: prefer the system tar with native paths, which is unambiguous. Fall back
 * to PATH tar with native paths, then to PATH tar with converted paths for a
 * genuine MSYS-only environment. Trying rather than detecting, because "which
 * tar is this" has no reliable answer and the cost of being wrong is one failed
 * extract into a scratch directory.
 */
export function cygpathToUnix(windowsPath: string): string | null {
  try {
    const converted = execFileSync("cygpath", ["-u", windowsPath], { encoding: "utf-8" }).trim();
    return converted || null;
  } catch {
    // No cygpath: there is no MSYS tar to need the converted form either.
    return null;
  }
}

/**
 * Preflight the exact release archive before clearing or creating its staging
 * destination, then invoke the platform extractor. The installer scripts and
 * Compass repair already use the same verifier; this keeps the POSIX `ix
 * upgrade` tar path from bypassing it.
 */
export async function extractReleaseArchive(
  archivePath: string,
  stagingDir: string,
  isWindows: boolean,
  expectedRoot: string,
  expectedSha256: string,
): Promise<void> {
  if (isWindows) {
    extractZipOnWindows(archivePath, stagingDir, expectedRoot, expectedSha256);
    return;
  }

  const archiveBytes = readPinnedArchiveBytes(archivePath);
  verifyPinnedArchiveSha256(archiveBytes, expectedSha256);
  await verifyTarArchive(archiveBytes, expectedRoot);
  rmQuiet(stagingDir);
  assertNoSymlinkComponents(stagingDir);
  mkdirSync(stagingDir);
  assertNoSymlinkComponents(stagingDir);
  await extractTarArchive(archiveBytes, stagingDir, expectedRoot, expectedSha256, ixHome());
}

export function tarAttempts(
  tarPath: string,
  destDir: string,
  // Injectable so the ordering can be tested off Windows, where cygpath does
  // not exist and every attempt would otherwise collapse to the native form —
  // hiding the very inversion this exists to prevent.
  convert: (p: string) => string | null = cygpathToUnix
): TarAttempt[] {
  if (process.platform !== "win32") {
    return [{ bin: "tar", file: tarPath, dest: destDir }];
  }

  const attempts: TarAttempt[] = [];
  const systemTar = systemTarPath();
  if (systemTar) attempts.push({ bin: systemTar, file: tarPath, dest: destDir });
  attempts.push({ bin: "tar", file: tarPath, dest: destDir });

  const file = convert(tarPath);
  const dest = convert(destDir);
  if (file && dest) attempts.push({ bin: "tar", file, dest });

  return attempts;
}

export async function installCompassBundle(
  tarPath: string,
  compassDir: string,
  stagingDir: string,
  backupDir: string,
  expectedSha256: string,
): Promise<void> {
  // Compass uses a separate tarball and extractor path from the CLI ZIP. Reject
  // traversal, links and special filesystem objects before creating staging or
  // invoking tar, preserving the currently installed bundle on failure.
  const archiveBytes = readPinnedArchiveBytes(tarPath);
  verifyPinnedArchiveSha256(archiveBytes, expectedSha256);
  await verifyTarArchive(archiveBytes);
  let lastError: unknown = null;
  for (const attempt of tarAttempts(tarPath, stagingDir)) {
    // Each attempt gets a clean directory: a tar that fails partway still
    // leaves files behind, and the index.html check below would then be
    // answering about the wreckage of an earlier try.
    rmQuiet(stagingDir);
    assertNoSymlinkComponents(stagingDir);
    mkdirSync(stagingDir);
    assertNoSymlinkComponents(stagingDir);
    const previousUmask = process.umask(0o077);
    try {
      execFileSync(
        attempt.bin,
        ["-xzf", "-", "-C", attempt.dest, "--strip-components=1", "-o"],
        // Capture stderr rather than discarding it: this is the step that failed
        // on Windows and it left nothing behind to diagnose.
        { input: archiveBytes, stdio: ["pipe", "ignore", "pipe"] }
      );
      lastError = null;
      break;
    } catch (err) {
      lastError = err;
    } finally {
      process.umask(previousUmask);
    }
  }
  if (lastError) throw lastError;

  // An extract that "succeeded" without producing index.html is not a compass.
  // Swapping it in would replace a working bundle with one findCompassDist
  // rejects, and the caller's version stamp would then tell `ix upgrade` never
  // to try again — the poisoned-stamp failure both installers now avoid.
  if (!existsSync(join(stagingDir, "index.html"))) {
    throw new Error(`archive did not contain index.html (extracted to ${stagingDir})`);
  }

  // compassDir's parent is the install dir. It exists in every real install,
  // but not necessarily in a dev tree that only sets IX_HOME.
  assertNoSymlinkComponents(dirname(compassDir));
  mkdirSync(dirname(compassDir), { recursive: true });
  assertNoSymlinkComponents(dirname(compassDir));
  swapInStagedTree(compassDir, stagingDir, backupDir);
}

/**
 * Clear the scratch directories a compass swap used.
 *
 * `backupDir` goes only once the compass is actually back in place. If the swap
 * tore — the old bundle moved aside, the new one failed to land, and
 * swapInStagedTree's own restore failed too — then the backup holds the only
 * copy of a working compass. Clearing it unconditionally turns a recoverable
 * failure into a permanently broken `ix view`, which is the one outcome the
 * backup exists to prevent. sweepUpgradeOrphans puts it back on the next run.
 */
export function cleanupCompassSwap(compassDir: string, stagingDir: string, backupDir: string): void {
  rmQuiet(stagingDir);
  // index.html, not the directory: a `compass/` holding only a `.version` is a
  // real state — install.ps1 used to create exactly that, and v0.7.0-v0.8.1
  // shipped an empty compass/ — and it is not a compass anyone can serve. A
  // bare existsSync(compassDir) would call that "back in place" and drop a
  // backup the caller had just told the user to go and rescue. Safe on the
  // success path: installCompassBundle proves index.html is there before it
  // swaps, so this is the same test findCompassDist applies.
  const entryPath = join(compassDir, "index.html");
  try {
    assertNoSymlinkComponents(entryPath);
    if (lstatSync(entryPath).isFile()) rmQuiet(backupDir);
  } catch {
    // Unknown, missing or linked entry points do not prove that the new bundle
    // is healthy. Preserve the backup for the next recovery attempt.
  }
}

/**
 * Reclaim `.cli-staging-*` / `.cli-backup-*` and `.compass-staging-*` /
 * `.compass-backup-*` directories left behind by an upgrade that died mid-swap,
 * and put the install or the compass back if either is missing.
 *
 * Each swap has a window between its two renames in which nothing exists at the
 * destination. Ctrl-C, a killed process or a lost machine inside that window
 * terminates without running any catch, so in-process recovery cannot help —
 * and with no `ix` on disk the user cannot run `ix upgrade` to repair it either.
 *
 * The compass gets the same treatment as the CLI rather than a bare delete: its
 * backup is the only copy of a working bundle while the swap is torn, so a
 * sweep that just reclaimed it would turn an interrupted upgrade into a
 * permanently broken `ix view`.
 */
export function sweepUpgradeOrphans(ixHome: string, installDir: string): void {
  const boundary = dirname(ixHome);
  const safeHome = assertNoSymlinkComponents(ixHome, boundary);
  const safeInstallDir = assertNoSymlinkComponents(installDir, boundary);
  if (!isPathWithin(safeHome, safeInstallDir)) {
    throw new Error(`refusing to sweep outside IX_HOME: ${safeInstallDir}`);
  }
  let entries: string[];
  try {
    entries = readdirSync(safeHome);
  } catch {
    return;
  }

  // `intact` decides whether what is at `dest` counts as a real thing or a
  // husk, and it must be the same test the swap's own cleanup applies.
  // cleanupCompassSwap uses `index.html`, not a bare existsSync, and says why:
  // a `compass/` holding only a `.version` is a real state, and a bare
  // existsSync "would call that 'back in place' and drop a backup the caller had
  // just told the user to go and rescue".
  //
  // recover() used a bare existsSync, so the two disagreed on exactly the state
  // that matters: with a husk at dest it declined to restore, and the sweep
  // below then deleted the only working bundle. Preserved by cleanup, destroyed
  // by the sweep. The same reasoning applies to the CLI — a `cli/` with no entry
  // point cannot start and is not an install worth keeping a backup from.
  const preservedBackups = new Set<string>();
  const hasIntactEntry = (directory: string, entry: string): boolean => {
    const entryPath = join(directory, entry);
    try {
      assertNoSymlinkComponents(entryPath);
      return lstatSync(entryPath).isFile();
    } catch {
      return false;
    }
  };
  const recover = (prefixes: string[], dest: string, intact: string, label: string) => {
    const backups = entries.filter((e) => prefixes.some((prefix) => e.startsWith(prefix))).sort().reverse();
    if (hasIntactEntry(dest, intact)) {
      // A healthy destination means these backups are not needed for immediate
      // recovery, but that is not proof that every byte in them is disposable.
      // Preserve every non-empty candidate: a valid entry point does not prove
      // that the backup contains only managed release files. Empty leftovers
      // are still reclaimed by the final sweep.
      for (const candidate of backups) {
        try {
          if (readdirSync(join(safeHome, candidate)).length > 0) preservedBackups.add(candidate);
        } catch {
          preservedBackups.add(candidate);
        }
      }
      return;
    }

    // Backup names are not chronological: POSIX mktemp suffixes are random and
    // the in-CLI updater's PID suffix can be reused. Filesystem timestamps are
    // not a portable ordering contract either (notably across Windows rename
    // semantics). If more than one candidate contains a valid entry point, do
    // not guess which version is newest; preserve every candidate for operator
    // recovery rather than silently restoring a potentially older install.
    const recoverable = backups.filter((candidate) => {
      const backupPath = join(safeHome, candidate);
      try {
        const backupStat = lstatSync(backupPath);
        if (backupStat.isSymbolicLink() || !backupStat.isDirectory()) return false;
        assertNoSymlinkComponents(backupPath);
        return hasIntactEntry(backupPath, intact) || hasIntactEntry(join(backupPath, "payload"), intact);
      } catch {
        return false;
      }
    });
    if (recoverable.length > 1) {
      for (const candidate of backups) preservedBackups.add(candidate);
      console.warn(`  Found multiple intact ${label} backups; preserved them all instead of guessing which version is newest.`);
      return;
    }

    for (const candidate of backups) {
      const backupPath = join(safeHome, candidate);
      try {
        const backupStat = lstatSync(backupPath);
        if (backupStat.isSymbolicLink() || !backupStat.isDirectory()) {
          preservedBackups.add(candidate);
          continue;
        }
        assertNoSymlinkComponents(backupPath);
        // The POSIX installer uses mktemp names (`.cli-backup.<random>`) and
        // stores the previous release root in `payload/`. The in-CLI updater
        // uses `.cli-backup-<pid>` and moves the release root directly. Accept
        // both layouts, but validate the actual entry point (including its final
        // component) before treating either tree as a recoverable installation.
        const nestedPayload = join(backupPath, "payload");
        const restorePath = hasIntactEntry(backupPath, intact)
          ? backupPath
          : hasIntactEntry(nestedPayload, intact)
            ? nestedPayload
            : null;
        if (!restorePath) {
          preservedBackups.add(candidate);
          continue;
        }
        const restoreStat = lstatSync(restorePath);
        if (restoreStat.isSymbolicLink() || !restoreStat.isDirectory()) {
          preservedBackups.add(candidate);
          continue;
        }
        assertNoSymlinkComponents(join(restorePath, intact));
        assertNoSymlinkComponents(dest);
        rmQuiet(dest);
        mkdirSync(dirname(dest), { recursive: true });
        assertNoSymlinkComponents(restorePath);
        assertNoSymlinkComponents(join(restorePath, intact));
        assertNoSymlinkComponents(dest);
        renameSync(restorePath, dest);

        // A POSIX backup is a wrapper around payload/. Remove only the now-empty
        // wrapper; recursive deletion could erase unexpected sibling files that
        // are not part of the managed install. Keep any unselected candidates
        // for a later sweep rather than deleting another possible recovery copy.
        if (restorePath !== backupPath) {
          try { rmdirSync(backupPath); } catch { preservedBackups.add(candidate); }
        }
        for (const other of backups) {
          if (other !== candidate) preservedBackups.add(other);
        }
        console.log(`  Recovered the previous ${label} from ${candidate} (an earlier upgrade was interrupted).`);
        return;
      } catch {
        preservedBackups.add(candidate);
      }
    }

    for (const candidate of backups) preservedBackups.add(candidate);
  };

  recover([".cli-backup-", ".cli-backup."], safeInstallDir, join("cli", "dist", "cli", "main.js"), "install");
  // join(installDir, "compass"), not compassDir(): that follows the process's
  // IX_HOME, and this function takes ixHome as an argument precisely so it can
  // be pointed elsewhere. Using compassDir() would make a test sweeping a temp
  // directory rename its fixture into whatever IX_HOME is current -- the
  // developer's own ~/.ix/cli/compass, outside the test setup. Recovered second because the restore above may be what
  // creates the parent directory it needs.
  recover([".compass-backup-"], join(safeInstallDir, "compass"), "index.html", "compass");

  for (const name of entries) {
    // The download scratch, moved here from os.tmpdir() with #349. It holds a
    // multi-MB archive, and leaving TEMP also left the OS's own cleanup — so an
    // upgrade killed mid-download would park that in ~/.ix forever. These two
    // prefixes are deliberately NOT `-backup-`: `recover()` above renames the
    // last `.cli-backup-*` over the install directory, and a stray archive
    // directory must never be a candidate for that.
    const isDownload =
      name.startsWith(".cli-download-") || name.startsWith(".compass-download-");

    if (
      name.startsWith(".cli-staging-") ||
      name.startsWith(".cli-staging.") ||
      name.startsWith(".cli-backup-") ||
      name.startsWith(".cli-backup.") ||
      name.startsWith(".compass-staging-") ||
      name.startsWith(".compass-backup-") ||
      isDownload
    ) {
      // Never reclaim a directory another live `ix upgrade` is downloading
      // into. While the scratch lived in os.tmpdir() no sweep could match it;
      // moving it under IX_HOME put it in range for the whole 300s curl
      // timeout, so a second upgrade — a second terminal, or bootstrap.sh
      // re-running `ix upgrade` when it finds compass missing — would delete
      // the first run's archive out from under it. On POSIX the unlink
      // succeeds silently and curl still exits 0, so the victim fails at the
      // extract and reports a download it actually completed.
      //
      // Downloads only: staging and backup directories are named `<prefix><pid>`
      // with no trailing segment, so they carry no pid this can read, and
      // widening the guard to them would change reclaim behaviour that is not
      // what this PR is about.
      if (isDownload && isLiveScratch(name)) continue;
      const isBackup =
        name.startsWith(".cli-backup-") ||
        name.startsWith(".cli-backup.") ||
        name.startsWith(".compass-backup-");
      if (isBackup && preservedBackups.has(name)) continue;
      const target = join(safeHome, name);
      if (target === safeInstallDir || !existsSync(target)) continue;
      if (isBackup) {
        const intact = name.startsWith(".compass-backup-") ? "index.html" : join("cli", "dist", "cli", "main.js");
        try {
          const stat = lstatSync(target);
          if (stat.isSymbolicLink() || !stat.isDirectory()) continue;
          const children = readdirSync(target);
          const empty = children.length === 0;
          const nestedOnly = children.length === 1 && children[0] === "payload" && hasIntactEntry(join(target, "payload"), intact);
          if (!empty && !nestedOnly && !hasIntactEntry(target, intact)) continue;
        } catch {
          continue;
        }
      }
      rmQuiet(target);
    }
  }
}

/**
 * Does this scratch directory belong to a process that is still running?
 *
 * Download directories are named `<prefix><pid>-<random>`, so the owner is
 * recoverable from the name alone — no lockfile to leak, and a crashed run
 * leaves a pid that no longer resolves, which is exactly when the sweep should
 * reclaim it. Anything unparseable is treated as dead: the pre-existing naming
 * had no pid, and those must stay collectable.
 *
 * `process.kill(pid, 0)` sends no signal; it only asks whether the process is
 * addressable. EPERM means it exists but belongs to another user, which still
 * counts as live.
 */
export function isLiveScratch(name: string): boolean {
  const pid = Number(/-(\d+)-[^-]*$/.exec(name)?.[1]);
  if (!Number.isInteger(pid) || pid <= 0) return false;
  if (pid === process.pid) return true;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === "EPERM";
  }
}

/**
 * Create the scratch directory an upgrade downloads into, having first
 * reclaimed whatever an interrupted run left behind.
 *
 * The two steps live in one function because their **order** is load-bearing
 * and was otherwise only a comment. `sweepUpgradeOrphans` now reclaims
 * `.cli-download-*` and `.compass-download-*`, so running it *after* the
 * scratch is created deletes the archive that is about to be extracted — which
 * breaks every upgrade on every platform, not just the Windows one #349 is
 * about. The old call sat between the download and the extract, safe only
 * while the scratch lived in `os.tmpdir()`; moving the downloads under IX_HOME
 * is what made the position matter. Sweeping first also puts an interrupted
 * install back even when the download then fails.
 *
 * `mkdirSync` first because `mkdtemp` needs the parent to exist, and a first
 * upgrade after a manual install can reach here before anything has created it.
 *
 * The pid goes in the name so a *concurrent* upgrade's sweep can tell this
 * directory is still in use — see isLiveScratch. Sweeping first protects this
 * run from itself; the pid protects it from the other one.
 */
export function prepareDownloadDir(ixHome: string, installDir: string, prefix: string): string {
  if (!/^\.[A-Za-z0-9._-]+-$/.test(prefix)) throw new Error(`invalid upgrade scratch prefix: ${prefix}`);
  const boundary = dirname(ixHome);
  const safeHome = assertNoSymlinkComponents(ixHome, boundary);
  mkdirSync(safeHome, { recursive: true });
  assertNoSymlinkComponents(safeHome, boundary);
  sweepUpgradeOrphans(safeHome, installDir);
  // mkdtemp appends its own randomness, so the shape is `<prefix><pid>-<rand>`
  // and isLiveScratch's `-<digits>-<rand>` match finds the pid.
  return mkdtempSync(join(safeHome, `${prefix}${process.pid}-`));
}

/**
 * Repoint the Windows launchers at the newly installed tree.
 *
 * Only Windows needs this. install.sh writes an *absolute* path into the shim
 * on Windows (`$INSTALL_DIR/cli/dist/cli/main.js`) but on POSIX writes
 * `exec "$INSTALL_DIR/ix"`, which resolves through the install directory itself
 * and so never goes stale — rewriting that one would be churn at best, and at
 * worst fails on a root-owned /usr/local/bin that the user cannot write.
 *
 * That Windows path used to carry the release version in it
 * (`ix-<VERSION>-windows-amd64/`), which is why refreshing it mattered so much.
 * Both installers now lay the tree down flat, so it no longer changes between
 * releases — but the shim is still rewritten, because an install made by an
 * older script still has the version-encoded form on disk and nothing else
 * would ever repoint it.
 *
 * On Windows three shims exist, not two:
 *   - `%IX_HOME%\bin\ix.cmd`      written by install.ps1
 *   - `/usr/local/bin/ix`         written by install.sh when that dir is writable
 *   - `~/.local/bin/ix`           written by install.sh otherwise
 *
 * install.sh picks one of the latter two via pick_bin_dir() and *deletes* the
 * other as a stale duplicate, so refreshing a hard-coded `~/.local/bin/ix`
 * recreates the copy it removed while leaving the live one pointing into the
 * version directory the swap just deleted. Refresh whichever already exist.
 *
 * Returns a list of human-readable problems; empty means everything on PATH now
 * points at the new install.
 */
function refreshLaunchers(installDir: string, installedRoot: string, isWindows: boolean): string[] {
  if (!isWindows) return [];
  const problems: string[] = [];
  const entryPath = join(installedRoot, "cli", "dist", "cli", "main.js");

  {
    const cmdShim = join(ixHome(), "bin", "ix.cmd");
    // Mirror install.ps1's *relative* form (`%~dp0..\cli\<dir>\ix.cmd`) rather
    // than embedding an absolute path. %~dp0 is expanded by cmd.exe at run
    // time, so the user's profile directory never has to survive a round trip
    // through a batch file's encoding — an absolute path written as "ascii"
    // silently corrupts any non-ASCII home (C:\Users\José\...) and produces a
    // launcher that points nowhere.
    const dirName = installedRoot === installDir ? "" : basename(installedRoot);
    if (dirName && !SAFE_DIR_NAME.test(dirName)) {
      problems.push(`refused to write ${cmdShim}: unsafe directory name ${JSON.stringify(dirName)}`);
    } else {
      const inner = dirName ? `%~dp0..\\cli\\${dirName}\\ix.cmd` : `%~dp0..\\cli\\ix.cmd`;
      try {
        // Leave a contributor's dev shim alone. scripts/dev/setup.sh points
        // this same file at their working tree; silently repointing it at the
        // released build makes their rebuilds appear to do nothing. This is the
        // convention the @ix/pro refresh below already follows.
        //
        // Read-or-default rather than existsSync-then-read: guarding a write
        // with an existence check is a TOCTOU (CodeQL js/file-system-race).
        let existing = "";
        try {
          existing = readFileSync(cmdShim, "utf-8");
        } catch {
          /* no shim yet — install.ps1 has not run on this machine */
        }
        if (existing && !existing.includes("%~dp0..\\cli\\") && !existing.includes(installDir)) {
          console.log("  Left your dev ix.cmd shim untouched (re-run scripts/dev/setup.sh to repoint it).");
        } else {
          mkdirSync(dirname(cmdShim), { recursive: true });
          writeFileSync(cmdShim, windowsShimBody(inner), "ascii");
        }
      } catch (err) {
        problems.push(`${cmdShim}: ${(err as Error).message}`);
      }
    }
  }

  // The bash shim install.sh writes under Git Bash / MSYS, which also carries
  // the version-encoded path. pick_bin_dir() puts it in whichever of these two
  // it chose, so refresh the one that is actually there.
  let jsPath = entryPath;
  try {
    jsPath = execFileSync("cygpath", ["-u", entryPath], { encoding: "utf-8" }).trim();
  } catch {
    /* use the windows path */
  }
  const body = `#!/usr/bin/env bash\nexec node "${jsPath}" "$@"\n`;
  const candidates = ["/usr/local/bin/ix", join(homedir(), ".local", "bin", "ix")];

  for (const target of candidates) {
    // Probe by reading rather than existsSync-then-write, which is a TOCTOU
    // (CodeQL js/file-system-race). Only refresh a shim that is already there:
    // creating one install.sh chose not to create would put a second,
    // competing `ix` on PATH.
    try {
      readFileSync(target);
    } catch {
      continue;
    }
    try {
      writeFileSync(target, body, { mode: 0o755 });
    } catch (err) {
      problems.push(`${target}: ${(err as Error).message}`);
    }
  }
  return problems;
}

function detectPlatform(): string {
  let os: string;
  if (process.platform === "darwin") os = "darwin";
  else if (process.platform === "win32") os = "windows";
  else os = "linux";
  const arch = process.arch === "arm64" ? "arm64" : "amd64";
  return `${os}-${arch}`;
}

/**
 * Check for updates (non-blocking, cached for 1 hour).
 * Call this from other commands to notify users.
 */
/**
 * Whether the background update check should run for this invocation.
 *
 * The notice it can print is four or five lines on stderr, and it fires on
 * ordinary commands. That is fine for a person at a terminal and wrong for
 * everything else: an agent runs `ix <cmd> 2>&1`, so the notice lands at the
 * top of every tool result it reads, and it led 100% of the `ix` calls in a
 * recorded benchmark. A script or a CI log gets the same treatment.
 *
 * Skipping the check rather than only the print also drops the unawaited
 * network fetch, which is what delays process exit on an otherwise local
 * command.
 *
 * `--format` is read straight from argv because this runs before commander has
 * parsed anything; an unparseable or absent value just leaves the check on.
 */
export function updateCheckEnabled(
  argv: readonly string[],
  env: NodeJS.ProcessEnv,
  stderrIsTerminal: boolean,
): boolean {
  // `upgrade` reports versions itself, `mcp` speaks JSON-RPC on stdio
  // where a stray notice is a protocol error, and `install` asks questions on
  // stderr that a notice arriving mid-prompt would break up.
  if (argv[0] === "upgrade" || argv[0] === "mcp" || argv[0] === "install") return false;
  if (envFlag("IX_MCP_CHILD", env)) return false;
  if (envFlag("IX_NO_UPDATE_CHECK", env)) return false;
  if (!stderrIsTerminal) return false;
  const format = requestedFormat(argv);
  if (format !== undefined && format !== "text") return false;
  return true;
}

function requestedFormat(argv: readonly string[]): string | undefined {
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--format") return argv[i + 1];
    if (arg !== undefined && arg.startsWith("--format=")) return arg.slice("--format=".length);
  }
  return undefined;
}

/** Per-request bound for the background check on ordinary commands. */
const BACKGROUND_CHECK_TIMEOUT_MS = 5_000;

export async function checkForUpdate(): Promise<void> {
  const current = getCurrentVersion();
  const cache = readCache();

  if (cache && Date.now() - cache.checkedAt < 3600_000) {
    const hasCliUpdate = isNewer(cache.latest, current);
    const hasCompassUpdate = shouldOfferCompassUpgrade(cache.compassLatest);
    const hasBackendUpdate = backendUpdateAvailable(
      cache.backendLatest,
      getTrackedVersion(backendVersionFile()),
    );
    if (hasCliUpdate || hasCompassUpdate || hasBackendUpdate) {
      printUpdateNotice(current, cache.latest, !!hasCompassUpdate, !!hasBackendUpdate);
    }
    return;
  }

  // Returned so a caller (or a test) can wait for it; main.ts does not. The
  // fetches are short: nothing awaits them, but an open request still keeps
  // the process alive after the command's output, and 30 s of that on every
  // command behind a stalling proxy is a hang.
  return Promise.all([
    fetchLatestRelease(GITHUB_REPO, BACKGROUND_CHECK_TIMEOUT_MS),
    fetchLatestRelease(COMPASS_DIST_REPO, BACKGROUND_CHECK_TIMEOUT_MS),
    fetchLatestRelease(MEMORY_LAYER_DIST_REPO, BACKGROUND_CHECK_TIMEOUT_MS),
  ]).then(([latest, compassLatest, backendLatest]) => {
    if (!latest) {
      // Record the attempt anyway, keeping whatever was known. Without it a
      // failed check (GitHub blocked, rate-limited, offline) was retried by
      // every command: three more requests against a 60/hour unauthenticated
      // limit each time, which kept a rate-limited user rate-limited.
      writeCache(cache?.latest ?? current, cache?.compassLatest, cache?.backendLatest);
      return;
    }
    writeCache(latest, compassLatest ?? undefined, backendLatest ?? undefined);
    const hasCliUpdate = isNewer(latest, current);
    const hasCompassUpdate = shouldOfferCompassUpgrade(compassLatest ?? undefined);
    const hasBackendUpdate = backendUpdateAvailable(
      backendLatest ?? undefined,
      getTrackedVersion(backendVersionFile()),
    );
    if (hasCliUpdate || hasCompassUpdate || hasBackendUpdate) {
      printUpdateNotice(current, latest, !!hasCompassUpdate, !!hasBackendUpdate);
    }
  }).catch(() => {
    // Best-effort background check: it must never affect the command the user
    // actually ran. Without this catch the floating promise would reach the
    // process-level unhandledRejection handler and abort an otherwise
    // successful command.
  });
}

function printUpdateNotice(
  current: string,
  latest: string,
  compassUpdate?: boolean,
  backendUpdate?: boolean
): void {
  // Erase whatever progress frame is mid-render before printing over it. There
  // is no such frame when stderr is not a terminal, so this would be 82 bytes
  // of padding and two carriage returns deposited straight into the captured
  // output — and this notice fires on ordinary commands, so it leaked into
  // redirected output that had no progress bar to begin with.
  if (canRenderProgress()) process.stderr.write("\r" + " ".repeat(80) + "\r");
  console.error("");
  if (isNewer(latest, current)) {
    console.error(chalk.yellow(`  Update available: ${current} → ${latest}`));
  }
  if (compassUpdate) {
    console.error(chalk.yellow("  Compass update available"));
  }
  if (backendUpdate) {
    console.error(chalk.yellow("  Backend update available"));
  }
  console.error(chalk.dim("  Run: ix upgrade"));
  console.error("");
}

/**
 * How `ix upgrade` signs off.
 *
 * `--check` answers exactly one question — is there anything to install? — and
 * the closing line was `[ok] ix is up to date` unconditionally, so it answered
 * it wrong for every user who was behind. It printed two lines under
 * `New CLI version available: 0.10.0` and contradicted it (#476). GA moving
 * /releases/latest is what made that the common case rather than a rare one.
 *
 * An install run keeps the flat line, and that is not an oversight: by the time
 * it prints, every branch that added to `outstanding` has already acted on it,
 * so there the list says what was found and handled, not what is left. Reusing
 * it there would report the work that just succeeded as still pending. What it
 * must not do is sign off `[ok]` over a step that FAILED -- a pull, a restart,
 * the compass install -- which `failures` reports ahead of everything else.
 */
export function closingStatus(
  check: boolean | undefined,
  outstanding: readonly string[],
  failures: readonly string[] = [],
): { upToDate: true; failed?: false } | { upToDate: false; failed?: boolean; summary: string } {
  // A step that failed outranks everything: the run is neither up to date nor
  // merely behind.
  if (failures.length > 0) {
    return { upToDate: false, failed: true, summary: failures.join(", ") };
  }
  if (check && outstanding.length > 0) {
    return { upToDate: false, summary: outstanding.join(", ") };
  }
  return { upToDate: true };
}

export function registerUpgradeCommand(program: Command): void {
  program
    .command("upgrade")
    .description("Upgrade ix CLI, backend, and components to the latest version")
    .option("--check", "Only check for updates, don't install")
    .action(async (opts: { check?: boolean }) => {
      const current = getCurrentVersion();
      console.log(`Current version: ${current}`);
      console.log("Checking for updates...");

      const [latest, compassLatest, backendLatest] = await Promise.all([
        fetchLatestRelease(GITHUB_REPO),
        fetchLatestRelease(COMPASS_DIST_REPO),
        fetchLatestRelease(MEMORY_LAYER_DIST_REPO),
      ]);

      if (!latest) {
        console.error("[error] Could not reach GitHub to check for updates.");
        process.exit(1);
      }

      // Reclaim orphans and restore an interrupted swap once, up front, for
      // every real `ix upgrade`.
      //
      // Both other sweep calls sit behind "something needs updating" — one
      // inside the CLI branch, one inside the compass branch. That was already
      // fragile, and #376 tightened the compass gate to skip release-bundled
      // compasses entirely, so on a healthy current install *neither* fires and
      // nothing is ever reclaimed. The archives this PR teaches the sweep about
      // are multi-MB, and the whole reason for sweeping them is that leaving
      // os.tmpdir() also left the OS's own cleanup — a sweep that only runs when
      // an update happens to be available does not deliver that.
      //
      // Cheap when there is nothing to do: one readdir of ~/.ix. The calls
      // inside prepareDownloadDir stay, because that is where the
      // sweep-before-scratch ordering is enforced; they simply find nothing.
      if (!opts.check) sweepUpgradeOrphans(ixHome(), join(ixHome(), "cli"));

      // ── CLI upgrade ──────────────────────────────────────────────────
      // What is still outstanding when the command ends. Only meaningful under
      // --check: an install pass acts on each of these as it goes, so there the
      // list describes what was found, not what is left. See the closing line.
      const outstanding: string[] = [];
      // Steps an install run attempted and could not complete. Each one printed
      // its own `[!!]` line and the run carried on -- then closed with `[ok] ix
      // is up to date` and exit 0, which is what a script or a user skimming
      // the last line believed.
      const failures: string[] = [];
      // A Homebrew install whose CLI this run declined to touch. The closing
      // line must not then say "[ok] ix is up to date" under the brew hint.
      let cliLeftToBrew = false;

      const cliUpToDate = !isNewer(latest, current);
      if (cliUpToDate) {
        console.log(`[ok] CLI already on the latest version (${current})`);
      } else {
        outstanding.push(`CLI ${current} → ${latest}`);
        console.log(`New CLI version available: ${chalk.green(latest)}`);

        if (!opts.check && homebrewInstall(process.argv[1] ?? "")) {
          // Unpacking a release over a Homebrew keg would replace files brew
          // owns, and the next `brew upgrade` would undo it. Brew updates it.
          cliLeftToBrew = true;
          console.log(`  This ix was installed with Homebrew. Update it with: ${chalk.cyan("brew upgrade ix")}`);
        } else if (!opts.check) {
          const platform = detectPlatform();
          const isWindows = platform.startsWith("windows");
          const archiveName = isWindows
            ? `ix-${latest}-${platform}.zip`
            : `ix-${latest}-${platform}.tar.gz`;
          const url = `https://github.com/${GITHUB_ORG}/${GITHUB_REPO}/releases/download/v${latest}/${archiveName}`;
          const installDir = join(ixHome(), "cli");

          // Under IX_HOME, not os.tmpdir(). #349 is a Windows install that died
          // because TEMP arrived in 8.3 short form (`C:\Users\WIN10\~1\...`) on
          // a profile named `C:\Users\Win 10`, and setting TEMP to a path
          // without a space let the same install finish. install.ps1 was moved
          // off TEMP for that; `ix upgrade` stages through os.tmpdir(), which on
          // Windows *is* TEMP verbatim, so the same hazard was left live on the
          // upgrade path — where it breaks an install that already works.
          //
          // IX_HOME comes from USERPROFILE in its long form. prepareDownloadDir
          // also reclaims anything an interrupted upgrade left behind, and must
          // do so before the scratch exists — see its docstring.
          const tmpDirRaw = prepareDownloadDir(ixHome(), installDir, ".cli-download-");
          const tmpFile = join(tmpDirRaw, archiveName);

          console.log(`Downloading ix ${latest} for ${platform}...`);

          let archiveSha256: string;
          try {
            // Checked against the release's published .sha256 before anything
            // extracts or runs it; a missing checksum fails closed.
            archiveSha256 = downloadVerified(url, tmpFile, { timeoutMs: 300000, progress: true });
          } catch (err) {
            if (err instanceof ChecksumError) {
              console.error(`[error] ${err.message}`);
              console.error("  The download was not installed. Your existing install is untouched.");
              rmQuiet(tmpDirRaw);
              process.exit(1);
            }
            console.error(`[error] Failed to download ${url}`);
            console.error("  You can also upgrade manually:");
            console.error(
              `  curl -fsSL https://raw.githubusercontent.com/${GITHUB_ORG}/${GITHUB_REPO}/main/scripts/install/install.sh | bash`
            );
            // rmQuiet, not a bare rmSync: this directory now lives under the
            // user profile rather than TEMP, where an AV or indexer handle on
            // the archive curl just wrote is routine — and a throw here would
            // replace the actionable message above with a raw EPERM.
            rmQuiet(tmpDirRaw);
            process.exit(1);
          }

          // Provenance, when the GitHub CLI is there to check it. Reported, not
          // enforced: the checksum above is the gate (see verifyAttestation).
          const attestation = verifyAttestation(tmpFile, `${GITHUB_ORG}/${GITHUB_REPO}`);
          if (attestation.status === "verified") {
            console.log("[ok] Checksum and build provenance verified");
          } else {
            console.log("[ok] Checksum verified");
            const [ghCmd, ghArgs] = attestationCommand(archiveName, `${GITHUB_ORG}/${GITHUB_REPO}`);
            if (attestation.status === "failed") {
              console.error(`[!!] Build provenance could not be verified: ${attestation.detail}`);
            }
            console.log(chalk.dim(`  To check build provenance yourself: ${ghCmd} ${ghArgs.join(" ")}`));
          }

          console.log("Installing...");

          // Extract into a staging directory beside the install, verify the
          // result actually runs, and only then swap it in. The previous order
          // was rmSync(installDir) *first*, so any extraction failure left the
          // user with no CLI at all. The shared ZIP/TAR extractors now avoid
          // platform-specific external ZIP tools and bind extraction to the
          // checksum-authenticated snapshot. Staging lives under IX_HOME rather
          // than the temp dir so the swap is a same-filesystem rename.
          const stagingDir = join(ixHome(), `.cli-staging-${process.pid}`);
          const cleanupStaging = () => {
            rmQuiet(stagingDir);
            rmQuiet(tmpDirRaw);
          };

          try {
            await extractReleaseArchive(tmpFile, stagingDir, isWindows, `ix-${latest}-${platform}`, archiveSha256);
          } catch (err) {
            console.error("[error] Failed to extract CLI update.");
            console.error(`  ${(err as Error).message}`);
            console.error("  Your existing install is untouched.");
            cleanupStaging();
            process.exit(1);
          }

          // Windows zips nest under ix-<version>-<platform>/; POSIX tarballs are
          // already flattened by --strip-components. Resolve either shape.
          const stagedRoot = resolveStagedRoot(stagingDir, isWindows);
          const stagedEntry = join(stagedRoot, "cli", "dist", "cli", "main.js");
          if (!existsSync(stagedEntry)) {
            console.error("[error] Downloaded archive did not contain the expected CLI entry point.");
            console.error(`  Expected: ${stagedEntry}`);
            console.error("  Your existing install is untouched.");
            cleanupStaging();
            process.exit(1);
          }

          // Actually start the staged CLI before trusting it. existsSync on
          // main.js cannot distinguish a good tree from a truncated extraction
          // or a tarball whose node_modules is missing a lazily-required
          // module — and the working install is about to be deleted, so this is
          // the last point at which that is recoverable.
          try {
            execFileSync(process.execPath, [stagedEntry, "--version"], {
              stdio: ["ignore", "ignore", "pipe"],
              timeout: 120000,
            });
          } catch (err) {
            const e = err as Error & { stderr?: Buffer | string };
            console.error("[error] The downloaded CLI did not run.");
            console.error(`  ${String(e.stderr || "").trim() || e.message}`);
            console.error("  Your existing install is untouched.");
            cleanupStaging();
            process.exit(1);
          }

          // Move the old install aside rather than deleting it outright, so a
          // failure part-way through the swap can put it back instead of
          // leaving the user with nothing.
          const backupDir = join(ixHome(), `.cli-backup-${process.pid}-${randomUUID()}`);
          try {
            // installStagedTree owns the staged-root resolution. It swaps in the
            // *inner* directory on Windows, so the zip's ix-<version>-<platform>/
            // wrapper does not get reproduced inside cli\ — which is what put
            // compass at cli\ix-<version>-<platform>\compass while compassDir()
            // and findCompassDist only ever read cli\compass. One shape on every
            // platform, and one function a test can hold to that.
            installStagedTree(installDir, stagingDir, backupDir, isWindows);
          } catch (err) {
            console.error("[error] Failed to install the CLI update.");
            console.error(`  ${(err as Error).message}`);
            if (existsSync(installDir)) {
              console.error("  Your existing install is untouched.");
            } else {
              // The restore inside swapInStagedTree could not put it back.
              // Say where the surviving copy is — otherwise the user cannot
              // tell that the install is gone rather than merely unchanged.
              console.error(`  Your previous install is still at: ${backupDir}`);
              console.error(`  Rename that directory to ${installDir} to restore it, or reinstall:`);
              console.error(
                `  curl -fsSL https://raw.githubusercontent.com/${GITHUB_ORG}/${GITHUB_REPO}/main/scripts/install/install.sh | bash`
              );
            }
            cleanupStaging();
            process.exit(1);
          }
          rmQuiet(tmpDirRaw);

          // Repoint every launcher on PATH at the new install. This is not
          // best-effort any more: the tree the old shims named has just been
          // deleted, so a shim left stale is a CLI that no longer starts.
          const installedRoot = (isWindows ? soleChildDir(installDir) : null) ?? installDir;
          const shimProblems = refreshLaunchers(installDir, installedRoot, isWindows);
          if (shimProblems.length > 0) {
            console.error("[error] Installed the update but could not repoint the launcher:");
            for (const p of shimProblems) console.error(`  ${p}`);
            console.error("  Re-run the installer to repair it:");
            console.error(
              `  curl -fsSL https://raw.githubusercontent.com/${GITHUB_ORG}/${GITHUB_REPO}/main/scripts/install/install.sh | bash`
            );
            process.exit(1);
          }

          console.log(`[ok] Upgraded ix: ${current} → ${latest}`);
        }
      }

      // ── Pro plugin refresh (entitlement-gated, OSS-safe) ─────────────
      // @ix/pro is an optional private plugin installed OUTSIDE ~/.ix/cli, at
      // ~/.ix/node_modules, so it survives the wholesale rmSync(~/.ix/cli) above
      // (KNOWN_ISSUES #27). Runs regardless of whether the CLI itself updated, so
      // a single `ix upgrade` keeps both in sync. Behaviour by install shape:
      //   - real install present  -> npm update it (tracks CLI releases)
      //   - dev symlink present    -> leave it (the dev rebuilds their own repo)
      //   - absent (OSS users)     -> do nothing, print nothing; Pro stays invisible
      if (!opts.check) {
        const proDir = join(ixHome(), "node_modules", "@ix", "pro");
        let proPresent = false;
        let proIsLink = false;
        try {
          proPresent = existsSync(proDir);
          proIsLink = proPresent && lstatSync(proDir).isSymbolicLink();
        } catch { /* treat as absent */ }
        if (proPresent && !proIsLink) {
          try {
            console.log("Refreshing @ix/pro...");
            execFileSync("npm", ["update", "--prefix", ixHome(), "@ix/pro"], {
              stdio: "ignore",
              timeout: 120000,
            });
            console.log("[ok] @ix/pro refreshed");
          } catch {
            failures.push("@ix/pro refresh");
            console.error("[!!] Could not refresh @ix/pro. Run: npm update --prefix ~/.ix @ix/pro");
          }
        }
      }

      // ── Backend (memory-layer) upgrade ───────────────────────────────
      const backendCurrent = getTrackedVersion(backendVersionFile());
      const backendComposeFile = join(ixHome(), "backend", "docker-compose.yml");
      let backendImageChanged = false;
      const backendUpgradeNeeded = !!backendLatest && backendUpdateAvailable(backendLatest, backendCurrent);
      const backendUpgradeSkipped = !opts.check && !backendComposeAllowsUpgrade(backendComposeFile);

      if (backendUpgradeNeeded) {
        outstanding.push(`backend ${backendCurrent === "0.0.0" ? "none" : backendCurrent} → ${backendLatest}`);
        console.log(
          `Backend update available: ${backendCurrent === "0.0.0" ? "none" : backendCurrent} → ${chalk.green(backendLatest)}`
        );
      }

      if (backendUpgradeSkipped) {
        console.log(
          chalk.yellow(
            `[!!] Backend not upgraded: ${backendComposeFile} does not track ${BACKEND_IMAGE}:latest.`
          )
        );
        console.log(chalk.dim("     Left the compose file and backend version stamp unchanged."));
      }

      if (backendUpgradeNeeded) {
        if (!opts.check && !backendUpgradeSkipped) {
          console.log("Pulling latest backend image...");
          try {
            execFileSync(
              "docker",
              ["pull", "ghcr.io/ix-infrastructure/ix-memory-layer:latest"],
              { stdio: "inherit", timeout: 120000 }
            );
            // The pull succeeded, so the image DID change: say so, and keep
            // backendImageChanged true — it gates the Ix#271 re-map nudge, and
            // suppressing that would leave a new engine reading a graph written
            // by the old one, which fails by returning empty rather than by
            // erroring.
            //
            // A failed stamp is reported on its own line rather than thrown.
            // Throwing lands in the bare catch below, which says the PULL
            // failed and to run `ix docker restart` — a false diagnosis for a
            // read-only IX_HOME, and one that discards the only message naming
            // the real cause.
            backendImageChanged = true;
            console.log(`[ok] Backend image updated to ${backendLatest}`);
            if (!writeVersionStamp(backendVersionFile(), backendLatest)) {
              console.error(chalk.yellow(stampFailureMessage()));
            }
          } catch {
            failures.push("backend image pull");
            console.error("[!!] Could not pull latest backend image. Run: ix docker restart");
          }

          // Restart backend if running
          let backendRunning = false;
          try {
            execFileSync("curl", ["-sf", `${DEFAULT_ENDPOINT}/v1/health`], {
              stdio: "ignore",
              timeout: 3000,
            });
            backendRunning = true;
          } catch {
            // Backend not running, that's fine
          }
          if (backendRunning && existsSync(backendComposeFile)) {
            console.log("Restarting backend...");
            try {
              execFileSync(
                "docker",
                // The same env and override files `ix docker start` uses, or the
                // restart would drop the local token and a published Arango port.
                [...backendComposeArgs(backendComposeFile, { writeEnv: true }), "up", "-d", "--pull", "always"],
                { stdio: "inherit" }
              );
              console.log("[ok] Backend restarted with latest image");
            } catch {
              // The backend WAS running, so this is a failed restart, not the
              // "not running" case the old shared catch reported it as.
              failures.push("backend restart");
              console.error("[!!] Could not restart the backend. Run: ix docker restart");
            }
          }
        }
      } else if (backendLatest && !backendUpgradeSkipped) {
        console.log(`[ok] Backend already on the latest version (${backendCurrent})`);
      } else if (!backendLatest) {
        console.log("[--] Could not check backend version");
      }

      // ── Backend running-image verification (Ix#270) ──────────────────
      // The version stamp above only reflects what was last pulled, not what is
      // actually running. Inspect the live container so a stale local/dev image
      // is surfaced even when the stamp reads current.
      if (!opts.check && !backendUpgradeSkipped) {
        const imageStatus = checkBackendImage();
        if (imageStatus.kind === "local-build") {
          console.log(
            chalk.yellow(
              `[!!] Backend container is a local build (${imageStatus.container.imageRef}), not the released image.`
            )
          );
          console.log(chalk.dim("     Run: ix docker stop && ix docker start  (pulls " + BACKEND_IMAGE + ":latest)"));
        } else if (imageStatus.kind === "digest-mismatch") {
          console.log(chalk.yellow("[!!] Backend container is running an older image digest than :latest."));
          console.log(chalk.dim("     Run: ix docker stop && ix docker start  (pulls the released image)"));
        } else if (imageStatus.kind === "ok" && isNonStandardBackend(imageStatus.container)) {
          console.log(
            chalk.yellow(
              `[!!] Backend is served by a non-standard compose project (${imageStatus.container.composeProject ?? "unknown"}), not ~/.ix/backend.`
            )
          );
        }
      }

      // ── Re-map prompt after a backend update (Ix#271) ────────────────
      // A graph written by the previous engine may lack fields the new read
      // paths filter on (workspace_id/system_id), so scoped reads return empty
      // until the user re-maps. Nudge them once, right after the image changes.
      if (backendImageChanged) {
        console.log("");
        console.log(chalk.yellow("  Backend engine updated. Re-map your repositories so the graph matches:"));
        console.log(chalk.dim("    ix map ."));
      }

      // ── Compass upgrade ──────────────────────────────────────────────
      const compassCurrent = getInstalledCompassVersion();
      if (shouldOfferCompassUpgrade(compassLatest ?? undefined)) {
        outstanding.push(
          `Compass ${compassCurrent === "0.0.0" ? "none" : compassCurrent} → ${compassLatest}`
        );
        console.log(
          `Compass update available: ${compassCurrent === "0.0.0" ? "none" : compassCurrent} → ${chalk.green(compassLatest)}`
        );

        if (!opts.check) {
          // Sweep here too, not only in the CLI branch above. That call sits
          // behind "the CLI itself needs updating", so on a machine already on
          // the latest CLI it never runs — and this block is about to create
          // the very scratch directories it reclaims. Without this, a compass
          // swap interrupted on a current install stays torn until the *next*
          // CLI release, which is the one moment the user cannot wait for: the
          // backup may hold their only compass. Idempotent when the CLI branch
          // already ran, since it finds nothing left. (installDir is scoped to
          // that branch; compassDir()'s parent is the same directory.)
          //
          // Under IX_HOME for the same reason as the CLI download above (#349),
          // and swept before the scratch exists for the same reason too.
          const compassUrl = `https://github.com/${GITHUB_ORG}/${COMPASS_DIST_REPO}/releases/download/v${compassLatest}/compass-${compassLatest}.tar.gz`;
          const compassTmp = prepareDownloadDir(
            ixHome(),
            dirname(compassDir()),
            ".compass-download-",
          );
          const compassTar = join(compassTmp, `compass-${compassLatest}.tar.gz`);

          // Which step failed decides where to look: a download failure is a
          // network, URL or proxy problem; an extract failure is a local tar
          // problem. One `catch` reporting both as "could not download" sent a
          // Windows investigation at the wrong half — and `tar` ran with stdio
          // "ignore", so the only step that had actually failed was also the
          // one that printed nothing at all.
          const compassStaging = join(ixHome(), `.compass-staging-${process.pid}-${randomUUID()}`);
          const compassBackup = join(ixHome(), `.compass-backup-${process.pid}-${randomUUID()}`);
          let stage = "download";
          try {
            try {
              const compassSha256 = downloadVerified(compassUrl, compassTar, { timeoutMs: 60000 });
              stage = "extract";
              await installCompassBundle(compassTar, compassDir(), compassStaging, compassBackup, compassSha256);
            } catch (err) {
              if (err instanceof ChecksumError) stage = "checksum";
              throw err;
            }
            // Its own stage: a failure here is a bundle that installed fine and
            // did not get stamped, which is not an extract problem and should
            // not be reported as one.
            stage = "stamp";
            // A bare dist release number. Dist needs no marker: bare *is* the
            // dist form, it is what every shipped CLI already expects to find
            // here, and this number really is in the ix-compass-dist series —
            // which is the series the next run will compare it against
            // (parseCompassStamp, #376).
            writeFileSync(compassVersionFile(), `${compassLatest}\n`);
            console.log(`[ok] Compass upgraded to ${compassLatest}`);
          } catch (err) {
            failures.push(`compass ${stage}`);
            console.error(`[!!] Compass ${stage} failed: ${describeExecFailure(err)}`);
            // Whether this is a degraded upgrade or a broken `ix view` depends
            // on what survived, and only the second is worth alarming about.
            // getInstalledCompassVersion reports "0.0.0" for a bundle with no
            // stamp beside it, so read the disk rather than quoting a version.
            if (existsSync(join(compassDir(), "index.html"))) {
              console.error(`     ix view keeps working on the compass already installed (source: ${compassUrl})`);
            } else if (existsSync(compassBackup)) {
              // swapInStagedTree moved the old compass aside and then could not
              // put it back, so this is the only copy left. Name it rather than
              // letting the cleanup below take it, exactly as the CLI swap does.
              console.error(`     Your previous compass is still at: ${compassBackup}`);
              console.error(`     Rename that directory to ${compassDir()} to restore ix view, or re-run ix upgrade.`);
            } else {
              console.error(`     ix view stays unavailable until this succeeds (source: ${compassUrl})`);
            }
          }
          cleanupCompassSwap(compassDir(), compassStaging, compassBackup);
          // rmQuiet, not a bare rmSync — same reason as the CLI download above,
          // and this one runs on the *success* path. A throw here escapes the
          // action, so writeCache() below never runs and the "update available"
          // notice keeps firing for the compass just installed.
          rmQuiet(compassTmp);
        }
      } else if (compassLatest && readCompassStamp().source === "release") {
        // Not "already latest" — it is a different series. Say what it is, so
        // nobody reads a bundled 0.9.2 as a compass version and files #376 again.
        console.log(
          `[ok] Compass is the build bundled with Ix ${compassCurrent} (ix-compass-dist ${compassLatest} not applied)`
        );
      } else if (compassLatest) {
        console.log(`[ok] Compass already on the latest version (${compassCurrent})`);
      } else {
        console.log("[--] Could not check compass version");
      }

      // ── Update cache with all latest versions ────────────────────────
      writeCache(latest, compassLatest ?? undefined, backendLatest ?? undefined);

      console.log("");
      // Two independent reasons the run may not end clean, and they cannot
      // both apply: `backendUpgradeSkipped` and `cliLeftToBrew` require an
      // install run, while `closingStatus` only reports outstanding work under
      // `--check`. The declined steps are checked first because they describe
      // work this run declined to do, which outranks work it merely found.
      const closing = closingStatus(opts.check, outstanding, failures);
      if (closing.failed) {
        console.log(`[!!] ix upgrade did not complete: ${closing.summary} failed (see above)`);
        process.exitCode = 1;
      } else if (cliLeftToBrew || backendUpgradeSkipped) {
        if (cliLeftToBrew) console.log("[!!] ix upgrade finished with the CLI unchanged: run brew upgrade ix");
        if (backendUpgradeSkipped) console.log("[!!] ix upgrade finished with the backend unchanged");
      } else if (closing.upToDate) {
        console.log("[ok] ix is up to date");
      } else {
        console.log(chalk.yellow(`[!!] Update available: ${closing.summary}`));
        console.log(chalk.dim("  Run: ix upgrade"));
      }
    });
}
