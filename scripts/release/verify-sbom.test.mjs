// Copyright 2026 Ix Infrastructure Inc.

import assert from "node:assert/strict";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";

import { addNpmPackagesToSbom } from "./add-npm-packages-to-sbom.mjs";
import { npmPurl, verifySbom } from "./verify-sbom.mjs";

const roots = [];

async function fixture() {
  const root = await mkdtemp(join(tmpdir(), "ix-sbom-verify-"));
  roots.push(root);
  const staging = join(root, "release");
  const sbom = join(root, "release.spdx.json");
  for (const [area, name, version] of [
    ["cli", "commander", "15.1.0"],
    ["core-ingestion", "tree-sitter", "0.25.1"],
  ]) {
    const directory = join(staging, area, "node_modules", name);
    await mkdir(directory, { recursive: true });
    await writeFile(join(directory, "package.json"), JSON.stringify({ name, version }));
  }
  await writeFile(join(staging, "cli", "package.json"), JSON.stringify({
    name: "@ix/cli",
    version: "1.0.0",
    dependencies: { commander: "^15.1.0" },
  }));
  await writeFile(join(staging, "core-ingestion", "package.json"), JSON.stringify({
    name: "@ix/core-ingestion",
    version: "1.0.0",
    dependencies: { "tree-sitter": "0.25.1" },
  }));
  const document = {
    spdxVersion: "SPDX-2.3",
    dataLicense: "CC0-1.0",
    SPDXID: "SPDXRef-DOCUMENT",
    name: "ix-release",
    documentNamespace: "https://spdx.org/spdxdocs/ix-release-20261130",
    creationInfo: { creators: ["Tool: ix-sbom-test"], created: "2026-11-30T00:00:00Z" },
    packages: [
      { name: "ix-release", versionInfo: "1.0.0", downloadLocation: "NOASSERTION", SPDXID: "SPDXRef-Package-root" },
      { name: "commander", versionInfo: "15.1.0", downloadLocation: "NOASSERTION", externalRefs: [{ referenceCategory: "PACKAGE-MANAGER", referenceType: "purl", referenceLocator: npmPurl("commander", "15.1.0") }] },
      { name: "tree-sitter", versionInfo: "0.25.1", downloadLocation: "NOASSERTION", externalRefs: [{ referenceCategory: "PACKAGE-MANAGER", referenceType: "purl", referenceLocator: npmPurl("tree-sitter", "0.25.1") }] },
    ],
    relationships: [
      { spdxElementId: "SPDXRef-DOCUMENT", relatedSpdxElement: "SPDXRef-Package-root", relationshipType: "DESCRIBES" },
      { spdxElementId: "SPDXRef-Package-root", relatedSpdxElement: "SPDXRef-Package-commander", relationshipType: "CONTAINS" },
      { spdxElementId: "SPDXRef-Package-root", relatedSpdxElement: "SPDXRef-Package-tree-sitter", relationshipType: "CONTAINS" },
    ],
  };
  document.packages[1].SPDXID = "SPDXRef-Package-commander";
  document.packages[2].SPDXID = "SPDXRef-Package-tree-sitter";
  await writeFile(sbom, JSON.stringify(document));
  return { staging, sbom };
}

after(async () => {
  await Promise.all(roots.map((root) => rm(root, { recursive: true, force: true })));
});

test("accepts an SPDX inventory that covers both shipped runtime dependency trees", async () => {
  const { staging, sbom } = await fixture();
  assert.deepEqual(await verifySbom(staging, sbom), { shippedPackages: 2, sbomPackages: 2 });
});

test("fails closed when any shipped npm package is absent from SPDX", async () => {
  const { staging, sbom } = await fixture();
  const document = JSON.parse(await readFile(sbom, "utf8"));
  document.packages = document.packages.filter((pkg) => pkg.name !== "tree-sitter");
  document.relationships = document.relationships.filter((relationship) => relationship.relatedSpdxElement !== "SPDXRef-Package-tree-sitter");
  await writeFile(sbom, JSON.stringify(document));
  await assert.rejects(verifySbom(staging, sbom), /1\/2 shipped npm packages are missing/);
});

test("does not mistake a same-name package from another ecosystem for an npm component", async () => {
  const { staging, sbom } = await fixture();
  const document = JSON.parse(await readFile(sbom, "utf8"));
  document.packages.find((pkg) => pkg.name === "commander").externalRefs[0].referenceLocator = "pkg:github/commander@15.1.0";
  await writeFile(sbom, JSON.stringify(document));
  await assert.rejects(verifySbom(staging, sbom), /1\/2 shipped npm packages are missing/);
});

test("fails closed for malformed or empty SPDX package inventories", async () => {
  const { staging, sbom } = await fixture();
  const empty = JSON.parse(await readFile(sbom, "utf8"));
  empty.packages = empty.packages.slice(0, 1);
  empty.relationships = empty.relationships.slice(0, 1);
  await writeFile(sbom, JSON.stringify(empty));
  await assert.rejects(verifySbom(staging, sbom), /2\/2 shipped npm packages are missing/);
  await writeFile(sbom, "not-json");
  await assert.rejects(verifySbom(staging, sbom), SyntaxError);
});

