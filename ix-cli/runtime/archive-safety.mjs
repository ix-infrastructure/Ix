// Copyright 2026 Ix Infrastructure Inc.
// Archive preflight shared by the standalone installers and `ix upgrade`.
/* global Buffer, process, TextDecoder */

import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  closeSync,
  constants as fsConstants,
  createReadStream,
  fstatSync,
  lstatSync,
  mkdirSync,
  openSync,
  readSync,
  readdirSync,
  realpathSync,
  rmdirSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { createGunzip, inflateRawSync } from "node:zlib";
import { Readable } from "node:stream";
import { fileURLToPath } from "node:url";
import { dirname, join, resolve, sep } from "node:path";

const BLOCK = 512;
const MAX_ENTRIES = 50_000;
const MAX_CENTRAL_DIRECTORY = 64 * 1024 * 1024;
const MAX_METADATA = 1024 * 1024;
const MAX_UNCOMPRESSED = 2 * 1024 * 1024 * 1024;
const MAX_ENTRY_UNCOMPRESSED = 128 * 1024 * 1024;
const MAX_TAR_METADATA_TOTAL = 64 * 1024 * 1024;
const MAX_TAR_TRAILING_PADDING = 1024 * 1024;
const MAX_TAR_STREAM_BYTES = MAX_UNCOMPRESSED + (MAX_ENTRIES * BLOCK * 2) + MAX_TAR_METADATA_TOTAL + MAX_TAR_TRAILING_PADDING;
const MAX_PINNED_ARCHIVE_BYTES = 512 * 1024 * 1024;
const utf8 = new TextDecoder("utf-8", { fatal: true });
const CRC32_TABLE = Uint32Array.from({ length: 256 }, (_, value) => {
  let crc = value;
  for (let bit = 0; bit < 8; bit += 1) crc = (crc >>> 1) ^ ((crc & 1) ? 0xedb88320 : 0);
  return crc >>> 0;
});

function crc32(buffer) {
  let crc = 0xffffffff;
  for (const byte of buffer) crc = (crc >>> 8) ^ CRC32_TABLE[(crc ^ byte) & 0xff];
  return (crc ^ 0xffffffff) >>> 0;
}

function reject(message) {
  throw new Error(`unsafe archive: ${message}`);
}

function decodeName(buffer, encoding = "utf8") {
  try {
    if (encoding === "ascii") {
      if ([...buffer].some((byte) => byte > 0x7f)) reject("non-ASCII member name without UTF-8 flag");
      return buffer.toString("ascii");
    }
    return utf8.decode(buffer);
  } catch (error) {
    reject(`member name is not valid ${encoding}: ${error.message}`);
  }
}

