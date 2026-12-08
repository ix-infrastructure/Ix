// Copyright 2026 Ix Infrastructure Inc.

import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  mkdtempSync,
  mkdirSync,
  writeFileSync,
  rmSync,
  renameSync,
  existsSync,
  readFileSync,
  symlinkSync,
  chmodSync,
} from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";

import {
  cleanupCompassSwap,
  installCompassBundle,
  extractReleaseArchive,
  sweepUpgradeOrphans,
  systemTarPath,
  tarAttempts,
} from "../commands/upgrade.js";

// The compass repair used to empty COMPASS_DIR and extract into the hole, so
// any tar failure left no compass at all. While the Windows bundle sat
// unreachable at cli\ix-<version>-<platform>\compass that cost nothing — there
// was never anything at COMPASS_DIR to lose. install.ps1 now puts the bundle
// exactly there, which makes the destructive order a way for the repair path to
// break the install it is meant to rescue.

let root: string;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "ix-compass-test-"));
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

/** An installed compass, as findCompassDist would accept it. */
function seedInstalledCompass(marker: string): string {
  const compassDir = join(root, "cli", "compass");
  mkdirSync(compassDir, { recursive: true });
  writeFileSync(join(compassDir, "index.html"), marker);
  writeFileSync(join(compassDir, ".version"), "0.1.0");
  return compassDir;
}

/**
 * A real compass-shaped tarball, nested one level the way ix-compass-dist
 * ships it — `--strip-components=1` is only correct against that shape, so
 * building the fixture any flatter would test a layout that does not exist.
 */
function buildCompassTarball(name: string, files: Record<string, string>): string {
  const src = join(root, `src-${name}`);
  const inner = join(src, `compass-${name}`);
  mkdirSync(inner, { recursive: true });
  for (const [rel, body] of Object.entries(files)) {
    writeFileSync(join(inner, rel), body);
  }
  // Relative paths, run from `src`. Git for Windows puts GNU tar on PATH ahead
  // of System32's bsdtar, and GNU tar reads `C:\...` in -f as a host:path
  // remote spec — "Cannot connect to C: resolve failed". That is the same trap
  // installCompassBundle sidesteps with cygpath; the fixture just avoids
  // absolute paths rather than depending on which tar answers.
  execFileSync("tar", ["-czf", `../${name}.tar.gz`, `compass-${name}`], {
    cwd: src,
    stdio: ["ignore", "ignore", "pipe"],
  });
  return join(root, `${name}.tar.gz`);
}

function buildSymlinkReleaseTarball(name: string): string {
  const src = join(root, `src-${name}`);
  const inner = join(src, `ix-${name}-linux-amd64`);
  mkdirSync(inner, { recursive: true });
  writeFileSync(join(inner, "ix"), "#!/bin/sh\nexit 0\n");
  symlinkSync("../../outside", join(inner, "link"));
  execFileSync("tar", ["-czf", `../${name}.tar.gz`, `ix-${name}-linux-amd64`], {
    cwd: src,
    stdio: ["ignore", "ignore", "pipe"],
  });
  return join(root, `${name}.tar.gz`);
}

function buildSafeReleaseTarball(name: string): string {
  const src = join(root, `src-${name}`);
  const inner = join(src, `ix-${name}-linux-amd64`);
  mkdirSync(inner, { recursive: true });
  const launcher = join(inner, "ix");
  writeFileSync(launcher, "#!/bin/sh\nexit 0\n");
  chmodSync(launcher, 0o755);
  execFileSync("tar", ["-czf", `../${name}.tar.gz`, `ix-${name}-linux-amd64`], {
    cwd: src,
    stdio: ["ignore", "ignore", "pipe"],
  });
  return join(root, `${name}.tar.gz`);
}

const staging = () => join(root, ".compass-staging-test");
const backup = () => join(root, ".compass-backup-test");
const sha256File = (path: string) => createHash("sha256").update(readFileSync(path)).digest("hex");

