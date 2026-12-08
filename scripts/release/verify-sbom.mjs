#!/usr/bin/env node
// Copyright 2026 Ix Infrastructure Inc.

import { constants, readFileSync } from "node:fs";
import { lstat, open, readdir, readFile } from "node:fs/promises";
import { join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import Ajv from "ajv";

const spdx23Schema = JSON.parse(readFileSync(new URL("./spdx-2.3.schema.json", import.meta.url), "utf8"));
const ajv = new Ajv({ allErrors: true, strict: false });
const validateSpdx23Schema = ajv.compile(spdx23Schema);

function fail(message) {
  throw new Error(message);
}

const READ_NOFOLLOW = constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0);

/** Read a JSON manifest through one descriptor opened no-follow, so the file
 * that is checked is the file that is parsed even if the path is replaced in
 * between (a check-then-use race static analysis correctly flags). */
async function readRegularManifest(file, notRegularMessage) {
  const handle = await open(file, READ_NOFOLLOW);
  try {
    const stat = await handle.stat();
    if (!stat.isFile()) fail(notRegularMessage);
    return JSON.parse(await handle.readFile("utf8"));
  } finally {
    await handle.close();
  }
}

export async function collectPackages(nodeModules, inventory = new Map(), required = true) {
  try {
    const directoryStat = await lstat(nodeModules);
    if (directoryStat.isSymbolicLink() || !directoryStat.isDirectory()) {
      fail(`shipped node_modules path is not a real directory: ${nodeModules}`);
    }
  } catch (error) {
    if (error?.code === "ENOENT" && !required) return inventory;
    throw error;
  }
  let entries;
  try {
    entries = await readdir(nodeModules, { withFileTypes: true });
  } catch (error) {
    if (error?.code === "ENOENT" && !required) return inventory;
    if (error?.code === "ENOENT") fail(`shipped dependency directory is missing: ${nodeModules}`);
    throw error;
  }

  for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name, "en"))) {
    if (entry.isSymbolicLink()) fail(`unexpected symlink in shipped dependency tree: ${join(nodeModules, entry.name)}`);
    if (!entry.isDirectory()) continue;
    const directory = join(nodeModules, entry.name);
    if (entry.name.startsWith(".")) continue;
    if (entry.name.startsWith("@")) {
      await collectPackages(directory, inventory, false);
      continue;
    }
    const manifest = join(directory, "package.json");
    try {
      const pkg = await readRegularManifest(manifest, `shipped package manifest is not a regular file: ${manifest}`);
      if (typeof pkg.name !== "string" || !pkg.name || typeof pkg.version !== "string" || !pkg.version) {
        fail(`invalid package name or version in shipped manifest ${manifest}`);
      }
      inventory.set(`${pkg.name}@${pkg.version}`, manifest);
    } catch (error) {
      if (error?.code === "ENOENT") fail(`package manifest is missing from shipped package directory: ${directory}`);
      throw new Error(`invalid shipped package manifest ${manifest}: ${error.message}`);
    }
    await collectPackages(join(directory, "node_modules"), inventory, false);
  }
  return inventory;
}

export async function collectShippedPackages(stagingRoot) {
  const root = resolve(stagingRoot);
  const inventory = new Map();
  await collectPackages(join(root, "cli", "node_modules"), inventory);
  await collectPackages(join(root, "core-ingestion", "node_modules"), inventory);
  if (inventory.size === 0) fail("no shipped npm dependencies were found in the release staging tree");
  return new Map([...inventory].map(([key, manifest]) => [key, relative(root, manifest).split("\\").join("/")]));
}

/** Ensure every direct production and optional grammar dependency declared by
 * the two shipped applications is present in that application's pruned tree.
 * Optional dependencies are not optional for this release artifact: if npm
 * silently omits a grammar, release CI must fail rather than ship a degraded
 * parser inventory. */
export async function verifyDeclaredProductionDependencies(stagingRoot) {
  for (const project of ["cli", "core-ingestion"]) {
    const projectRoot = join(resolve(stagingRoot), project);
    const manifestPath = join(projectRoot, "package.json");
    let projectManifest;
    try {
      projectManifest = await readRegularManifest(manifestPath, `shipped project manifest is not a regular file: ${manifestPath}`);
    } catch (error) {
      if (error?.code === "ENOENT") fail(`shipped project manifest is missing: ${manifestPath}`);
      throw new Error(`invalid shipped project manifest ${manifestPath}: ${error.message}`);
    }

    for (const kind of ["dependencies", "optionalDependencies"]) {
      const declared = projectManifest[kind] ?? {};
      if (!declared || typeof declared !== "object" || Array.isArray(declared)) {
        fail(`${manifestPath} has an invalid ${kind} object`);
      }
      for (const name of Object.keys(declared).sort((a, b) => a.localeCompare(b, "en"))) {
        const packageManifest = join(projectRoot, "node_modules", ...name.split("/"), "package.json");
        try {
          const installed = await readRegularManifest(packageManifest, `declared ${kind === "optionalDependencies" ? "optional dependency" : "production dependency"} ${name} is not a regular shipped package manifest`);
          if (installed.name !== name || typeof installed.version !== "string" || !installed.version) {
            fail(`declared ${kind === "optionalDependencies" ? "optional dependency" : "production dependency"} ${name} is missing or has invalid installed identity`);
          }
        } catch (error) {
          if (error?.code === "ENOENT") {
            fail(`declared ${kind === "optionalDependencies" ? "optional dependency" : "production dependency"} ${name} is missing from ${project}/node_modules`);
          }
          throw new Error(`cannot verify declared package ${name} in ${project}: ${error.message}`);
        }
      }
    }
  }
}