function validateMemberName(rawName, isDirectory) {
  if (!rawName || rawName.includes("\0")) reject("empty or NUL-containing member name");
  if (rawName.length > 4096) reject("member path exceeds 4096 characters");
  if (/[\\\x00-\x1f\x7f]/.test(rawName)) reject(`backslash or control character in member path ${JSON.stringify(rawName)}`);
  if (rawName.startsWith("/") || rawName.startsWith("//") || /^[A-Za-z]:/.test(rawName)) {
    reject(`absolute or drive-qualified member path ${JSON.stringify(rawName)}`);
  }
  const name = isDirectory && rawName.endsWith("/") ? rawName.slice(0, -1) : rawName;
  if (!name || name.endsWith("/")) reject(`invalid member path ${JSON.stringify(rawName)}`);
  const parts = name.split("/");
  if (parts.some((part) => !part || part === "." || part === ".." || part.includes(":"))) {
    reject(`traversal or invalid path component in ${JSON.stringify(rawName)}`);
  }
  for (const part of parts) {
    if (/[<>"|?*]/.test(part) || /[. ]$/.test(part)) reject(`Windows-invalid path component ${JSON.stringify(part)}`);
    if (/^(con|prn|aux|nul|clock\$|conin\$|conout\$|com[1-9¹²³]|lpt[1-9¹²³])(?:\..*)?$/i.test(part)) {
      reject(`reserved Windows device name ${JSON.stringify(part)}`);
    }
    if (Buffer.byteLength(part, "utf8") > 255) reject(`path component exceeds 255 UTF-8 bytes: ${JSON.stringify(part)}`);
  }
  return { name: parts.join("/"), root: parts[0] };
}

function validateMemberSet(members, expectedRoot) {
  if (members.length === 0) reject("archive contains no entries");
  if (members.length > MAX_ENTRIES) reject(`archive has too many entries (${members.length})`);
  const roots = new Set(members.map((member) => member.root));
  if (roots.size !== 1) reject(`expected one top-level root directory, found ${roots.size}`);
  const [root] = roots;
  if (expectedRoot && root !== expectedRoot) reject(`unexpected archive root ${JSON.stringify(root)} (expected ${JSON.stringify(expectedRoot)})`);

  const byName = new Map();
  const files = new Set();
  for (const member of members) {
    const key = member.name.normalize("NFC").toLocaleLowerCase("en-US");
    const previous = byName.get(key);
    if (previous) reject(`duplicate or case-colliding paths ${JSON.stringify(previous.name)} and ${JSON.stringify(member.name)}`);
    byName.set(key, member);
    if (!member.isDirectory) files.add(key);
  }
  for (const member of members) {
    const parts = member.name.split("/");
    for (let i = 1; i < parts.length; i += 1) {
      const parent = parts.slice(0, i).join("/").normalize("NFC").toLocaleLowerCase("en-US");
      if (files.has(parent)) reject(`file ${JSON.stringify(parent)} is also used as a parent directory`);
    }
  }
  const rootMember = byName.get(root.toLocaleLowerCase("en-US"));
  if (rootMember && !rootMember.isDirectory) reject("top-level archive root is not a directory");
  return { root, entries: members.length, files: members.filter((member) => !member.isDirectory).length };
}

function readAt(fd, length, position) {
  if (Buffer.isBuffer(fd)) {
    if (!Number.isSafeInteger(position) || position < 0 || position + length > fd.length) reject("truncated ZIP structure");
    return fd.subarray(position, position + length);
  }
  const buffer = Buffer.alloc(length);
  let offset = 0;
  while (offset < length) {
    const count = readSync(fd, buffer, offset, length - offset, position + offset);
    if (count === 0) reject("truncated ZIP structure");
    offset += count;
  }
  return buffer;
}

function inspectExtraFields(extra, where) {
  let offset = 0;
  while (offset < extra.length) {
    if (offset + 4 > extra.length) reject(`truncated ${where} extra field`);
    const id = extra.readUInt16LE(offset);
    const size = extra.readUInt16LE(offset + 2);
    offset += 4;
    if (offset + size > extra.length) reject(`truncated ${where} extra field payload`);
    if (id === 0x0001) reject("ZIP64 entries are not supported by the installer preflight");
    if (id === 0x7075) reject("Unicode path override extra field is not allowed");
    if (id === 0x000d || id === 0x756e || id === 0x7875) reject("ZIP Unix ownership, mode or link metadata is not allowed");
    offset += size;
  }
}

function ensureZipDirectory(base, relativePath, createdDirectories) {
  let current = base;
  if (relativePath) {
    for (const component of relativePath.split("/")) {
      current = join(current, component);
      try {
        const info = lstatSync(current);
        if (!info.isDirectory() || info.isSymbolicLink()) reject(`ZIP extraction parent is not a real directory: ${current}`);
      } catch (error) {
        if (error?.code !== "ENOENT") throw error;
        mkdirSync(current, { mode: 0o700 });
        const createdInfo = lstatSync(current);
        if (!createdInfo.isDirectory() || createdInfo.isSymbolicLink()) reject(`ZIP extraction parent was redirected during creation: ${current}`);
        createdDirectories.push(current);
      }
    }
  }
  return current;
}

function inspectZipArchive(source, expectedRoot, destination) {
  const createdFiles = [];
  const createdDirectories = [];
  try {
    const fileSize = Buffer.isBuffer(source) ? source.length : fstatSync(source).size;
    if (fileSize < 22) reject("ZIP is too short to contain an end record");
    const tailSize = Math.min(fileSize, 22 + 0xffff);
    const tail = readAt(source, tailSize, fileSize - tailSize);
    let eocd = -1;
    for (let i = tail.length - 22; i >= 0; i -= 1) {
      if (tail.readUInt32LE(i) !== 0x06054b50) continue;
      if (i + 22 + tail.readUInt16LE(i + 20) === tail.length) { eocd = i; break; }
    }
    if (eocd < 0) reject("ZIP end-of-central-directory record is missing or malformed");
    const disk = tail.readUInt16LE(eocd + 4);
    const centralDisk = tail.readUInt16LE(eocd + 6);
    const diskEntries = tail.readUInt16LE(eocd + 8);
    const totalEntries = tail.readUInt16LE(eocd + 10);
    const centralSize = tail.readUInt32LE(eocd + 12);
    const centralOffset = tail.readUInt32LE(eocd + 16);
    if (disk !== 0 || centralDisk !== 0 || diskEntries !== totalEntries) reject("multi-disk ZIP archives are not supported");
    if (totalEntries === 0xffff || centralSize === 0xffffffff || centralOffset === 0xffffffff) reject("ZIP64 archives are not supported");
    if (totalEntries > MAX_ENTRIES || centralSize > MAX_CENTRAL_DIRECTORY) reject("ZIP central directory exceeds safety limits");
    const eocdPosition = fileSize - tailSize + eocd;
    if (centralOffset + centralSize > eocdPosition) reject("ZIP central directory overlaps its end record");
    const central = readAt(source, centralSize, centralOffset);
    const members = [];
    const localRanges = [];
    const payloads = [];
    let totalUncompressed = 0;
    let offset = 0;
    while (offset < central.length) {
      if (offset + 46 > central.length || central.readUInt32LE(offset) !== 0x02014b50) reject("malformed ZIP central directory entry");
      const madeBy = central.readUInt16LE(offset + 4);
      const flags = central.readUInt16LE(offset + 8);
      const method = central.readUInt16LE(offset + 10);
      const compressedSize = central.readUInt32LE(offset + 20);
      const uncompressedSize = central.readUInt32LE(offset + 24);
      const expectedCrc = central.readUInt32LE(offset + 16);
      const nameLength = central.readUInt16LE(offset + 28);
      const extraLength = central.readUInt16LE(offset + 30);
      const commentLength = central.readUInt16LE(offset + 32);
      const diskStart = central.readUInt16LE(offset + 34);
      const externalAttributes = central.readUInt32LE(offset + 38);
      const localOffset = central.readUInt32LE(offset + 42);
      const end = offset + 46 + nameLength + extraLength + commentLength;
      if (end > central.length) reject("truncated ZIP central directory entry");
      const allowedFlags = 0x0800 | (method === 8 ? 0x0006 : 0);
      if (flags & ~allowedFlags) reject(`unsupported ZIP general-purpose flags 0x${flags.toString(16)}`);
      if (diskStart !== 0) reject("ZIP entry starts on another disk");
      if (compressedSize === 0xffffffff || uncompressedSize === 0xffffffff || localOffset === 0xffffffff) reject("ZIP64 entry is not supported");
      if (method !== 0 && method !== 8) reject(`unsupported ZIP compression method ${method}`);
      if (uncompressedSize > MAX_ENTRY_UNCOMPRESSED || compressedSize > MAX_ENTRY_UNCOMPRESSED) {
        reject(`ZIP member exceeds the 128 MiB per-entry verification limit: ${JSON.stringify(decodeName(central.subarray(offset + 46, offset + 46 + nameLength), flags & 0x800 ? "utf8" : "ascii"))}`);
      }

      const rawName = central.subarray(offset + 46, offset + 46 + nameLength);
      const name = decodeName(rawName, flags & 0x800 ? "utf8" : "ascii");
      const extra = central.subarray(offset + 46 + nameLength, offset + 46 + nameLength + extraLength);
      inspectExtraFields(extra, "central directory");

      const unixHost = (madeBy >>> 8) === 3;
      const unixMode = unixHost ? externalAttributes >>> 16 : 0;
      const unixType = unixMode & 0xf000;
      if (unixType && unixType !== 0x8000 && unixType !== 0x4000) reject(`link or special ZIP member type for ${JSON.stringify(name)}`);
      if (unixMode & 0o7000) reject(`privileged or sticky ZIP mode bits for ${JSON.stringify(name)}`);
      if (unixMode & 0o0022) reject(`group/world-writable ZIP mode for ${JSON.stringify(name)}`);
      if (externalAttributes & 0x400) reject(`reparse-point ZIP member ${JSON.stringify(name)}`);
      const dosDirectory = (externalAttributes & 0x10) !== 0;
      const isDirectory = name.endsWith("/") || unixType === 0x4000 || dosDirectory;
      if (unixType === 0x8000 && isDirectory) reject(`directory/file type mismatch for ${JSON.stringify(name)}`);
      if (unixType === 0x4000 && !isDirectory) reject(`directory/file type mismatch for ${JSON.stringify(name)}`);
      if (isDirectory && (compressedSize !== 0 || uncompressedSize !== 0)) reject(`directory entry has data: ${JSON.stringify(name)}`);

      const member = validateMemberName(name, isDirectory);
      const safeMode = (unixMode & 0o777) || 0o644;
      members.push({ ...member, isDirectory, mode: safeMode });
      totalUncompressed += uncompressedSize;
      if (totalUncompressed > MAX_UNCOMPRESSED) reject("ZIP expands beyond the 2 GiB safety limit");

      const local = readAt(source, 30, localOffset);
      if (local.readUInt32LE(0) !== 0x04034b50) reject(`missing local header for ${JSON.stringify(name)}`);
      const localFlags = local.readUInt16LE(6);
      const localMethod = local.readUInt16LE(8);
      const localCrc = local.readUInt32LE(14);
      const localCompressedSize = local.readUInt32LE(18);
      const localUncompressedSize = local.readUInt32LE(22);
      const localNameLength = local.readUInt16LE(26);
      const localExtraLength = local.readUInt16LE(28);
      if (localFlags !== flags || localMethod !== method) reject(`local/central ZIP header mismatch for ${JSON.stringify(name)}`);
      if (localCrc !== central.readUInt32LE(offset + 16) || localCompressedSize !== compressedSize || localUncompressedSize !== uncompressedSize) {
        reject(`local/central ZIP sizes or checksum differ for ${JSON.stringify(name)}`);
      }
      const localName = readAt(source, localNameLength, localOffset + 30);
      if (!localName.equals(rawName)) reject(`local/central member names differ for ${JSON.stringify(name)}`);
      const localExtra = readAt(source, localExtraLength, localOffset + 30 + localNameLength);
      inspectExtraFields(localExtra, "local header");
      const dataStart = localOffset + 30 + localNameLength + localExtraLength;
      const dataEnd = dataStart + compressedSize;
      if (dataEnd > centralOffset) reject(`ZIP data overlaps central directory for ${JSON.stringify(name)}`);
      localRanges.push([localOffset, dataEnd, name]);
      if (!isDirectory) payloads.push({ dataStart, compressedSize, uncompressedSize, expectedCrc, method, name, mode: safeMode });
      offset = end;
    }
    localRanges.sort((a, b) => a[0] - b[0]);
    for (let i = 1; i < localRanges.length; i += 1) {
      if (localRanges[i][0] < localRanges[i - 1][1]) reject(`overlapping ZIP local records: ${localRanges[i - 1][2]} and ${localRanges[i][2]}`);
    }
    const result = validateMemberSet(members, expectedRoot);
    if (destination !== undefined) {
      const destinationPath = resolve(destination);
      const destinationInfo = lstatSync(destinationPath);
      if (!destinationInfo.isDirectory() || destinationInfo.isSymbolicLink()) reject("ZIP extraction destination must be an existing, non-symlink directory");
      if (readdirSync(destinationPath).length !== 0) reject("ZIP extraction destination must be empty");
      let ancestor = destinationPath;
      while (true) {
        const info = lstatSync(ancestor);
        // macOS reaches every TMPDIR through the system symlinks /var and /tmp,
        // which are part of the platform rather than an attack on the destination.
        if (info.isSymbolicLink() && ancestor !== "/var" && ancestor !== "/tmp") reject(`ZIP extraction destination has a symlink component: ${ancestor}`);
        const parent = dirname(ancestor);
        if (parent === ancestor) break;
        ancestor = parent;
      }
      for (const member of members) {
        if (member.isDirectory) ensureZipDirectory(destinationPath, member.name, createdDirectories);
      }
    }
    // Validate the actual member bytes, not just the CRC/size values repeated
    // in the local and central headers. Keep each allocation bounded and process
    // members sequentially so a compressed bomb cannot allocate the archive's
    // full aggregate expansion in one operation.
    for (const payload of payloads) {
      const compressed = readAt(source, payload.compressedSize, payload.dataStart);
      let content;
      if (payload.method === 0) {
        content = compressed;
      } else {
        try {
          content = inflateRawSync(compressed, { maxOutputLength: MAX_ENTRY_UNCOMPRESSED });
        } catch (error) {
          reject(`invalid or oversized deflate stream for ${JSON.stringify(payload.name)}: ${error.message}`);
        }
      }
      if (content.length !== payload.uncompressedSize) {
        reject(`ZIP uncompressed size mismatch for ${JSON.stringify(payload.name)}: expected ${payload.uncompressedSize}, got ${content.length}`);
      }
      if (crc32(content) !== payload.expectedCrc) reject(`ZIP CRC32 mismatch for ${JSON.stringify(payload.name)}`);
      if (destination !== undefined) {
        const destinationPath = resolve(destination);
        const parts = payload.name.split("/");
        const fileName = parts.pop();
        const parent = ensureZipDirectory(destinationPath, parts.join("/"), createdDirectories);
        const outputPath = join(parent, fileName);
        const outputFd = openSync(outputPath, "wx", payload.mode || 0o644);
        createdFiles.push(outputPath);
        try {
          writeFileSync(outputFd, content);
        } finally {
          closeSync(outputFd);
        }
      }
    }
    return result;
  } catch (error) {
    for (const file of createdFiles.reverse()) {
      try { unlinkSync(file); } catch { /* preserve the original extraction failure */ }
    }
    for (const directory of createdDirectories.reverse()) {
      try { rmdirSync(directory); } catch { /* preserve the original extraction failure */ }
    }
    throw error;
  }
}

export function verifyZipArchive(zipPathOrBytes, expectedRoot) {
  if (Buffer.isBuffer(zipPathOrBytes)) return inspectZipArchive(zipPathOrBytes, expectedRoot);
  const zipPath = zipPathOrBytes;
  const fd = openSync(zipPath, "r");
  try {
    return inspectZipArchive(fd, expectedRoot);
  } finally {
    closeSync(fd);
  }
}

/** Extract a ZIP from one bounded byte snapshot, never reopening its pathname. */
export function extractZipArchive(zipPathOrBytes, destination, expectedRoot, expectedSha256) {
  const archiveBytes = Buffer.isBuffer(zipPathOrBytes) ? zipPathOrBytes : readPinnedArchiveBytes(zipPathOrBytes);
  verifyPinnedArchiveSha256(archiveBytes, expectedSha256);
  return inspectZipArchive(archiveBytes, expectedRoot, destination);
}

function octalField(field, label) {
  if (field[0] & 0x80) reject(`base-256 tar ${label} field is not supported`);
  const text = field.toString("ascii").replace(/\0.*$/s, "").trim();
  if (!text) return 0;
  if (!/^[0-7]+$/.test(text)) reject(`invalid tar ${label} field`);
  const value = Number.parseInt(text, 8);
  if (!Number.isSafeInteger(value)) reject(`tar ${label} field exceeds safe integer range`);
  return value;
}

function nulString(field) {
  const end = field.indexOf(0);
  return decodeName(end < 0 ? field : field.subarray(0, end));
}

function parsePax(payload, allowedKeys) {
  const result = {};
  let offset = 0;
  while (offset < payload.length) {
    const space = payload.indexOf(0x20, offset);
    if (space < 0) reject("malformed PAX record length");
    const lengthText = payload.subarray(offset, space).toString("ascii");
    if (!/^\d+$/.test(lengthText)) reject("invalid PAX record length");
    const length = Number(lengthText);
    if (length <= space - offset + 2 || offset + length > payload.length || payload[offset + length - 1] !== 0x0a) reject("truncated or unterminated PAX record");
    const record = decodeName(payload.subarray(space + 1, offset + length - 1));
    const equals = record.indexOf("=");
    if (equals <= 0) reject("malformed PAX key/value record");
    const key = record.slice(0, equals);
    const value = record.slice(equals + 1);
    if (!allowedKeys.has(key)) reject(`unsupported PAX metadata key ${JSON.stringify(key)}`);
    if (Object.hasOwn(result, key)) reject(`duplicate PAX metadata key ${JSON.stringify(key)}`);
    result[key] = value;
    offset += length;
  }
  if (Object.keys(result).length === 0) reject("empty PAX metadata record");
  return result;
}

class StreamReader {
  constructor(iterable) {
    this.iterator = iterable[Symbol.asyncIterator]();
    this.chunks = [];
    this.available = 0;
    this.done = false;
    this.bytesRead = 0;
  }

  async read(length, allowEof = false) {
    this.bytesRead += length;
    if (this.bytesRead > MAX_TAR_STREAM_BYTES) reject("decompressed tar stream exceeds the safety limit");
    while (this.available < length && !this.done) {
      const next = await this.iterator.next();
      if (next.done) { this.done = true; break; }
      const chunk = Buffer.from(next.value);
      this.chunks.push(chunk);
      this.available += chunk.length;
    }
    if (this.available === 0 && this.done && allowEof) return null;
    if (this.available < length) reject("truncated tar archive");
    const output = Buffer.allocUnsafe(length);
    let written = 0;
    while (written < length) {
      const first = this.chunks[0];
      const take = Math.min(first.length, length - written);
      first.copy(output, written, 0, take);
      written += take;
      this.available -= take;
      if (take === first.length) this.chunks.shift();
      else this.chunks[0] = first.subarray(take);
    }
    return output;
  }

  async skip(length) {
    let remaining = length;
    while (remaining > 0) {
      const take = Math.min(remaining, 64 * 1024);
      await this.read(take);
      remaining -= take;
    }
  }

  async readSome(maxLength) {
    while (this.available < maxLength && !this.done) {
      const next = await this.iterator.next();
      if (next.done) { this.done = true; break; }
      const chunk = Buffer.from(next.value);
      this.chunks.push(chunk);
      this.available += chunk.length;
    }
    if (this.available === 0 && this.done) return null;
    return this.read(Math.min(maxLength, this.available));
  }

  async drainZeroPadding() {
    let padding = 0;
    while (true) {
      const chunk = await this.readSome(64 * 1024);
      if (!chunk) return;
      padding += chunk.length;
      if (padding > MAX_TAR_TRAILING_PADDING) reject("tar trailing zero padding exceeds the safety limit");
      if (chunk.some((byte) => byte !== 0)) reject("non-zero data follows tar end markers");
    }
  }
}

function validateRawTarHeaderName(name, isDirectory, hasPathOverride) {
  if (!name) return;
  if (name.startsWith("/") || /^[A-Za-z]:/.test(name) || name.includes("\\") || /[\x00-\x1f\x7f]/.test(name)) {
    reject(`unsafe raw tar header path ${JSON.stringify(name)}`);
  }
  const parts = name.split("/");
  if (parts.some((part, index) => part === ".." || (part === "." && !((isDirectory || hasPathOverride) && index === parts.length - 1)) || (part === "" && index !== parts.length - 1))) {
    reject(`unsafe raw tar header path ${JSON.stringify(name)}`);
  }
}

async function verifyTarReader(reader, expectedRoot) {
  const members = [];
  let globalPax = {};
  let localPax = {};
  let longName = null;
  let totalUncompressed = 0;
  let totalMetadata = 0;
  let headerCount = 0;
  let sawEnd = false;

  while (true) {
    const header = await reader.read(BLOCK, true);
    if (!header) break;
    if (header.every((byte) => byte === 0)) {
      const second = await reader.read(BLOCK, true);
      if (!second || second.some((byte) => byte !== 0)) reject("tar archive has only one end marker");
      if (Object.keys(localPax).length > 0 || longName !== null) reject("tar archive ends with unattached path metadata");
      sawEnd = true;
      await reader.drainZeroPadding();
      break;
    }

    const storedChecksum = octalField(header.subarray(148, 156), "checksum");
    let checksum = 0;
    for (let i = 0; i < BLOCK; i += 1) checksum += i >= 148 && i < 156 ? 32 : header[i];
    if (checksum !== storedChecksum) reject("tar header checksum mismatch");

    const name = nulString(header.subarray(0, 100));
    const magic = header.subarray(257, 263).toString("ascii");
    const version = header.subarray(263, 265).toString("ascii");
    let prefix = "";
    if (magic === "ustar\0") {
      if (version !== "00") reject("unsupported POSIX USTAR version");
      prefix = nulString(header.subarray(345, 500));
    } else if (magic === "ustar ") {
      // GNU OLDGNU headers reuse the USTAR prefix area for atime, ctime and
      // sparse metadata. Treating those bytes as a path prefix disagrees with
      // GNU tar and bsdtar, which ignore them when resolving the member name.
      if (version !== " \0") reject("unsupported GNU tar header version");
    } else if (magic !== "\0\0\0\0\0\0" || version !== "\0\0") {
      reject("unsupported tar header magic or version");
    }
    const headerName = prefix ? `${prefix}/${name}` : name;
    const headerSize = octalField(header.subarray(124, 136), "size");
    if (headerSize > MAX_ENTRY_UNCOMPRESSED) reject("tar header size exceeds the 128 MiB per-entry safety limit");
    const mode = octalField(header.subarray(100, 108), "mode");
    // UID/GID values are parsed for validity, but extraction must never restore
    // archive ownership; the platform-specific tar invocation disables it.
    octalField(header.subarray(108, 116), "uid");
    octalField(header.subarray(116, 124), "gid");
    const type = String.fromCharCode(header[156] || 48);
    headerCount += 1;
    if (headerCount > MAX_ENTRIES * 2) reject("tar header count exceeds the safety limit");

    if (type === "L" || type === "x" || type === "g") {
      if (headerSize > MAX_METADATA) reject("tar metadata record exceeds 1 MiB");
      totalMetadata += headerSize;
      if (totalMetadata > MAX_TAR_METADATA_TOTAL) reject("tar metadata exceeds the cumulative safety limit");
      const payload = await reader.read(headerSize);
      await reader.skip((BLOCK - (headerSize % BLOCK)) % BLOCK);
      if (type === "L") {
        if (longName !== null) reject("duplicate GNU long-name metadata before a file entry");
        longName = decodeName(payload).replace(/[\0\n]+$/g, "");
        if (!longName) reject("empty GNU long-name metadata");
      } else {
        const values = parsePax(payload, type === "g"
          ? new Set(["mtime", "atime", "ctime"])
          : new Set(["path", "size", "mtime", "atime", "ctime"]));
        if (type === "g") {
          if (Object.keys(values).some((key) => Object.hasOwn(globalPax, key))) reject("duplicate global PAX metadata key");
          globalPax = { ...globalPax, ...values };
        } else {
          if (Object.keys(values).some((key) => Object.hasOwn(localPax, key))) reject("duplicate local PAX metadata key");
          localPax = { ...localPax, ...values };
        }
      }
      continue;
    }

    if (type !== "0" && type !== "\0" && type !== "5") {
      reject(`tar link or special member type ${JSON.stringify(type)} is not allowed`);
    }
    if (mode & 0o7000) reject("tar entry requests privileged or sticky mode bits");
    if (mode & 0o0022) reject("tar entry requests group/world-writable permissions");
    const pax = { ...globalPax, ...localPax };
    if (pax.path && longName !== null) reject("conflicting PAX path and GNU long-name overrides are not allowed");
    const isDirectory = type === "5";
    validateRawTarHeaderName(headerName, isDirectory, pax.path !== undefined || longName !== null);
    const rawMemberName = pax.path ?? longName ?? headerName;
    // GNU tar commonly writes directory entries as `path/.`; this is the
    // same directory, not a traversal component. Canonicalize only that final
    // component, while rejecting every interior `.` and all `..` components.
    const memberName = isDirectory && rawMemberName.endsWith("/.") ? rawMemberName.slice(0, -2) : rawMemberName;
    const size = pax.size === undefined ? headerSize : Number(pax.size);
    if (!Number.isSafeInteger(size) || size < 0 || (pax.size !== undefined && !/^\d+$/.test(pax.size))) reject("invalid PAX file size");
    if (pax.size !== undefined && size !== headerSize) reject("PAX size override differs from the tar header size");
    if (size > MAX_ENTRY_UNCOMPRESSED) reject("tar entry exceeds the 128 MiB per-entry safety limit");
    if (type === "5" && size !== 0) reject("tar directory entry has file data");
    const member = validateMemberName(memberName, isDirectory);
    if (members.length >= MAX_ENTRIES) reject("tar entry count exceeds the safety limit");
    members.push({ ...member, isDirectory });
    totalUncompressed += size;
    if (totalUncompressed > MAX_UNCOMPRESSED) reject("tar expands beyond the 2 GiB safety limit");
    await reader.skip(size + ((BLOCK - (size % BLOCK)) % BLOCK));
    localPax = {};
    longName = null;
  }
  if (!sawEnd) reject("tar archive is missing its end markers");
  return validateMemberSet(members, expectedRoot);
}

export async function verifyTarArchive(tarPath, expectedRoot) {
  // A Buffer is an immutable snapshot already read from one opened file. This
  // lets callers verify and feed the exact same bytes to an extractor on stdin,
  // without reopening an attacker-replaceable archive pathname.
  const source = Buffer.isBuffer(tarPath) ? Readable.from([tarPath]) : createReadStream(tarPath);
  const gunzip = createGunzip();
  // Readable.pipe() does not forward source errors to its destination. Without
  // this bridge, ENOENT (or an I/O failure) leaves the async iterator waiting
  // forever while the source emits an unhandled error. Destroying the
  // decompressor with the original error makes the verifier reject normally.
  source.once("error", (error) => gunzip.destroy(error));
  source.pipe(gunzip);
  return verifyTarReader(new StreamReader(gunzip), expectedRoot);
}

function readPinnedArchiveBytes(archivePath) {
  const fd = openSync(archivePath, "r");
  try {
    const initialSize = fstatSync(fd).size;
    if (!Number.isSafeInteger(initialSize) || initialSize <= 0 || initialSize > MAX_PINNED_ARCHIVE_BYTES) {
      reject(`archive size is outside the supported pinned-read limit (${MAX_PINNED_ARCHIVE_BYTES} bytes)`);
    }
    const bytes = Buffer.allocUnsafe(initialSize);
    let offset = 0;
    while (offset < initialSize) {
      const count = readSync(fd, bytes, offset, initialSize - offset, offset);
      if (count === 0) reject("archive was truncated while its verified byte snapshot was being read");
      offset += count;
    }
    if (fstatSync(fd).size !== initialSize) reject("archive changed size while its verified byte snapshot was being read");
    return bytes;
  } finally {
    closeSync(fd);
  }
}

function openDirectoryNoFollow(directoryPath) {
  const flags = fsConstants.O_RDONLY | fsConstants.O_DIRECTORY | fsConstants.O_NOFOLLOW;
  if (process.platform === "darwin") {
    // macOS /dev/fd/N opens the descriptor itself but cannot resolve path
    // components below it, so the Linux descriptor descent fails with ENOENT
    // /dev/fd/N/<component> (measured: /dev/fd/12/Users on macOS 15). The
    // caller passes a realpath, so every remaining component is a real
    // directory; walk it with lstat and open it once. The caller's dev/ino
    // re-check after this call still catches a replaced destination.
    let walk = sep;
    for (const component of directoryPath.split(sep).filter(Boolean)) {
      walk = join(walk, component);
      if (!lstatSync(walk).isDirectory()) {
        reject(`tar extraction path component is not a directory: ${component}`);
      }
    }
    const descriptor = openSync(directoryPath, flags);
    if (!fstatSync(descriptor).isDirectory()) {
      closeSync(descriptor);
      reject(`tar extraction path is not a directory: ${directoryPath}`);
    }
    return descriptor;
  }
  const descriptorRoot = process.platform === "linux" ? "/proc/self/fd" : "/dev/fd";
  let parentFd = openSync(sep, flags);
  try {
    for (const component of directoryPath.split(sep).filter(Boolean)) {
      const childFd = openSync(`${descriptorRoot}/${parentFd}/${component}`, flags);
      if (!fstatSync(childFd).isDirectory()) {
        closeSync(childFd);
        reject(`tar extraction path component is not a directory: ${component}`);
      }
      closeSync(parentFd);
      parentFd = childFd;
    }
    const result = parentFd;
    parentFd = undefined;
    return result;
  } finally {
    if (parentFd !== undefined) closeSync(parentFd);
  }
}

/** Bind a checksum verified earlier to the exact snapshot consumed by extraction. */
export function verifyPinnedArchiveSha256(archiveBytes, expectedSha256) {
  if (!Buffer.isBuffer(archiveBytes)) reject("pinned archive checksum requires a Buffer snapshot");
  if (typeof expectedSha256 !== "string" || !/^[0-9a-f]{64}$/i.test(expectedSha256)) {
    reject("expected archive SHA-256 must be exactly 64 hexadecimal characters");
  }
  const actual = createHash("sha256").update(archiveBytes).digest("hex");
  if (actual !== expectedSha256.toLowerCase()) {
    reject(`archive SHA-256 mismatch: expected ${expectedSha256.toLowerCase()}, got ${actual}`);
  }
}

/** Verify and extract one pinned TAR.GZ byte snapshot through tar's stdin. */
export async function extractTarArchive(archivePathOrBytes, destination, expectedRoot, expectedSha256) {
  const requestedPath = resolve(destination);
  const requestedInfo = lstatSync(requestedPath);
  if (!requestedInfo.isDirectory() || requestedInfo.isSymbolicLink()) {
    reject("tar extraction destination must be an existing, non-symlink directory");
  }
  // Resolve the caller's path for the descriptor-pinned extraction below. The
  // ancestor walk still runs on the caller's path so a symlinked ancestor is
  // visible, with the macOS system symlinks /var and /tmp allowed.
  let destinationPath;
  try {
    destinationPath = realpathSync(requestedPath);
  } catch {
    reject("tar extraction destination cannot be resolved to a real path");
  }
  const destinationInfo = lstatSync(destinationPath);
  if (!destinationInfo.isDirectory() || destinationInfo.isSymbolicLink()) {
    reject("tar extraction destination must be an existing, non-symlink directory");
  }
  if (readdirSync(destinationPath).length !== 0) reject("tar extraction destination must be empty");
  // Walk the caller's path, not the realpath: realpathSync above would hide a
  // symlinked ancestor. macOS reaches every TMPDIR through the system symlinks
  // /var and /tmp; those are part of the platform, not an attack on the
  // destination. Every other symlinked ancestor is still rejected.
  let ancestor = requestedPath;
  while (true) {
    const info = lstatSync(ancestor);
    if (info.isSymbolicLink() && ancestor !== "/var" && ancestor !== "/tmp") {
      reject(`tar extraction destination has a symlink component: ${ancestor}`);
    }
    const parent = dirname(ancestor);
    if (parent === ancestor) break;
    ancestor = parent;
  }
  const archiveBytes = Buffer.isBuffer(archivePathOrBytes) ? archivePathOrBytes : readPinnedArchiveBytes(archivePathOrBytes);
  verifyPinnedArchiveSha256(archiveBytes, expectedSha256);
  const result = await verifyTarArchive(archiveBytes, expectedRoot);
  // Open the destination itself before invoking an external extractor. Passing
  // this directory descriptor to tar prevents a pathname replacement between
  // validation and extraction from redirecting writes through a symlink. GNU
  // tar resolves /proc/self/fd/N. macOS tar resolves /dev/fd/N for the fd
  // itself, which is all the stdio handoff needs; the /dev/fd path is never
  // used to descend (that causes ENOENT /dev/fd/N/<component>).
  if (process.platform !== "linux" && process.platform !== "darwin") {
    reject(`descriptor-anchored tar extraction is not supported on ${process.platform}`);
  }
  const previousUmask = process.umask(0o077);
  try {
    if (process.platform === "linux") {
      const destinationFd = openDirectoryNoFollow(destinationPath);
      try {
        const openedInfo = fstatSync(destinationFd);
        const currentInfo = lstatSync(destinationPath);
        if (!openedInfo.isDirectory() || currentInfo.isSymbolicLink()
          || openedInfo.dev !== destinationInfo.dev || openedInfo.ino !== destinationInfo.ino
          || currentInfo.dev !== openedInfo.dev || currentInfo.ino !== openedInfo.ino) {
          reject("tar extraction destination changed while it was being opened");
        }
        execFileSync(
          "tar",
          ["-xzf", "-", "-C", "/proc/self/fd/3", "--strip-components=1", "-o"],
          { input: archiveBytes, stdio: ["pipe", "ignore", "pipe", destinationFd] },
        );
        const afterInfo = lstatSync(destinationPath);
        const openedAfterInfo = fstatSync(destinationFd);
        if (afterInfo.isSymbolicLink() || afterInfo.dev !== openedAfterInfo.dev || afterInfo.ino !== openedAfterInfo.ino) {
          reject("tar extraction destination was replaced during extraction");
        }
      } finally {
        closeSync(destinationFd);
      }
    } else {
      // macOS /dev/fd exposes a descriptor but not a path tar can chdir through:
      // the walk failed with ENOENT /dev/fd/12/Users and tar through
      // /dev/fd/3 died with EPIPE. Extract into the realpath validated above
      // instead, and keep the same dev/ino replacement re-check afterwards.
      execFileSync(
        "tar",
        ["-xzf", "-", "-C", destinationPath, "--strip-components=1", "-o"],
        { input: archiveBytes, stdio: ["pipe", "ignore", "pipe"] },
      );
      const afterInfo = lstatSync(destinationPath);
      if (afterInfo.isSymbolicLink() || afterInfo.dev !== destinationInfo.dev || afterInfo.ino !== destinationInfo.ino) {
        reject("tar extraction destination was replaced during extraction");
      }
    }
  } finally {
    process.umask(previousUmask);
  }
  return result;
}

/** Whether this file is the module node was asked to run. Compare real paths:
 * on macOS a TMPDIR like /var/folders/... is reached through the /var symlink,
 * so the argv path and import.meta.url disagree textually while naming the same
 * file -- and the CLI silently did nothing. */
function invokedDirectly() {
  if (!process.argv[1]) return false;
  try {
    return realpathSync(resolve(process.argv[1])) === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
}

if (invokedDirectly()) {
  const [, , kind, archivePath, destinationOrRoot, expectedRoot, expectedSha256] = process.argv;
  const extractMode = kind === "extract-tar.gz" || kind === "extract-zip";
  if (!kind || !archivePath || !["zip", "tar.gz", "extract-tar.gz", "extract-zip"].includes(kind) || (extractMode && (!destinationOrRoot || !/^[0-9a-f]{64}$/i.test(expectedSha256 ?? "")))) {
    process.stderr.write("Usage: node archive-safety.mjs <zip|tar.gz> <archive-path> [expected-root] | <extract-tar.gz|extract-zip> <archive-path> <destination> <expected-root> <expected-sha256>\n");
    process.exitCode = 2;
  } else {
    const operation = kind === "extract-tar.gz"
      ? extractTarArchive(archivePath, destinationOrRoot, expectedRoot, expectedSha256)
      : kind === "extract-zip"
        ? Promise.resolve().then(() => extractZipArchive(archivePath, destinationOrRoot, expectedRoot, expectedSha256))
      : kind === "zip"
        ? Promise.resolve().then(() => verifyZipArchive(archivePath, destinationOrRoot))
        : verifyTarArchive(archivePath, destinationOrRoot);
    operation.then(
      (result) => process.stdout.write(`${kind.startsWith("extract-") ? "Archive extraction passed" : "Archive preflight passed"}: root=${result.root} entries=${result.entries} files=${result.files}\n`),
      (error) => { process.stderr.write(`${error.message}\n`); process.exitCode = 1; },
    );
  }
}