test("fails closed when a shipped package directory has no package manifest", async () => {
  const { staging, sbom } = await fixture();
  await mkdir(join(staging, "cli", "node_modules", "broken-package"), { recursive: true });
  await assert.rejects(verifySbom(staging, sbom), /package manifest is missing/);
});

test("fails closed when a shipped package manifest has no valid name and version", async () => {
  const { staging, sbom } = await fixture();
  const manifest = join(staging, "cli", "node_modules", "commander", "package.json");
  await writeFile(manifest, JSON.stringify({ name: "commander" }));
  await assert.rejects(verifySbom(staging, sbom), /invalid package name or version/);
});

test("fails closed when a declared production dependency is missing after prune", async () => {
  const { staging, sbom } = await fixture();
  await rm(join(staging, "cli", "node_modules", "commander"), { recursive: true, force: true });
  await assert.rejects(verifySbom(staging, sbom), /declared production dependency commander is missing/);
});

test("fails closed when npm silently omits a declared optional grammar dependency", async () => {
  const { staging, sbom } = await fixture();
  const manifestPath = join(staging, "core-ingestion", "package.json");
  const manifest = JSON.parse(await readFile(manifestPath, "utf8"));
  manifest.optionalDependencies = { "tree-sitter-sas": "^0.4.2" };
  await writeFile(manifestPath, JSON.stringify(manifest));
  await assert.rejects(verifySbom(staging, sbom), /declared optional dependency tree-sitter-sas is missing/);
});

test("rejects malformed SPDX document metadata, duplicate IDs and dangling relationships", async () => {
  const { staging, sbom } = await fixture();
  const document = JSON.parse(await readFile(sbom, "utf8"));
  delete document.documentNamespace;
  await writeFile(sbom, JSON.stringify(document));
  await assert.rejects(verifySbom(staging, sbom), /documentNamespace/);

  document.documentNamespace = "https://spdx.org/spdxdocs/ix-release-20261130";
  document.packages[2].SPDXID = document.packages[1].SPDXID;
  await writeFile(sbom, JSON.stringify(document));
  await assert.rejects(verifySbom(staging, sbom), /duplicate SPDX identifier/);

  document.packages[2].SPDXID = "SPDXRef-Package-tree-sitter";
  document.relationships[1].relatedSpdxElement = "SPDXRef-Package-missing";
  await writeFile(sbom, JSON.stringify(document));
  await assert.rejects(verifySbom(staging, sbom), /dangling SPDX relationship/);
});

test("enforces the complete official SPDX 2.3 JSON schema", async () => {
  const { staging, sbom } = await fixture();
  const document = JSON.parse(await readFile(sbom, "utf8"));
  delete document.packages[1].downloadLocation;
  await writeFile(sbom, JSON.stringify(document));
  await assert.rejects(verifySbom(staging, sbom), /SPDX 2.3 JSON Schema validation failed/);

  document.packages[1].downloadLocation = "NOASSERTION";
  document.packages[1].unexpectedField = "not allowed by SPDX 2.3";
  await writeFile(sbom, JSON.stringify(document));
  await assert.rejects(verifySbom(staging, sbom), /SPDX 2.3 JSON Schema validation failed/);
});

test("adds the actual shipped npm inventory to SPDX with purls and root relationships", async () => {
  const { staging, sbom } = await fixture();
  const document = {
    spdxVersion: "SPDX-2.3",
    dataLicense: "CC0-1.0",
    SPDXID: "SPDXRef-DOCUMENT",
    name: "ix-release",
    documentNamespace: "https://spdx.org/spdxdocs/ix-release-merge",
    creationInfo: { creators: ["Tool: ix-sbom-test"], created: "2026-11-30T00:00:00Z" },
    packages: [{ name: "ix-release", versionInfo: "1.0.0", downloadLocation: "NOASSERTION", SPDXID: "SPDXRef-Root" }, { name: "existing-tool", versionInfo: "1.0.0", downloadLocation: "NOASSERTION", SPDXID: "SPDXRef-Package-existing" }],
    relationships: [
      { spdxElementId: "SPDXRef-DOCUMENT", relatedSpdxElement: "SPDXRef-Root", relationshipType: "DESCRIBES" },
    ],
  };
  await writeFile(sbom, JSON.stringify(document));

  assert.deepEqual(await addNpmPackagesToSbom(staging, sbom), { shippedPackages: 2, addedPackages: 2 });
  const result = JSON.parse(await readFile(sbom, "utf8"));
  const commander = result.packages.find((pkg) => pkg.name === "commander");
  assert.equal(commander.versionInfo, "15.1.0");
  assert.equal(commander.externalRefs[0].referenceLocator, "pkg:npm/commander@15.1.0");
  assert.ok(result.relationships.some((relationship) =>
    relationship.spdxElementId === "SPDXRef-Root" && relationship.relatedSpdxElement === commander.SPDXID && relationship.relationshipType === "CONTAINS"));
  assert.deepEqual(await verifySbom(staging, sbom), { shippedPackages: 2, sbomPackages: 2 });
});