export function npmPurl(name, version) {
  const encodedName = name.split("/").map((part) => encodeURIComponent(part)).join("/");
  return `pkg:npm/${encodedName}@${encodeURIComponent(version)}`;
}

/** Validate the SPDX 2.3 document envelope, identifiers and local graph. */
export function validateSpdxDocument(sbom) {
  if (!validateSpdx23Schema(sbom)) {
    fail(`SPDX 2.3 JSON Schema validation failed: ${ajv.errorsText(validateSpdx23Schema.errors, { separator: "; " })}`);
  }
  if (sbom?.spdxVersion !== "SPDX-2.3") fail("SBOM must be an SPDX-2.3 JSON document");
  if (sbom.dataLicense !== "CC0-1.0") fail("SPDX dataLicense must be CC0-1.0");
  if (sbom.SPDXID !== "SPDXRef-DOCUMENT") fail("SPDX document SPDXID must be SPDXRef-DOCUMENT");
  if (typeof sbom.name !== "string" || !sbom.name.trim()) fail("SPDX document name is missing");
  if (typeof sbom.documentNamespace !== "string" || !sbom.documentNamespace.trim()) fail("SPDX documentNamespace is missing");
  try {
    new URL(sbom.documentNamespace);
  } catch {
    fail("SPDX documentNamespace must be an absolute URI");
  }
  if (!sbom.creationInfo || !Array.isArray(sbom.creationInfo.creators) || sbom.creationInfo.creators.length === 0) {
    fail("SPDX creationInfo.creators must contain at least one creator");
  }
  if (typeof sbom.creationInfo.created !== "string" || !Number.isFinite(Date.parse(sbom.creationInfo.created))) {
    fail("SPDX creationInfo.created must be a valid timestamp");
  }
  if (!Array.isArray(sbom.packages) || !Array.isArray(sbom.relationships)) {
    fail("SPDX document must contain packages and relationships arrays");
  }

  const identifiers = new Set(["SPDXRef-DOCUMENT"]);
  const addIdentifiers = (items, label, nameField) => {
    if (items === undefined) return;
    if (!Array.isArray(items)) fail(`SPDX ${label} must be an array`);
    for (const item of items) {
      if (!item || typeof item.SPDXID !== "string" || !/^SPDXRef-[A-Za-z0-9.-]+$/.test(item.SPDXID)) {
        fail(`SPDX ${label} entry has an invalid SPDXID`);
      }
      if (identifiers.has(item.SPDXID)) fail(`duplicate SPDX identifier ${item.SPDXID}`);
      identifiers.add(item.SPDXID);
      if (typeof item[nameField] !== "string" || !item[nameField].trim()) {
        fail(`SPDX ${label} entry ${item.SPDXID} is missing ${nameField}`);
      }
    }
  };
  addIdentifiers(sbom.packages, "packages", "name");
  addIdentifiers(sbom.files, "files", "fileName");
  addIdentifiers(sbom.snippets, "snippets", "name");

  const externalDocumentRefs = new Set(
    (Array.isArray(sbom.externalDocumentRefs) ? sbom.externalDocumentRefs : [])
      .map((reference) => reference?.externalDocumentId)
      .filter((id) => typeof id === "string"),
  );
  const isKnownEndpoint = (id) =>
    identifiers.has(id) ||
    (typeof id === "string" && /^DocumentRef-[A-Za-z0-9.-]+:SPDXRef-[A-Za-z0-9.-]+$/.test(id) && externalDocumentRefs.has(id.split(":")[0]));

  for (const relationship of sbom.relationships) {
    if (
      !relationship ||
      typeof relationship.spdxElementId !== "string" ||
      typeof relationship.relatedSpdxElement !== "string" ||
      typeof relationship.relationshipType !== "string" ||
      !relationship.relationshipType
    ) {
      fail("SPDX relationship is missing an endpoint or relationshipType");
    }
    if (!isKnownEndpoint(relationship.spdxElementId) || !isKnownEndpoint(relationship.relatedSpdxElement)) {
      fail(`dangling SPDX relationship ${relationship.spdxElementId} ${relationship.relationshipType} ${relationship.relatedSpdxElement}`);
    }
  }

  const describedRoots = sbom.relationships
    .filter((relationship) => relationship.spdxElementId === "SPDXRef-DOCUMENT" && relationship.relationshipType === "DESCRIBES")
    .map((relationship) => relationship.relatedSpdxElement);
  if (describedRoots.length === 0) fail("SPDX document has no DESCRIBES relationship");
  return { describedRoots };
}

