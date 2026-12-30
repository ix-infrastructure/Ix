// Copyright 2026 Ix Infrastructure Inc.

import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { deflateRawSync, gzipSync } from "node:zlib";
import { afterEach, describe, expect, it } from "vitest";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

import { extractTarArchive, extractZipArchive, verifyTarArchive, verifyZipArchive } from "../../../runtime/archive-safety.mjs";

let root = "";
const scratch: string[] = [];

function tempFile(name: string, bytes: Buffer): string {
  if (!root) {
    root = mkdtempSync(join(tmpdir(), "ix-archive-safety-"));
    scratch.push(root);
  }
  const path = join(root, name);
  writeFileSync(path, bytes);
  return path;
}

function tempDirectory(name: string): string {
  if (!root) {
    root = mkdtempSync(join(tmpdir(), "ix-archive-safety-"));
    scratch.push(root);
  }
  const path = join(root, name);
  mkdirSync(path);
  return path;
}

afterEach(() => {
  for (const path of scratch.splice(0)) rmSync(path, { recursive: true, force: true });
  root = "";
});

interface ZipFixtureEntry {
  name: string;
  body?: string;
  mode?: number;
  flags?: number;
  extra?: Buffer;
  localName?: string;
  method?: 0 | 8;
  badCrc?: boolean;
}