test("repairs a pre-existing npm component that has no root relationship", async () => {
  const { staging, sbom } = await fixture();
  const document = {
    spdxVersion: "SPDX-2.3",
    dataLicense: "CC0-1.0",
    SPDXID: "SPDXRef-DOCUMENT",
    name: "ix-release",
    documentNamespace: "https://spdx.org/spdxdocs/ix-release-unlinked",
    creationInfo: { creators: ["Tool: ix-sbom-test"], created: "2026-11-30T00:00:00Z" },
    packages: [
      { name: "ix-release", versionInfo: "1.0.0", downloadLocation: "NOASSERTION", SPDXID: "SPDXRef-Root" },
      {
        name: "commander",
        versionInfo: "15.1.0",
        downloadLocation: "NOASSERTION",
        SPDXID: "SPDXRef-Package-commander",
        externalRefs: [{ referenceCategory: "PACKAGE-MANAGER", referenceType: "purl", referenceLocator: npmPurl("commander", "15.1.0") }],
      },
    ],
    relationships: [{ spdxElementId: "SPDXRef-DOCUMENT", relatedSpdxElement: "SPDXRef-Root", relationshipType: "DESCRIBES" }],
  };
  await writeFile(sbom, JSON.stringify(document));

  await addNpmPackagesToSbom(staging, sbom);
  const merged = JSON.parse(await readFile(sbom, "utf8"));
  assert.ok(merged.relationships.some((relationship) =>
    relationship.spdxElementId === "SPDXRef-Root" &&
    relationship.relatedSpdxElement === "SPDXRef-Package-commander" &&
    relationship.relationshipType === "CONTAINS"));
  assert.deepEqual(await verifySbom(staging, sbom), { shippedPackages: 2, sbomPackages: 2 });
});

test("npm inventory merge is idempotent", async () => {
  const { staging, sbom } = await fixture();
  await writeFile(sbom, JSON.stringify({
    spdxVersion: "SPDX-2.3",
    dataLicense: "CC0-1.0",
    SPDXID: "SPDXRef-DOCUMENT",
    name: "ix-release",
    documentNamespace: "https://spdx.org/spdxdocs/ix-release-idempotent",
    creationInfo: { creators: ["Tool: ix-sbom-test"], created: "2026-11-30T00:00:00Z" },
    packages: [{ name: "ix-release", versionInfo: "1.0.0", downloadLocation: "NOASSERTION", SPDXID: "SPDXRef-Root" }],
    relationships: [{ spdxElementId: "SPDXRef-DOCUMENT", relatedSpdxElement: "SPDXRef-Root", relationshipType: "DESCRIBES" }],
  }));
  assert.deepEqual(await addNpmPackagesToSbom(staging, sbom), { shippedPackages: 2, addedPackages: 2 });
  assert.deepEqual(await addNpmPackagesToSbom(staging, sbom), { shippedPackages: 2, addedPackages: 0 });
  assert.deepEqual(await verifySbom(staging, sbom), { shippedPackages: 2, sbomPackages: 2 });
  const once = await readFile(sbom, "utf8");
  await addNpmPackagesToSbom(staging, sbom);
  assert.equal(await readFile(sbom, "utf8"), once);
});

test("fails closed when SPDX contains npm packages that are not shipped", async () => {
  const { staging, sbom } = await fixture();
  const document = JSON.parse(await readFile(sbom, "utf8"));
  document.packages.push({
    name: "not-shipped",
    versionInfo: "9.9.9",
    downloadLocation: "NOASSERTION",
    SPDXID: "SPDXRef-Package-not-shipped",
    externalRefs: [{
      referenceCategory: "PACKAGE-MANAGER",
      referenceType: "purl",
      referenceLocator: npmPurl("not-shipped", "9.9.9"),
    }],
  });
  await writeFile(sbom, JSON.stringify(document));
  await assert.rejects(verifySbom(staging, sbom), /inventory contains 1 npm SPDX components that are not present/);
});

test("fails closed when multiple SPDX components claim the same shipped npm identity", async () => {
  const { staging, sbom } = await fixture();
  const document = JSON.parse(await readFile(sbom, "utf8"));
  const duplicate = {
    ...document.packages.find((pkg) => pkg.name === "commander"),
    SPDXID: "SPDXRef-Package-commander-duplicate",
  };
  document.packages.push(duplicate);
  document.relationships.push({
    spdxElementId: "SPDXRef-Package-root",
    relatedSpdxElement: duplicate.SPDXID,
    relationshipType: "CONTAINS",
  });
  await writeFile(sbom, JSON.stringify(document));
  await assert.rejects(verifySbom(staging, sbom), /multiple SPDX components represent shipped npm package commander@15.1.0/);
});