describe("installCompassBundle", () => {
  it("installs the bundle when the archive is good", async () => {
    const compassDir = seedInstalledCompass("<!-- old -->");
    const tarPath = buildCompassTarball("0.2.0", {
      "index.html": "<!-- new -->",
      "app.js": "console.log(1);\n",
    });

    await installCompassBundle(tarPath, compassDir, staging(), backup(), sha256File(tarPath));

    expect(readFileSync(join(compassDir, "index.html"), "utf-8")).toBe("<!-- new -->");
    expect(existsSync(join(compassDir, "app.js"))).toBe(true);
    // The replaced tree goes entirely, rather than the new files landing on top
    // of the old ones — a stale .version would misreport what is installed.
    expect(existsSync(join(compassDir, ".version"))).toBe(false);
  });

  it("extracts the verified tar bytes even if the archive pathname is replaced after preflight", async () => {
    if (process.platform !== "linux") return;
    const compassDir = seedInstalledCompass("<!-- old -->");
    const archivePath = buildCompassTarball("pinned", { "index.html": "<!-- verified bytes -->" });
    const replacementPath = buildCompassTarball("replacement", { "index.html": "<!-- replacement bytes -->" });
    const replacementBytes = readFileSync(replacementPath);
    const binDir = join(root, "bin");
    mkdirSync(binDir, { recursive: true });
    const realTar = execFileSync("which", ["tar"], { encoding: "utf-8" }).trim();
    const wrapper = join(binDir, "tar");
    writeFileSync(wrapper, [
      "#!/bin/sh",
      'mv "$IX_TEST_REPLACEMENT" "$IX_TEST_ARCHIVE"',
      'exec "$IX_TEST_REAL_TAR" "$@"',
      "",
    ].join("\n"));
    chmodSync(wrapper, 0o700);

    const oldPath = process.env.PATH;
    const oldArchive = process.env.IX_TEST_ARCHIVE;
    const oldReplacement = process.env.IX_TEST_REPLACEMENT;
    const oldRealTar = process.env.IX_TEST_REAL_TAR;
    try {
      process.env.PATH = `${binDir}:${oldPath ?? ""}`;
      process.env.IX_TEST_ARCHIVE = archivePath;
      process.env.IX_TEST_REPLACEMENT = replacementPath;
      process.env.IX_TEST_REAL_TAR = realTar;

      await installCompassBundle(archivePath, compassDir, staging(), backup(), sha256File(archivePath));
    } finally {
      if (oldPath === undefined) delete process.env.PATH; else process.env.PATH = oldPath;
      if (oldArchive === undefined) delete process.env.IX_TEST_ARCHIVE; else process.env.IX_TEST_ARCHIVE = oldArchive;
      if (oldReplacement === undefined) delete process.env.IX_TEST_REPLACEMENT; else process.env.IX_TEST_REPLACEMENT = oldReplacement;
      if (oldRealTar === undefined) delete process.env.IX_TEST_REAL_TAR; else process.env.IX_TEST_REAL_TAR = oldRealTar;
    }

    expect(readFileSync(join(compassDir, "index.html"), "utf-8")).toBe("<!-- verified bytes -->");
    expect(readFileSync(archivePath).equals(replacementBytes)).toBe(true);
  });

  it("leaves the installed compass intact when tar fails", async () => {
    const compassDir = seedInstalledCompass("<!-- keep me -->");

    await expect(
      installCompassBundle(join(root, "not-a-real-archive.tar.gz"), compassDir, staging(), backup(), "0".repeat(64))
    ).rejects.toThrow();

    // The whole point: a failed repair must not be what breaks `ix view`.
    expect(readFileSync(join(compassDir, "index.html"), "utf-8")).toBe("<!-- keep me -->");
  });

  it("leaves the installed compass intact when the archive has no index.html", async () => {
    const compassDir = seedInstalledCompass("<!-- keep me -->");
    const tarPath = buildCompassTarball("empty", { "README.md": "no ui here\n" });

    // An extract that succeeds but produces no index.html is not a compass.
    // Swapping it in would hand findCompassDist a directory it rejects, and the
    // caller stamps .version straight after — telling `ix upgrade` never to
    // retry the download that would have fixed it.
    await expect(installCompassBundle(tarPath, compassDir, staging(), backup(), sha256File(tarPath))).rejects.toThrow(
      /index\.html/
    );
    expect(readFileSync(join(compassDir, "index.html"), "utf-8")).toBe("<!-- keep me -->");
  });

  it("installs into a fresh tree when no compass is present yet", async () => {
    // The repair path on a machine whose release shipped an empty compass/:
    // nothing to swap out, and cli\ itself may not exist under a bare IX_HOME.
    const compassDir = join(root, "cli", "compass");
    const tarPath = buildCompassTarball("fresh", { "index.html": "<!-- fresh -->" });

    await installCompassBundle(tarPath, compassDir, staging(), backup(), sha256File(tarPath));

    expect(readFileSync(join(compassDir, "index.html"), "utf-8")).toBe("<!-- fresh -->");
  });

  it("leaves the old compass recoverable when the swap tears", () => {
    // swapInStagedTree moves the live compass to backupDir and then renames
    // staging into place. If that second rename fails and its restore fails
    // too, the backup is the only copy left — so the caller must not clear it
    // unconditionally, and the sweep must put it back rather than delete it.
    const compassDir = seedInstalledCompass("<!-- the only copy -->");
    const backupDir = join(root, ".compass-backup-torn");

    // Reproduce the torn state directly: swapInStagedTree got as far as moving
    // the compass aside, then failed.
    renameSync(compassDir, backupDir);
    expect(existsSync(compassDir)).toBe(false);

    // Cleanup must spare the backup while the compass is missing. Driving
    // cleanupCompassSwap rather than re-deriving its condition here: that guard
    // *is* the fix, so a test that restates it would pass either way.
    cleanupCompassSwap(compassDir, join(root, ".compass-staging-torn"), backupDir);
    expect(existsSync(join(backupDir, "index.html"))).toBe(true);

    // And the next run's sweep restores it rather than reclaiming it.
    sweepUpgradeOrphans(root, join(root, "cli"));
    expect(readFileSync(join(compassDir, "index.html"), "utf-8")).toBe("<!-- the only copy -->");
    expect(existsSync(backupDir)).toBe(false);
  });

  it("keeps the backup when the compass directory exists but holds no compass", () => {
    // `compass/` containing only a .version is a real state: install.ps1 used
    // to create exactly that, and v0.7.0-v0.8.1 shipped an empty compass/.
    // Treating the bare directory as "back in place" would drop the backup the
    // caller had just told the user to go and rescue.
    const compassDir = join(root, "cli", "compass");
    mkdirSync(compassDir, { recursive: true });
    writeFileSync(join(compassDir, ".version"), "0.2.0");
    const backupDir = join(root, ".compass-backup-empty");
    mkdirSync(backupDir, { recursive: true });
    writeFileSync(join(backupDir, "index.html"), "<!-- the real one -->");

    cleanupCompassSwap(compassDir, join(root, ".compass-staging-empty"), backupDir);

    expect(existsSync(join(backupDir, "index.html"))).toBe(true);
  });

  it("keeps the backup when index.html is a symlink to an external file", () => {
    const compassDir = join(root, "cli", "compass");
    mkdirSync(compassDir, { recursive: true });
    const outside = join(root, "outside.html");
    writeFileSync(outside, "<!-- not the installed compass -->");
    symlinkSync(outside, join(compassDir, "index.html"));
    const backupDir = join(root, ".compass-backup-symlink");
    mkdirSync(backupDir, { recursive: true });
    writeFileSync(join(backupDir, "index.html"), "<!-- only real compass -->");

    cleanupCompassSwap(compassDir, join(root, ".compass-staging-symlink"), backupDir);

    expect(readFileSync(outside, "utf-8")).toBe("<!-- not the installed compass -->");
    expect(readFileSync(join(backupDir, "index.html"), "utf-8")).toBe("<!-- only real compass -->");
  });

  it("preserves a stale non-empty backup rather than rolling a healthy compass back", () => {
    // The mirror of the bug above: with a working compass installed, a leftover
    // .compass-backup-* from an earlier torn run must be reclaimed, not
    // restored over the top. A wrong existsSync(dest) here would silently
    // downgrade the user to whatever that backup happens to hold.
    seedInstalledCompass("<!-- current -->");
    const stale = join(root, ".compass-backup-0001");
    mkdirSync(stale, { recursive: true });
    writeFileSync(join(stale, "index.html"), "<!-- ancient -->");

    sweepUpgradeOrphans(root, join(root, "cli"));

    expect(readFileSync(join(root, "cli", "compass", "index.html"), "utf-8")).toBe("<!-- current -->");
    expect(readFileSync(join(stale, "index.html"), "utf-8")).toBe("<!-- ancient -->");
  });

  it("reclaims compass scratch directories an interrupted run left behind", () => {
    // Nothing swept .compass-staging-* / .compass-backup-* before, so a run
    // killed mid-swap leaked a full copy of the bundle into IX_HOME forever.
    seedInstalledCompass("<!-- installed -->");
    const staging = join(root, ".compass-staging-9999");
    mkdirSync(staging, { recursive: true });
    writeFileSync(join(staging, "index.html"), "<!-- half-extracted -->");

    sweepUpgradeOrphans(root, join(root, "cli"));

    expect(existsSync(staging)).toBe(false);
    // The installed compass is untouched by the sweep.
    expect(readFileSync(join(root, "cli", "compass", "index.html"), "utf-8")).toBe("<!-- installed -->");
  });

  it("does not leave the staging directory behind on success", async () => {
    const compassDir = seedInstalledCompass("<!-- old -->");
    const tarPath = buildCompassTarball("clean", { "index.html": "<!-- new -->" });

    await installCompassBundle(tarPath, compassDir, staging(), backup(), sha256File(tarPath));

    // The swap renames staging onto compassDir, so nothing should survive at
    // either scratch path — these sit in IX_HOME next to the CLI's own
    // .cli-staging-*, and a leaked copy of the bundle stays there forever.
    expect(existsSync(staging())).toBe(false);
    expect(existsSync(backup())).toBe(false);
  });
});