function crc32(data: Buffer): number {
  let crc = 0xffffffff;
  for (const byte of data) {
    crc ^= byte;
    for (let bit = 0; bit < 8; bit += 1) crc = (crc >>> 1) ^ ((crc & 1) ? 0xedb88320 : 0);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function makeZip(entries: ZipFixtureEntry[]): Buffer {
  const local: Buffer[] = [];
  const central: Buffer[] = [];
  let localOffset = 0;
  for (const entry of entries) {
    const name = Buffer.from(entry.localName ?? entry.name, "utf8");
    const centralName = Buffer.from(entry.name, "utf8");
    const body = Buffer.from(entry.body ?? "", "utf8");
    const method = entry.method ?? 0;
    const compressed = method === 8 ? deflateRawSync(body) : body;
    const crc = (crc32(body) + (entry.badCrc ? 1 : 0)) >>> 0;
    const extra = entry.extra ?? Buffer.alloc(0);
    const localHeader = Buffer.alloc(30);
    localHeader.writeUInt32LE(0x04034b50, 0);
    localHeader.writeUInt16LE(20, 4);
    localHeader.writeUInt16LE(entry.flags ?? 0x800, 6);
    localHeader.writeUInt16LE(method, 8);
    localHeader.writeUInt32LE(crc, 14);
    localHeader.writeUInt32LE(compressed.length, 18);
    localHeader.writeUInt32LE(body.length, 22);
    localHeader.writeUInt16LE(name.length, 26);
    localHeader.writeUInt16LE(extra.length, 28);
    local.push(localHeader, name, extra, compressed);

    const centralHeader = Buffer.alloc(46);
    centralHeader.writeUInt32LE(0x02014b50, 0);
    centralHeader.writeUInt16LE((3 << 8) | 20, 4);
    centralHeader.writeUInt16LE(20, 6);
    centralHeader.writeUInt16LE(entry.flags ?? 0x800, 8);
    centralHeader.writeUInt16LE(method, 10);
    centralHeader.writeUInt32LE(crc, 16);
    centralHeader.writeUInt32LE(compressed.length, 20);
    centralHeader.writeUInt32LE(body.length, 24);
    centralHeader.writeUInt16LE(centralName.length, 28);
    centralHeader.writeUInt16LE(extra.length, 30);
    centralHeader.writeUInt32LE(((entry.mode ?? 0x81a4) << 16) >>> 0, 38);
    centralHeader.writeUInt32LE(localOffset, 42);
    central.push(centralHeader, centralName, extra);
    localOffset += localHeader.length + name.length + extra.length + compressed.length;
  }
  const centralBytes = Buffer.concat(central);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(entries.length, 8);
  end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(centralBytes.length, 12);
  end.writeUInt32LE(localOffset, 16);
  return Buffer.concat([...local, centralBytes, end]);
}

interface TarFixtureEntry {
  name: string;
  body?: string;
  type?: string;
  mode?: number;
  uid?: number;
  gid?: number;
  size?: number;
  badChecksum?: boolean;
  magic?: string;
  version?: string;
  prefix?: string;
}

function tarHeader(entry: TarFixtureEntry): Buffer {
  const header = Buffer.alloc(512);
  header.write(entry.name, 0, 100, "utf8");
  header.write((entry.mode ?? 0o644).toString(8).padStart(7, "0") + "\0", 100, 8, "ascii");
  header.write((entry.uid ?? 0).toString(8).padStart(7, "0") + "\0", 108, 8, "ascii");
  header.write((entry.gid ?? 0).toString(8).padStart(7, "0") + "\0", 116, 8, "ascii");
  const size = entry.size ?? Buffer.byteLength(entry.body ?? "", "utf8");
  header.write(size.toString(8).padStart(11, "0") + "\0", 124, 12, "ascii");
  header.write("00000000000\0", 136, 12, "ascii");
  header.fill(0x20, 148, 156);
  header[156] = (entry.type ?? "0").charCodeAt(0);
  if (entry.magic !== "") header.write(entry.magic ?? "ustar\0", 257, 6, "ascii");
  if (entry.version !== "") header.write(entry.version ?? "00", 263, 2, "ascii");
  if (entry.prefix) header.write(entry.prefix, 345, 155, "utf8");
  let checksum = 0;
  for (const byte of header) checksum += byte;
  const value = (checksum + (entry.badChecksum ? 1 : 0)).toString(8).padStart(6, "0");
  header.write(value + "\0 ", 148, 8, "ascii");
  return header;
}

function makeTarGz(entries: TarFixtureEntry[], trailingPadding = 0): Buffer {
  const chunks: Buffer[] = [];
  for (const entry of entries) {
    const body = Buffer.from(entry.body ?? "", "utf8");
    chunks.push(tarHeader(entry), body);
    const padding = (512 - (body.length % 512)) % 512;
    if (padding) chunks.push(Buffer.alloc(padding));
  }
  chunks.push(Buffer.alloc(1024));
  if (trailingPadding > 0) chunks.push(Buffer.alloc(trailingPadding));
  return gzipSync(Buffer.concat(chunks));
}

function paxRecord(key: string, value: string): string {
  const record = `${key}=${value}\n`;
  let length = Buffer.byteLength(record) + 2;
  while (true) {
    const next = Buffer.byteLength(record) + String(length).length + 1;
    if (next === length) return `${length} ${record}`;
    length = next;
  }
}

describe("archive preflight", () => {
  it("keeps both installer verifier hashes pinned to the shipped runtime module", () => {
    const verifier = readFileSync(resolve(process.cwd(), "runtime/archive-safety.mjs"));
    const hash = createHash("sha256").update(verifier).digest("hex");
    const posixInstaller = readFileSync(resolve(process.cwd(), "../scripts/install/install.sh"), "utf8");
    const windowsInstaller = readFileSync(resolve(process.cwd(), "../scripts/install/install.ps1"), "utf8");
    expect(posixInstaller).toContain(`ARCHIVE_VERIFIER_SHA256="${hash}"`);
    expect(windowsInstaller).toContain(`$ArchiveVerifierSha256 = "${hash}"`);
  });

  it("fails closed when the installer verifier is modified, unexpected, or missing", () => {
    const verifier = readFileSync(resolve(process.cwd(), "runtime/archive-safety.mjs"));
    const pinnedHash = createHash("sha256").update(verifier).digest("hex");
    const modifiedHash = createHash("sha256")
      .update(Buffer.concat([verifier, Buffer.from("\n// unexpected verifier\n")]))
      .digest("hex");
    expect(modifiedHash).not.toBe(pinnedHash);

    const posixInstaller = readFileSync(resolve(process.cwd(), "../scripts/install/install.sh"), "utf8");
    const windowsInstaller = readFileSync(resolve(process.cwd(), "../scripts/install/install.ps1"), "utf8");

    const posixDownload = posixInstaller.indexOf('if ! _download "$GITHUB_RAW/ix-cli/runtime/archive-safety.mjs" "$ARCHIVE_VERIFIER"; then');
    const posixCheck = posixInstaller.indexOf("ARCHIVE_VERIFIER_ACTUAL_SHA256=");
    const posixExec = posixInstaller.indexOf('node "$ARCHIVE_VERIFIER"');
    expect(posixInstaller).toContain('if [ "$ARCHIVE_VERIFIER_ACTUAL_SHA256" != "$ARCHIVE_VERIFIER_SHA256" ]; then');
    expect(posixInstaller).toContain("Could not download the archive safety verifier; refusing to extract the release.");
    expect(posixInstaller).toContain("The archive safety verifier failed its pinned SHA-256 check; refusing to execute it.");
    expect(posixDownload).toBeGreaterThanOrEqual(0);
    expect(posixCheck).toBeGreaterThan(posixDownload);
    expect(posixExec).toBeGreaterThan(posixCheck);

    const windowsDownload = windowsInstaller.indexOf('curl.exe -L --fail --silent --show-error -o "$ArchiveVerifier"');
    const windowsMissing = windowsInstaller.indexOf("Could not download the archive safety verifier. Refusing to extract the release.");
    const windowsCheck = windowsInstaller.indexOf("$ArchiveVerifierActualSha256 =");
    const windowsExec = windowsInstaller.indexOf("& node $ArchiveVerifier extract-zip");
    expect(windowsInstaller).toContain("if ($ArchiveVerifierActualSha256 -ne $ArchiveVerifierSha256) {");
    expect(windowsInstaller).toContain("The archive safety verifier failed its pinned SHA-256 check. Refusing to execute it.");
    expect(windowsDownload).toBeGreaterThanOrEqual(0);
    expect(windowsMissing).toBeGreaterThan(windowsDownload);
    expect(windowsCheck).toBeGreaterThan(windowsMissing);
    expect(windowsExec).toBeGreaterThan(windowsCheck);
  });

  it("accepts a single-root ZIP with ordinary files and directories", () => {
    const path = tempFile("good.zip", makeZip([
      { name: "ix-release/", mode: 0x41ed },
      { name: "ix-release/ix.cmd", body: "@echo off", method: 8 },
    ]));
    expect(verifyZipArchive(path, "ix-release")).toMatchObject({ root: "ix-release", files: 1 });
  });

  it("extracts a pinned ZIP snapshot after its original pathname has been replaced", () => {
    const archivePath = tempFile("pinned.zip", makeZip([{ name: "release/ix.cmd", body: "verified bytes" }]));
    const pinnedBytes = readFileSync(archivePath);
    const expectedSha256 = createHash("sha256").update(pinnedBytes).digest("hex");
    const replacementBytes = makeZip([{ name: "release/ix.cmd", body: "replacement bytes" }]);
    writeFileSync(archivePath, replacementBytes);
    const destination = tempDirectory("zip-extracted");

    extractZipArchive(pinnedBytes, destination, "release", expectedSha256);

    expect(readFileSync(join(destination, "release", "ix.cmd"), "utf8")).toBe("verified bytes");
    expect(readFileSync(archivePath)).toEqual(replacementBytes);
  });

  it("rejects a ZIP snapshot that differs from the previously authenticated checksum", () => {
    const archive = makeZip([{ name: "release/ix.cmd", body: "replacement bytes" }]);
    const destination = tempDirectory("zip-checksum-mismatch");

    expect(() => extractZipArchive(archive, destination, "release", "0".repeat(64))).toThrow(/SHA-256 mismatch/);
    expect(readdirSync(destination)).toEqual([]);
  });

  it("removes files and directories created before a later ZIP CRC failure", () => {
    const archive = makeZip([
      { name: "release/first.txt", body: "valid" },
      { name: "release/second.txt", body: "invalid", badCrc: true },
    ]);
    const destination = tempDirectory("zip-rollback");

    const expectedSha256 = createHash("sha256").update(archive).digest("hex");
    expect(() => extractZipArchive(archive, destination, "release", expectedSha256)).toThrow(/CRC32 mismatch/);
    expect(readdirSync(destination)).toEqual([]);
  });

  it.each([
    ["traversal", "ix-release/../outside"],
    ["absolute path", "/outside/file"],
    ["Windows separator", "ix-release\\outside"],
    ["reserved Windows device", "ix-release/CON.txt"],
    ["trailing dot alias", "ix-release/config."],
  ])("rejects ZIP %s member names", (_label, name) => {
    const path = tempFile("unsafe.zip", makeZip([{ name, body: "bad" }]));
    expect(() => verifyZipArchive(path)).toThrow(/unsafe archive/);
  });

  it("rejects ZIP symbolic links and local/central name disagreement", () => {
    const symlink = tempFile("symlink.zip", makeZip([{ name: "ix-release/link", mode: 0xa1ff, body: "target" }]));
    expect(() => verifyZipArchive(symlink)).toThrow(/link or special/);
    const mismatch = tempFile("mismatch.zip", makeZip([{ name: "ix-release/good", localName: "ix-release/../outside" }]));
    expect(() => verifyZipArchive(mismatch)).toThrow(/names differ/);
  });

  it("rejects duplicate and case-colliding ZIP paths", () => {
    const path = tempFile("collision.zip", makeZip([
      { name: "ix-release/bin", body: "one" },
      { name: "ix-release/BIN", body: "two" },
    ]));
    expect(() => verifyZipArchive(path)).toThrow(/duplicate or case-colliding/);
  });

  it("rejects unsupported ZIP flags and Unix ownership metadata extras", () => {
    const flags = tempFile("flags.zip", makeZip([{ name: "ix-release/file", flags: 0x1000 }]));
    expect(() => verifyZipArchive(flags)).toThrow(/unsupported ZIP general-purpose flags/);
    const unixExtra = Buffer.from([0x75, 0x78, 0x01, 0x00, 0x01]); // Info-ZIP UID/GID field 0x7875
    const ownership = tempFile("ownership-extra.zip", makeZip([{ name: "ix-release/file", extra: unixExtra }]));
    expect(() => verifyZipArchive(ownership)).toThrow(/Unix ownership, mode or link metadata/);
  });

  it("rejects privileged and group/world-writable Unix ZIP modes", () => {
    const setuid = tempFile("setuid.zip", makeZip([{ name: "ix-release/ix", mode: 0x89ed }]));
    expect(() => verifyZipArchive(setuid)).toThrow(/privileged or sticky ZIP mode/);
    const writable = tempFile("writable.zip", makeZip([{ name: "ix-release/ix", mode: 0x81ff }]));
    expect(() => verifyZipArchive(writable)).toThrow(/group\/world-writable ZIP mode/);
  });

  it("rejects a ZIP member whose decompressed bytes do not match its CRC32", () => {
    const path = tempFile("bad-crc.zip", makeZip([{ name: "ix-release/file.txt", body: "real bytes", method: 8, badCrc: true }]));
    expect(() => verifyZipArchive(path)).toThrow(/CRC32 mismatch/);
  });

  it("accepts a normal single-root tar.gz archive", async () => {
    const path = tempFile("good.tar.gz", makeTarGz([
      { name: "compass-release/", type: "5" },
      { name: "compass-release/index.html", body: "<html></html>" },
    ]));
    await expect(verifyTarArchive(path, "compass-release")).resolves.toMatchObject({ root: "compass-release", files: 1 });
  });

  it("does not interpret V7 reserved bytes as a USTAR path prefix", async () => {
    const archive = makeTarGz([
      { name: "other/ix", body: "payload", magic: "", version: "", prefix: "release" },
    ]);
    const path = tempFile("v7-prefix-differential.tar.gz", archive);

    await expect(verifyTarArchive(path, "release")).rejects.toThrow(/unexpected archive root/);
    const destination = tempDirectory("v7-prefix-destination");
    const expectedSha256 = createHash("sha256").update(archive).digest("hex");
    await expect(extractTarArchive(path, destination, "release", expectedSha256)).rejects.toThrow(/unexpected archive root/);
    expect(readdirSync(destination)).toEqual([]);
  });

  it.skipIf(process.platform === "win32")("does not interpret GNU tar extension fields as a USTAR path prefix", async () => {
    const archive = makeTarGz([
      { name: "release/ix", body: "payload", magic: "ustar ", version: " \0", prefix: "00000000001" },
    ]);
    const path = tempFile("gnu-prefix-differential.tar.gz", archive);

    await expect(verifyTarArchive(path, "release")).resolves.toMatchObject({ root: "release", files: 1 });
    const destination = tempDirectory("gnu-prefix-destination");
    const expectedSha256 = createHash("sha256").update(archive).digest("hex");
    await extractTarArchive(path, destination, "release", expectedSha256);
    expect(readFileSync(join(destination, "ix"), "utf8")).toBe("payload");
  });

  it("propagates a missing tar archive instead of leaving the verifier pending", async () => {
    const missing = join(tmpdir(), `ix-missing-${process.pid}-${Date.now()}.tar.gz`);
    await expect(verifyTarArchive(missing)).rejects.toMatchObject({ code: "ENOENT" });
  });

  it.skipIf(process.platform === "win32")("extracts the verified tar bytes when the archive pathname is replaced before tar reads stdin", async () => {
    const archivePath = tempFile("pinned.tar.gz", makeTarGz([{ name: "release/ix", body: "verified bytes" }]));
    const expectedSha256 = createHash("sha256").update(readFileSync(archivePath)).digest("hex");
    const replacementPath = tempFile("replacement.tar.gz", makeTarGz([{ name: "release/ix", body: "replacement bytes" }]));
    const replacementBytes = readFileSync(replacementPath);
    const bin = join(root, "bin");
    mkdirSync(bin);
    const realTar = execFileSync("which", ["tar"], { encoding: "utf8" }).trim();
    const wrapper = join(bin, "tar");
    writeFileSync(wrapper, [
      "#!/bin/sh",
      `mv "${replacementPath}" "${archivePath}"`,
      `exec "${realTar}" "$@"`,
      "",
    ].join("\n"));
    chmodSync(wrapper, 0o755);
    const destination = join(root, "extracted");
    mkdirSync(destination);

    const previousPath = process.env.PATH;
    process.env.PATH = `${bin}:${previousPath ?? ""}`;
    try {
      await extractTarArchive(archivePath, destination, "release", expectedSha256);
    } finally {
      process.env.PATH = previousPath;
    }

    expect(readFileSync(join(destination, "ix"), "utf8")).toBe("verified bytes");
    expect(readFileSync(archivePath)).toEqual(replacementBytes);
  });

  it.skipIf(process.platform === "win32")("rejects a tar extraction destination reached through a symlinked ancestor", async () => {
    const archivePath = tempFile("symlink-destination.tar.gz", makeTarGz([{ name: "release/ix", body: "must not escape" }]));
    const expectedSha256 = createHash("sha256").update(readFileSync(archivePath)).digest("hex");
    const outside = join(root, "outside-destination");
    const redirect = join(root, "destination-redirect");
    const destination = join(redirect, "staging");
    mkdirSync(outside);
    symlinkSync(outside, redirect, "dir");
    mkdirSync(destination);

    await expect(extractTarArchive(archivePath, destination, "release", expectedSha256)).rejects.toThrow(/symlink component/);
    expect(readdirSync(destination)).toEqual([]);
  });

  // Descriptor-anchored extraction is Linux-only: macOS exposes no directory
  // descriptor (measured: ENOTDIR chdir /dev/fd/12 from the runner), so the
  // destination cannot be pinned across the replacement there.
  it.skipIf(process.platform !== "linux").each(["symlink", "directory"])("does not follow a destination replaced by a %s after validation", async (replacement) => {
    const archivePath = tempFile(`destination-race-${replacement}.tar.gz`, makeTarGz([
      { name: "release/owned.txt", body: "attacker-controlled archive payload" },
    ]));
    const expectedSha256 = createHash("sha256").update(readFileSync(archivePath)).digest("hex");
    const destination = join(root, `destination-race-${replacement}`);
    const moved = join(root, `destination-race-${replacement}-original`);
    const outside = join(root, `destination-race-${replacement}-outside`);
    mkdirSync(destination);
    mkdirSync(outside);

    const bin = join(root, `destination-race-${replacement}-bin`);
    mkdirSync(bin);
    const realTar = execFileSync("which", ["tar"], { encoding: "utf8" }).trim();
    const wrapper = join(bin, "tar");
    const replacementCommand = replacement === "symlink"
      ? `ln -s "$IX_TEST_OUTSIDE" "$IX_TEST_DESTINATION"`
      : `mkdir "$IX_TEST_DESTINATION"`;
    writeFileSync(wrapper, [
      "#!/bin/sh",
      'mv "$IX_TEST_DESTINATION" "$IX_TEST_MOVED"',
      replacementCommand,
      `exec "${realTar}" "$@"`,
      "",
    ].join("\n"));
    chmodSync(wrapper, 0o755);

    const previousPath = process.env.PATH;
    const previousDestination = process.env.IX_TEST_DESTINATION;
    const previousMoved = process.env.IX_TEST_MOVED;
    const previousOutside = process.env.IX_TEST_OUTSIDE;
    process.env.PATH = `${bin}:${previousPath ?? ""}`;
    process.env.IX_TEST_DESTINATION = destination;
    process.env.IX_TEST_MOVED = moved;
    process.env.IX_TEST_OUTSIDE = outside;
    try {
      await expect(extractTarArchive(archivePath, destination, "release", expectedSha256)).rejects.toThrow();
    } finally {
      process.env.PATH = previousPath;
      if (previousDestination === undefined) delete process.env.IX_TEST_DESTINATION;
      else process.env.IX_TEST_DESTINATION = previousDestination;
      if (previousMoved === undefined) delete process.env.IX_TEST_MOVED;
      else process.env.IX_TEST_MOVED = previousMoved;
      if (previousOutside === undefined) delete process.env.IX_TEST_OUTSIDE;
      else process.env.IX_TEST_OUTSIDE = previousOutside;
    }

    expect(readdirSync(outside)).toEqual([]);
    expect(readFileSync(join(moved, "owned.txt"), "utf8")).toBe("attacker-controlled archive payload");
  });

  it("rejects a non-empty tar extraction destination without overwriting existing files", async () => {
    const archivePath = tempFile("nonempty-destination.tar.gz", makeTarGz([{ name: "release/ix", body: "replacement" }]));
    const expectedSha256 = createHash("sha256").update(readFileSync(archivePath)).digest("hex");
    const destination = join(root, "nonempty-destination");
    mkdirSync(destination);
    writeFileSync(join(destination, "ix"), "preserve existing file");

    await expect(extractTarArchive(archivePath, destination, "release", expectedSha256)).rejects.toThrow(/must be empty/);
    expect(readFileSync(join(destination, "ix"), "utf8")).toBe("preserve existing file");
  });

  it("rejects tar traversal, links and invalid header checksums", async () => {
    const traversal = tempFile("traversal.tar.gz", makeTarGz([{ name: "compass-release/../outside", body: "bad" }]));
    await expect(verifyTarArchive(traversal)).rejects.toThrow(/unsafe raw tar header path/);
    const symlink = tempFile("symlink.tar.gz", makeTarGz([{ name: "compass-release/link", type: "2", body: "target" }]));
    await expect(verifyTarArchive(symlink)).rejects.toThrow(/link or special/);
    const checksum = tempFile("checksum.tar.gz", makeTarGz([{ name: "compass-release/index.html", body: "x", badChecksum: true }]));
    await expect(verifyTarArchive(checksum)).rejects.toThrow(/checksum mismatch/);
  });

  it("rejects privileged and group/world-writable tar modes", async () => {
    const setuid = tempFile("setuid.tar.gz", makeTarGz([{ name: "compass-release/ix", body: "x", mode: 0o4755 }]));
    await expect(verifyTarArchive(setuid)).rejects.toThrow(/privileged or sticky mode bits/);
    const writable = tempFile("writable.tar.gz", makeTarGz([{ name: "compass-release/ix", body: "x", mode: 0o0664 }]));
    await expect(verifyTarArchive(writable)).rejects.toThrow(/group\/world-writable permissions/);
  });

  it("rejects PAX ownership, xattr, duplicate-key and raw-path differentials", async () => {
    const owner = tempFile("pax-owner.tar.gz", makeTarGz([
      { name: "PaxHeader", type: "x", body: paxRecord("uid", "0") },
      { name: "compass-release/index.html", body: "x" },
    ]));
    await expect(verifyTarArchive(owner)).rejects.toThrow(/unsupported PAX metadata key/);

    const xattr = tempFile("pax-xattr.tar.gz", makeTarGz([
      { name: "PaxHeader", type: "x", body: paxRecord("SCHILY.xattr.user.test", "value") },
      { name: "compass-release/index.html", body: "x" },
    ]));
    await expect(verifyTarArchive(xattr)).rejects.toThrow(/unsupported PAX metadata key/);

    const duplicate = tempFile("pax-duplicate.tar.gz", makeTarGz([
      { name: "PaxHeader", type: "x", body: paxRecord("path", "compass-release/index.html") + paxRecord("path", "compass-release/other.html") },
      { name: "compass-release/index.html", body: "x" },
    ]));
    await expect(verifyTarArchive(duplicate)).rejects.toThrow(/duplicate PAX metadata key/);

    const hiddenTraversal = tempFile("pax-hidden-traversal.tar.gz", makeTarGz([
      { name: "PaxHeader", type: "x", body: paxRecord("path", "compass-release/index.html") },
      { name: "../outside", body: "x" },
    ]));
    await expect(verifyTarArchive(hiddenTraversal)).rejects.toThrow(/unsafe raw tar header path/);
  });

  it("rejects PAX size differentials, oversized entries and excessive trailing padding", async () => {
    const sizeOverride = tempFile("pax-size.tar.gz", makeTarGz([
      { name: "PaxHeader", type: "x", body: paxRecord("size", "2") },
      { name: "compass-release/index.html", body: "x" },
    ]));
    await expect(verifyTarArchive(sizeOverride)).rejects.toThrow(/PAX size override differs/);

    const oversized = tempFile("oversized-entry.tar.gz", makeTarGz([
      { name: "compass-release/large.bin", size: 128 * 1024 * 1024 + 1 },
    ]));
    await expect(verifyTarArchive(oversized)).rejects.toThrow(/per-entry safety limit/);

    const trailing = tempFile("trailing-padding.tar.gz", makeTarGz(
      [{ name: "compass-release/index.html", body: "x" }],
      1024 * 1024 + 512,
    ));
    await expect(verifyTarArchive(trailing)).rejects.toThrow(/trailing zero padding exceeds/);
  });

  it("rejects tar archives with more than 50,000 entries before retaining an unbounded member list", async () => {
    const entries = Array.from({ length: 50_001 }, (_, index) => ({ name: `root/file-${index}` }));
    const path = tempFile("too-many-entries.tar.gz", makeTarGz(entries));
    await expect(verifyTarArchive(path)).rejects.toThrow(/entry count exceeds the safety limit/);
  }, 30_000);
});