export function sbomPackageKeys(sbom) {
  if (!Array.isArray(sbom.packages)) fail("SPDX document has no packages array");
  const keys = new Set();
  for (const pkg of sbom.packages) {
    const npmReferences = Array.isArray(pkg.externalRefs) ? pkg.externalRefs.filter((reference) =>
      reference?.referenceCategory === "PACKAGE-MANAGER" &&
      reference.referenceType === "purl" &&
      typeof reference.referenceLocator === "string" &&
      reference.referenceLocator.startsWith("pkg:npm/")) : [];
    if (npmReferences.length === 0) continue;
    if (npmReferences.length !== 1) fail(`SPDX component ${pkg.SPDXID} has multiple npm package URLs`);
    if (typeof pkg.name !== "string" || !pkg.name || typeof pkg.versionInfo !== "string" || !pkg.versionInfo) {
      fail(`SPDX npm component ${pkg.SPDXID} is missing its package name or version`);
    }
    const expectedPurl = npmPurl(pkg.name, pkg.versionInfo);
    if (npmReferences[0].referenceLocator !== expectedPurl) {
      fail(`SPDX npm component ${pkg.SPDXID} has a package URL that does not match ${pkg.name}@${pkg.versionInfo}`);
    }
    const key = `${pkg.name}@${pkg.versionInfo}`;
    if (keys.has(key)) fail(`multiple SPDX components represent shipped npm package ${key}`);
    keys.add(key);
  }
  return keys;
}

export async function verifySbom(stagingRoot, sbomPath) {
  const inventory = await collectShippedPackages(stagingRoot);
  await verifyDeclaredProductionDependencies(stagingRoot);
  const sbom = JSON.parse(await readFile(resolve(sbomPath), "utf8"));
  const { describedRoots } = validateSpdxDocument(sbom);

  const represented = sbomPackageKeys(sbom);
  const missing = [...inventory.keys()].filter((key) => !represented.has(key)).sort();
  if (missing.length > 0) {
    fail(`SPDX inventory is incomplete: ${missing.length}/${inventory.size} shipped npm packages are missing:\n${missing.slice(0, 40).join("\n")}${missing.length > 40 ? "\n..." : ""}`);
  }
  const unexpected = [...represented].filter((key) => !inventory.has(key)).sort();
  if (unexpected.length > 0) {
    fail(`SPDX inventory contains ${unexpected.length} npm SPDX components that are not present in the shipped inventory:\n${unexpected.slice(0, 40).join("\n")}${unexpected.length > 40 ? "\n..." : ""}`);
  }
  for (const key of inventory.keys()) {
    const [name, version] = [key.slice(0, key.lastIndexOf("@")), key.slice(key.lastIndexOf("@") + 1)];
    const pkg = sbom.packages.find((candidate) =>
      candidate.name === name && candidate.versionInfo === version &&
      Array.isArray(candidate.externalRefs) && candidate.externalRefs.some((reference) =>
        reference.referenceCategory === "PACKAGE-MANAGER" && reference.referenceType === "purl" && reference.referenceLocator === npmPurl(name, version)));
    if (!pkg) fail(`SPDX inventory is incomplete: ${key} has no matching npm component`);
    const linked = describedRoots.includes(pkg.SPDXID) || sbom.relationships.some((relationship) =>
      describedRoots.includes(relationship.spdxElementId) &&
      relationship.relatedSpdxElement === pkg.SPDXID &&
      relationship.relationshipType === "CONTAINS");
    if (!linked) fail(`SPDX npm component ${key} is not linked from a document-described root`);
  }
  return { shippedPackages: inventory.size, sbomPackages: represented.size };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const [, , stagingRoot, sbomPath] = process.argv;
  if (!stagingRoot || !sbomPath) {
    process.stderr.write("Usage: node scripts/release/verify-sbom.mjs <staging-root> <spdx-json>\n");
    process.exitCode = 2;
  } else {
    verifySbom(stagingRoot, sbomPath).then(
      (result) => process.stdout.write(`SBOM verified: ${result.shippedPackages} shipped npm package versions represented (${result.sbomPackages} SPDX package versions)\n`),
      (error) => {
        process.stderr.write(`SBOM verification failed: ${error.message}\n`);
        process.exitCode = 1;
      },
    );
  }
}