describe("release archive extraction", () => {
  it("rejects a POSIX CLI tarball containing a symlink before changing staging", async () => {
    const name = "unsafe-release";
    const tarPath = buildSymlinkReleaseTarball(name);
    const stagingDir = join(root, "staging");
    mkdirSync(stagingDir, { recursive: true });
    writeFileSync(join(stagingDir, "sentinel.txt"), "preserve until preflight passes");

    await expect(
      extractReleaseArchive(tarPath, stagingDir, false, `ix-${name}-linux-amd64`, sha256File(tarPath)),
    ).rejects.toThrow(/link or special/);

    expect(readFileSync(join(stagingDir, "sentinel.txt"), "utf8")).toBe("preserve until preflight passes");
    expect(existsSync(join(root, "outside"))).toBe(false);
  });

  it("rejects a checksum-substituted POSIX archive before changing staging", async () => {
    const name = "checksum-substitution";
    const tarPath = buildSymlinkReleaseTarball(name);
    const stagingDir = join(root, "staging-checksum");
    mkdirSync(stagingDir, { recursive: true });
    writeFileSync(join(stagingDir, "sentinel.txt"), "preserve until checksum passes");

    await expect(
      extractReleaseArchive(tarPath, stagingDir, false, `ix-${name}-linux-amd64`, "0".repeat(64)),
    ).rejects.toThrow(/SHA-256 mismatch/);

    expect(readFileSync(join(stagingDir, "sentinel.txt"), "utf8")).toBe("preserve until checksum passes");
  });

  it("rejects a pathname replacement after the published digest was authenticated", async () => {
    const name = "replaced-after-checksum";
    const authenticatedArchive = buildSafeReleaseTarball(`${name}-trusted`);
    const replacementArchive = buildSymlinkReleaseTarball(`${name}-attacker`);
    const authenticatedSha256 = createHash("sha256").update(readFileSync(authenticatedArchive)).digest("hex");
    const stagingDir = join(root, "staging-replacement");
    mkdirSync(stagingDir, { recursive: true });
    writeFileSync(join(stagingDir, "sentinel.txt"), "preserve on checksum mismatch");

    // Model replacement after downloadVerified has returned the digest from the
    // published sidecar but before extractReleaseArchive opens the pathname.
    writeFileSync(authenticatedArchive, readFileSync(replacementArchive));

    await expect(
      extractReleaseArchive(authenticatedArchive, stagingDir, false, `ix-${name}-trusted-linux-amd64`, authenticatedSha256),
    ).rejects.toThrow(/SHA-256 mismatch/);

    expect(readFileSync(join(stagingDir, "sentinel.txt"), "utf8")).toBe("preserve on checksum mismatch");
    expect(existsSync(join(root, "outside"))).toBe(false);
  });
});

