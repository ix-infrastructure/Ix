#!/usr/bin/env node
// Copyright 2026 Ix Infrastructure Inc.

import { createHash } from "node:crypto";
import { readFile, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { collectShippedPackages, npmPurl, validateSpdxDocument } from "./verify-sbom.mjs";

function fail(message) {
  throw new Error(message);
}

function packageComponent(key, manifestPath) {
  const separator = key.lastIndexOf("@");
  const name = key.slice(0, separator);
  const version = key.slice(separator + 1);
  const purl = npmPurl(name, version);
  const digest = createHash("sha256").update(purl).digest("hex").slice(0, 24);
  return {
    name,
    SPDXID: `SPDXRef-Package-npm-${digest}`,
    versionInfo: version,
    downloadLocation: "NOASSERTION",
    filesAnalyzed: false,
    primaryPackagePurpose: "LIBRARY",
    sourceInfo: `derived from shipped dependency manifest ${manifestPath}`,
    licenseConcluded: "NOASSERTION",
    licenseDeclared: "NOASSERTION",
    copyrightText: "NOASSERTION",
    externalRefs: [
      {
        referenceCategory: "PACKAGE-MANAGER",
        referenceType: "purl",
        referenceLocator: purl,
      },
    ],
  };
}

export async function addNpmPackagesToSbom(stagingRoot, sbomPath) {
  const inventory = await collectShippedPackages(stagingRoot);
  const absoluteSbomPath = resolve(sbomPath);
  const sbom = JSON.parse(await readFile(absoluteSbomPath, "utf8"));
  const { describedRoots } = validateSpdxDocument(sbom);

  const added = [];
  for (const [key, manifestPath] of [...inventory].sort(([a], [b]) => a.localeCompare(b, "en"))) {
    const separator = key.lastIndexOf("@");
    const name = key.slice(0, separator);
    const version = key.slice(separator + 1);
    const matches = sbom.packages.filter((pkg) =>
      pkg.name === name && pkg.versionInfo === version && Array.isArray(pkg.externalRefs) &&
      pkg.externalRefs.some((reference) =>
        reference.referenceCategory === "PACKAGE-MANAGER" && reference.referenceType === "purl" &&
        reference.referenceLocator === npmPurl(name, version)));
    if (matches.length > 1) fail(`multiple SPDX components represent shipped npm package ${key}`);

    let component = matches[0];
    if (!component) {
      component = packageComponent(key, manifestPath);
      if (sbom.packages.some((pkg) => pkg.SPDXID === component.SPDXID)) {
        fail(`generated SPDX identifier collides with an existing component: ${component.SPDXID}`);
      }
      sbom.packages.push(component);
      added.push(key);
    }

    for (const rootId of describedRoots) {
      if (rootId === component.SPDXID) continue;
      const alreadyLinked = sbom.relationships.some((relationship) =>
        relationship.spdxElementId === rootId && relationship.relatedSpdxElement === component.SPDXID &&
        relationship.relationshipType === "CONTAINS");
      if (!alreadyLinked) {
        sbom.relationships.push({
          spdxElementId: rootId,
          relatedSpdxElement: component.SPDXID,
          relationshipType: "CONTAINS",
        });
      }
    }
  }

  validateSpdxDocument(sbom);
  await writeFile(absoluteSbomPath, `${JSON.stringify(sbom, null, 2)}\n`, "utf8");
  return { shippedPackages: inventory.size, addedPackages: added.length };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const [, , stagingRoot, sbomPath] = process.argv;
  if (!stagingRoot || !sbomPath) {
    process.stderr.write("Usage: node scripts/release/add-npm-packages-to-sbom.mjs <staging-root> <spdx-json>\n");
    process.exitCode = 2;
  } else {
    addNpmPackagesToSbom(stagingRoot, sbomPath).then(
      (result) => process.stdout.write(`SBOM npm inventory: ${result.addedPackages} components added; ${result.shippedPackages} shipped package versions inventoried\n`),
      (error) => {
        process.stderr.write(`SBOM npm inventory failed: ${error.message}\n`);
        process.exitCode = 1;
      },
    );
  }
}