// The Windows compass extract converted its paths to Cygwin form whenever
// `cygpath` was on the box, and then ran whatever `tar` PATH resolved to. Git
// for Windows supplies cygpath; Windows 10 1803+ supplies System32\tar.exe. On
// a machine with both — an ordinary Windows dev box — the rewrite happened and
// bsdtar was handed the result:
//
//   tar: Error opening archive: Failed to open '/cygdrive/c/Users/...'
//
// The binary and the path form have to be chosen as a pair.
describe("tarAttempts", () => {
  const realPlatform = process.platform;
  const setPlatform = (value: string) =>
    Object.defineProperty(process, "platform", { value, configurable: true });

  afterEach(() => setPlatform(realPlatform));

  it("is a single native invocation off Windows", () => {
    setPlatform("linux");
    expect(tarAttempts("/tmp/c.tar.gz", "/tmp/dest")).toEqual([
      { bin: "tar", file: "/tmp/c.tar.gz", dest: "/tmp/dest" },
    ]);
  });

  // A box that has cygpath, which is what made the old code convert.
  const cygpath = (p: string) =>
    "/cygdrive/" + p[0].toLowerCase() + p.slice(2).replace(/\\/g, "/");

  it("tries native Windows paths before any converted form", () => {
    setPlatform("win32");
    const attempts = tarAttempts("C:\\Temp\\c.tar.gz", "C:\\Users\\me\\.ix\\staging", cygpath);

    // The whole bug: the only invocation used a converted path, so a tar taking
    // native paths could never succeed. Native must come first.
    expect(attempts[0].file).toBe("C:\\Temp\\c.tar.gz");
    expect(attempts[0].dest).toBe("C:\\Users\\me\\.ix\\staging");

    // ...and the converted form must still be offered, for a real MSYS-only box.
    expect(attempts.some(a => a.file.startsWith("/cygdrive/"))).toBe(true);

    const firstConverted = attempts.findIndex(a => a.file.startsWith("/cygdrive/"));
    const lastNative = attempts.map(a => a.file.startsWith("/cygdrive/")).lastIndexOf(false);
    expect(firstConverted).toBeGreaterThan(lastNative);
  });

  it("offers only native paths when there is no cygpath", () => {
    setPlatform("win32");
    const attempts = tarAttempts("C:\\Temp\\c.tar.gz", "C:\\dest", () => null);
    expect(attempts.every(a => a.file === "C:\\Temp\\c.tar.gz")).toBe(true);
  });

  it("never pairs a converted path with the system tar", () => {
    setPlatform("win32");
    for (const attempt of tarAttempts("C:\\Temp\\c.tar.gz", "C:\\dest", cygpath)) {
      // bsdtar cannot open a cygdrive path; pairing the two is the failure.
      if (attempt.bin.toLowerCase().includes("system32")) {
        expect(attempt.file.startsWith("/cygdrive/")).toBe(false);
      }
    }
  });
});

describe("systemTarPath", () => {
  it("finds bsdtar under SystemRoot", () => {
    expect(systemTarPath({ SystemRoot: "C:\\Windows" }, () => true))
      .toBe(join("C:\\Windows", "System32", "tar.exe"));
  });

  it("falls back to windir when SystemRoot is unset", () => {
    expect(systemTarPath({ windir: "D:\\Win" }, () => true))
      .toBe(join("D:\\Win", "System32", "tar.exe"));
  });

  it("is null when the binary is not there", () => {
    // Windows before 1803. The PATH fallbacks are the only option.
    expect(systemTarPath({ SystemRoot: "C:\\Windows" }, () => false)).toBeNull();
  });

  it("is null with no Windows root in the environment", () => {
    expect(systemTarPath({}, () => true)).toBeNull();
  });
});
