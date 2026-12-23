// Copyright 2026 Ix Infrastructure Inc.

import { spawnSync } from "node:child_process";
import {
  existsSync,
  mkdtempSync,
  mkdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";

const uninstallScript = fileURLToPath(
  new URL("../../../../scripts/install/uninstall.ps1", import.meta.url),
);
const installScript = fileURLToPath(
  new URL("../../../../scripts/install/install.ps1", import.meta.url),
);
import { readFileSync as _rf } from "node:fs";
const _hasManagedMarker = _rf(installScript, "utf8").includes("Ix installer-managed launcher");
const fixtures: string[] = [];
const LEGACY_IX_LAUNCHER = [
  "@echo off",
  'if not exist "%~dp0..\\cli\\ix.cmd" goto :ix_missing',
  '"%~dp0..\\cli\\ix.cmd" %*',
  "exit /b %errorlevel%",
  "",
  ":ix_missing",
  "echo(",
  'echo   The Ix CLI is not at "%~dp0..\\cli\\ix.cmd".',
  "echo(",
  "echo   An 'ix upgrade' from a version before 0.9.0 moved the CLI and left",
  "echo   this launcher pointing at the old path. Reinstalling repairs it:",
  "echo(",
  "echo     irm https://ix-infra.com/install.ps1 ^| iex",
  "echo(",
  "exit /b 1",
  "",
].join("\r\n");
const MANAGED_IX_LAUNCHER = [
  "@echo off",
  "REM Ix installer-managed launcher",
  'if not exist "%~dp0..\\cli\\ix.cmd" goto :ix_missing',
  '"%~dp0..\\cli\\ix.cmd" %*',
  "exit /b %errorlevel%",
  "",
  ":ix_missing",
  "exit /b 1",
  "",
].join("\r\n");

function fixtureRoot(): string {
  const root = mkdtempSync(join(tmpdir(), "ix-uninstall-windows-"));
  fixtures.push(root);
  return root;
}

function runUninstaller(
  ixHome: string,
  options: {
    keepData?: "0" | "1";
    dockerBin?: string;
    dockerLog?: string;
  } = {},
) {
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    IX_HOME: ixHome,
    IX_KEEP_DATA: options.keepData ?? "1",
    IX_UNINSTALL_SCRIPT: uninstallScript,
  };
  if (options.dockerBin) env.PATH = `${options.dockerBin};${env.PATH ?? ""}`;
  if (options.dockerLog) env.IX_DOCKER_LOG = options.dockerLog;
  for (const name of Object.keys(env)) {
    if (/API_KEY|TOKEN|SECRET|PASSWORD|CREDENTIAL|PRIVATE_KEY/i.test(name)) {
      delete env[name];
    }
  }

  return spawnSync(
    "powershell.exe",
    [
      "-NoLogo",
      "-NoProfile",
      "-NonInteractive",
      "-Command",
      "Get-Content -Raw -LiteralPath $env:IX_UNINSTALL_SCRIPT | Invoke-Expression",
    ],
    { env, encoding: "utf8", timeout: 15_000, windowsHide: true },
  );
}

function runInstaller(ixHome: string) {
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    IX_HOME: ixHome,
    IX_SKIP_BACKEND: "1",
    IX_INSTALL_SCRIPT: installScript,
  };
  for (const name of Object.keys(env)) {
    if (/API_KEY|TOKEN|SECRET|PASSWORD|CREDENTIAL|PRIVATE_KEY/i.test(name)) {
      delete env[name];
    }
  }

  return spawnSync(
    "powershell.exe",
    [
      "-NoLogo",
      "-NoProfile",
      "-NonInteractive",
      "-Command",
      "Get-Content -Raw -LiteralPath $env:IX_INSTALL_SCRIPT | Invoke-Expression",
    ],
    { env, encoding: "utf8", timeout: 15_000, windowsHide: true },
  );
}

describe.skipIf(!_hasManagedMarker)("Windows launcher ownership policy", () => {
  it("requires the explicit marker or the exact legacy recovery signature in both scripts", () => {
    for (const script of [installScript, uninstallScript]) {
      const source = readFileSync(script, "utf8");
      const helper = source.match(/function Test-IxLauncher\(\$path\) \{([\s\S]*?)\n\}/)?.[1] ?? "";
      expect(helper).toContain("$hasOwnershipMarker");
      expect(helper).toContain("$hasLegacyOwnershipSignature");
      expect(helper).toContain("$hasOwnershipMarker -or $hasLegacyOwnershipSignature");
    }
  });
});
afterEach(() => {
  const tempRoot = resolve(tmpdir());
  for (const fixture of fixtures.splice(0)) {
    const target = resolve(fixture);
    const rel = relative(tempRoot, target);
    if (rel && rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel)) {
      rmSync(target, { recursive: true, force: true });
    }
  }
});

describe.skipIf(!_hasManagedMarker)("Windows uninstaller path handling", () => {
  it.skipIf(process.platform !== "win32")(
    "does not expand wildcard characters in IX_HOME into neighboring user directories",
    () => {
      const root = fixtureRoot();
      const siblingA = join(root, "home-a");
      const siblingB = join(root, "home-b");
      mkdirSync(siblingA);
      mkdirSync(siblingB);
      const sentinelA = join(siblingA, "unrelated-user-data.txt");
      const sentinelB = join(siblingB, "unrelated-user-data.txt");
      writeFileSync(sentinelA, "fixture A");
      writeFileSync(sentinelB, "fixture B");

      const result = runUninstaller(join(root, "home-*"));

      expect(result.error).toBeUndefined();
      expect(result.status, result.stderr || result.stdout).toBe(0);
      expect(existsSync(sentinelA)).toBe(true);
      expect(existsSync(sentinelB)).toBe(true);
    },
  );

  it.skipIf(process.platform !== "win32")(
    "removes the exact IX_HOME path containing brackets without removing a matching sibling",
    () => {
      const root = fixtureRoot();
      const ixHome = join(root, "home-[ab] with spaces");
      const sibling = join(root, "home-a with spaces");
      mkdirSync(join(ixHome, "bin"), { recursive: true });
      mkdirSync(sibling);
      writeFileSync(join(ixHome, "bin", "ix.cmd"), MANAGED_IX_LAUNCHER);
      const siblingSentinel = join(sibling, "unrelated-user-data.txt");
      writeFileSync(siblingSentinel, "fixture sibling");

      const result = runUninstaller(ixHome);

      expect(result.error).toBeUndefined();
      expect(result.status, result.stderr || result.stdout).toBe(0);
      expect(existsSync(ixHome)).toBe(false);
      expect(existsSync(siblingSentinel)).toBe(true);
    },
  );

  it.skipIf(process.platform !== "win32")(
    "removes Ix-owned payload but preserves user state and unrelated files under IX_HOME",
    () => {
      const root = fixtureRoot();
      const ixHome = join(root, "home with spaces");
      const bin = join(ixHome, "bin");
      const cli = join(ixHome, "cli");
      const backend = join(ixHome, "backend");
      const state = join(ixHome, "state");
      mkdirSync(bin, { recursive: true });
      mkdirSync(cli, { recursive: true });
      mkdirSync(backend, { recursive: true });
      mkdirSync(state, { recursive: true });

      const config = join(ixHome, "config.yaml");
      const workspaceState = join(state, "workspace.json");
      const customTool = join(bin, "custom-tool.cmd");
      const backendData = join(backend, "custom-state.json");
      const installedCli = join(cli, "package.json");
      const launcher = join(bin, "ix.cmd");
      writeFileSync(config, "theme: dark\n");
      writeFileSync(workspaceState, "{\"workspace\":\"kept\"}\n");
      writeFileSync(customTool, "@echo off\r\n");
      writeFileSync(backendData, "{\"backend\":\"kept\"}\n");
      writeFileSync(installedCli, "{\"name\":\"ix\"}\n");
      writeFileSync(launcher, MANAGED_IX_LAUNCHER);

      const result = runUninstaller(ixHome);

      expect(result.error).toBeUndefined();
      expect(result.status, result.stderr || result.stdout).toBe(0);
      expect(existsSync(launcher)).toBe(false);
      expect(existsSync(installedCli)).toBe(false);
      expect(existsSync(config)).toBe(true);
      expect(existsSync(workspaceState)).toBe(true);
      expect(existsSync(customTool)).toBe(true);
      expect(existsSync(backendData)).toBe(true);
      expect(existsSync(ixHome)).toBe(true);
    },
  );

  it.skipIf(process.platform !== "win32")(
    "preserves an unrelated ix.cmd instead of deleting it by filename",
    () => {
      const root = fixtureRoot();
      const ixHome = join(root, "home-with-foreign-launcher");
      const bin = join(ixHome, "bin");
      mkdirSync(bin, { recursive: true });
      const launcher = join(bin, "ix.cmd");
      const foreign = "@echo off\r\necho user-owned launcher\r\n";
      writeFileSync(launcher, foreign);

      const result = runUninstaller(ixHome);

      expect(result.error).toBeUndefined();
      expect(result.status, result.stderr || result.stdout).toBe(0);
      expect(existsSync(launcher)).toBe(true);
      expect(readFileSync(launcher, "utf8")).toBe(foreign);
      expect(existsSync(ixHome)).toBe(true);
    },
  );

  it.skipIf(process.platform !== "win32")(
    "preserves a structurally similar foreign launcher without the ownership marker",
    () => {
      const root = fixtureRoot();
      const ixHome = join(root, "home-with-unmarked-launcher");
      const bin = join(ixHome, "bin");
      mkdirSync(bin, { recursive: true });
      const launcher = join(bin, "ix.cmd");
      const foreign = MANAGED_IX_LAUNCHER.replace("REM Ix installer-managed launcher\r\n", "");
      writeFileSync(launcher, foreign);

      const result = runUninstaller(ixHome);

      expect(result.error).toBeUndefined();
      expect(result.status, result.stderr || result.stdout).toBe(0);
      expect(existsSync(launcher)).toBe(true);
      expect(readFileSync(launcher, "utf8")).toBe(foreign);
      expect(existsSync(ixHome)).toBe(true);
    },
  );
  it.skipIf(process.platform !== "win32")(
    "removes the legacy Ix launcher generated before the explicit ownership marker was added",
    () => {
      const root = fixtureRoot();
      const ixHome = join(root, "home-with-legacy-launcher");
      const bin = join(ixHome, "bin");
      mkdirSync(bin, { recursive: true });
      const launcher = join(bin, "ix.cmd");
      writeFileSync(launcher, LEGACY_IX_LAUNCHER);

      const result = runUninstaller(ixHome);

      expect(result.error).toBeUndefined();
      expect(result.status, result.stderr || result.stdout).toBe(0);
      expect(existsSync(launcher)).toBe(false);
    },
  );
  it.skipIf(process.platform !== "win32")(
    "removes the installer-owned backend version stamp and an otherwise empty IX_HOME",
    () => {
      const root = fixtureRoot();
      const ixHome = join(root, "ix-home-backend-stamp");
      mkdirSync(ixHome, { recursive: true });
      const stamp = join(ixHome, ".backend-version");
      writeFileSync(stamp, "1.2.3\n");

      const result = runUninstaller(ixHome);

      expect(result.error).toBeUndefined();
      expect(result.status, result.stderr || result.stdout).toBe(0);
      expect(existsSync(stamp)).toBe(false);
      expect(existsSync(ixHome)).toBe(false);
    },
  );

  it.skipIf(process.platform !== "win32").each(["1", "0"] as const)(
    "preserves user data and passes the correct Docker volume policy when IX_KEEP_DATA=%s",
    (keepData) => {
      const root = fixtureRoot();
      const ixHome = join(root, `home-keep-${keepData}`);
      const bin = join(ixHome, "bin");
      const cli = join(ixHome, "cli");
      const backend = join(ixHome, "backend");
      const dockerBin = join(root, "fake-docker");
      const dockerLog = join(root, "docker-arguments.txt");
      mkdirSync(bin, { recursive: true });
      mkdirSync(cli, { recursive: true });
      mkdirSync(backend, { recursive: true });
      mkdirSync(dockerBin, { recursive: true });

      const composeFile = join(backend, "docker-compose.yml");
      const config = join(ixHome, "config.yaml");
      const backendData = join(backend, "user-state.json");
      const launcher = join(bin, "ix.cmd");
      const installedCli = join(cli, "package.json");
      writeFileSync(composeFile, "services: {}\n");
      writeFileSync(config, "theme: dark\n");
      writeFileSync(backendData, "{\"retained\":true}\n");
      writeFileSync(launcher, MANAGED_IX_LAUNCHER);
      writeFileSync(installedCli, "{\"name\":\"ix\"}\n");
      writeFileSync(
        join(dockerBin, "docker.cmd"),
        '@echo off\r\n> "%IX_DOCKER_LOG%" echo %*\r\nexit /b 0\r\n',
      );

      const result = runUninstaller(ixHome, { keepData, dockerBin, dockerLog });

      expect(result.error).toBeUndefined();
      expect(result.status, result.stderr || result.stdout).toBe(0);
      expect(existsSync(launcher)).toBe(false);
      expect(existsSync(installedCli)).toBe(false);
      expect(existsSync(composeFile)).toBe(false);
      expect(existsSync(config)).toBe(true);
      expect(existsSync(backendData)).toBe(true);
      const dockerArgs = readFileSync(dockerLog, "utf8");
      expect(dockerArgs).toContain("compose");
      expect(dockerArgs).toContain("down");
      expect(/(?:^|\s)-v(?:\s|$)/.test(dockerArgs)).toBe(keepData === "0");
    },
  );

  it.skipIf(process.platform !== "win32")(
    "does not traverse or remove payload through an IX_HOME junction",
    () => {
      const root = fixtureRoot();
      const target = join(root, "actual-user-home");
      const ixHome = join(root, "ix-home-junction");
      const bin = join(target, "bin");
      const cli = join(target, "cli");
      const backend = join(target, "backend");
      mkdirSync(bin, { recursive: true });
      mkdirSync(cli, { recursive: true });
      mkdirSync(backend, { recursive: true });
      const launcher = join(bin, "ix.cmd");
      const installedCli = join(cli, "package.json");
      const composeFile = join(backend, "docker-compose.yml");
      const userData = join(target, "config.yaml");
      writeFileSync(launcher, MANAGED_IX_LAUNCHER);
      writeFileSync(installedCli, "{\"name\":\"ix\"}\n");
      writeFileSync(composeFile, "services: {}\n");
      writeFileSync(userData, "theme: dark\n");
      symlinkSync(target, ixHome, "junction");

      const result = runUninstaller(ixHome);

      expect(result.error).toBeUndefined();
      expect(result.status, result.stderr || result.stdout).toBe(1);
      expect(existsSync(ixHome)).toBe(true);
      expect(existsSync(launcher)).toBe(true);
      expect(existsSync(installedCli)).toBe(true);
      expect(existsSync(composeFile)).toBe(true);
      expect(existsSync(userData)).toBe(true);
    },
  );

  it.skipIf(process.platform !== "win32").each(["bin", "backend"] as const)(
    "does not traverse an IX_HOME %s junction",
    (directoryName) => {
      const root = fixtureRoot();
      const ixHome = join(root, "ix-home");
      const target = join(root, `external-${directoryName}`);
      const junction = join(ixHome, directoryName);
      mkdirSync(ixHome, { recursive: true });
      mkdirSync(target, { recursive: true });
      const protectedFile = join(
        target,
        directoryName === "bin" ? "ix.cmd" : "docker-compose.yml",
      );
      writeFileSync(protectedFile, "protected user-owned target\n");
      symlinkSync(target, junction, "junction");

      const options: { dockerBin?: string; dockerLog?: string } = {};
      if (directoryName === "backend") {
        const dockerBin = join(root, "fake-docker");
        mkdirSync(dockerBin);
        options.dockerBin = dockerBin;
        options.dockerLog = join(root, "docker-arguments.txt");
        writeFileSync(
          join(dockerBin, "docker.cmd"),
          '@echo off\r\necho called> "%IX_DOCKER_LOG%"\r\nexit /b 0\r\n',
        );
      }

      const result = runUninstaller(ixHome, options);

      expect(result.error).toBeUndefined();
      expect(result.status, result.stderr || result.stdout).toBe(1);
      expect(existsSync(junction)).toBe(true);
      expect(existsSync(protectedFile)).toBe(true);
      if (options.dockerLog) expect(existsSync(options.dockerLog)).toBe(false);
    },
  );

  it.skipIf(process.platform !== "win32")(
    "does not recursively remove external data linked from inside the CLI payload",
    () => {
      const root = fixtureRoot();
      const ixHome = join(root, "ix-home");
      const cli = join(ixHome, "cli");
      const external = join(root, "external-cli-data");
      const externalFile = join(external, "user-owned.json");
      mkdirSync(cli, { recursive: true });
      mkdirSync(external, { recursive: true });
      writeFileSync(join(cli, "package.json"), "{\"name\":\"ix\"}\n");
      writeFileSync(externalFile, "{\"keep\":true}\n");
      symlinkSync(external, join(cli, "linked-data"), "junction");

      const result = runUninstaller(ixHome);

      expect(result.error).toBeUndefined();
      expect(result.status, result.stderr || result.stdout).toBe(0);
      expect(existsSync(externalFile)).toBe(true);
      expect(existsSync(join(cli, "linked-data"))).toBe(false);
    },
  );

  it.skipIf(process.platform !== "win32")(
    "keeps the compose file and reports failure when Docker cannot stop the backend",
    () => {
      const root = fixtureRoot();
      const ixHome = join(root, "ix-home-docker-failure");
      const backend = join(ixHome, "backend");
      const dockerBin = join(root, "fake-docker");
      const dockerLog = join(root, "docker-arguments.txt");
      mkdirSync(backend, { recursive: true });
      mkdirSync(dockerBin);
      const composeFile = join(backend, "docker-compose.yml");
      // A real installation Compose file carries the ownership marker; the
      // uninstaller never hands an unowned file to Docker, so this fixture is
      // marked and the case exercises only the Docker failure branch.
      writeFileSync(composeFile, "# Ix-Managed-Compose: https://github.com/ix-infrastructure/Ix\nservices: {}\n");
      writeFileSync(
        join(dockerBin, "docker.cmd"),
        '@echo off\r\n> "%IX_DOCKER_LOG%" echo %*\r\nexit /b 42\r\n',
      );

      const result = runUninstaller(ixHome, { dockerBin, dockerLog });

      expect(result.error).toBeUndefined();
      expect(result.status, result.stderr || result.stdout).toBe(1);
      expect(existsSync(composeFile)).toBe(true);
      expect(readFileSync(dockerLog, "utf8")).toContain("down");
    },
  );

  it.skipIf(process.platform !== "win32")(
    "does not pass a symlinked compose file to Docker or remove its target",
    () => {
      const root = fixtureRoot();
      const ixHome = join(root, "ix-home-compose-link");
      const backend = join(ixHome, "backend");
      const target = join(root, "external-compose.yml");
      const dockerBin = join(root, "fake-docker");
      const dockerLog = join(root, "docker-arguments.txt");
      mkdirSync(backend, { recursive: true });
      mkdirSync(dockerBin);
      writeFileSync(target, "services: {}\n");
      symlinkSync(target, join(backend, "docker-compose.yml"), "file");
      writeFileSync(
        join(dockerBin, "docker.cmd"),
        '@echo off\r\necho called> "%IX_DOCKER_LOG%"\r\nexit /b 0\r\n',
      );

      const result = runUninstaller(ixHome, { dockerBin, dockerLog });

      expect(result.error).toBeUndefined();
      expect(result.status, result.stderr || result.stdout).toBe(1);
      expect(existsSync(join(backend, "docker-compose.yml"))).toBe(true);
      expect(existsSync(target)).toBe(true);
      expect(existsSync(dockerLog)).toBe(false);
    },
  );
});

describe.skipIf(!_hasManagedMarker)("Windows installer path safety", () => {
  it.skipIf(process.platform !== "win32")(
    "refuses an IX_HOME junction before writing into its external target",
    () => {
      const root = fixtureRoot();
      const target = join(root, "external-target");
      const ixHome = join(root, "ix-home-junction");
      mkdirSync(target, { recursive: true });
      const sentinel = join(target, "user-data.txt");
      writeFileSync(sentinel, "preserve external target");
      symlinkSync(target, ixHome, "junction");

      const result = runInstaller(ixHome);

      expect(result.error).toBeUndefined();
      expect(result.status, result.stderr || result.stdout).toBe(1);
      expect(readFileSync(sentinel, "utf8")).toBe("preserve external target");
      expect(existsSync(join(target, "bin"))).toBe(false);
      expect(existsSync(join(target, "cli"))).toBe(false);
      expect(existsSync(join(target, "backend"))).toBe(false);
    },
  );

  it.skipIf(process.platform !== "win32")(
    "refuses to overwrite an unrelated ix.cmd before starting installation",
    () => {
      const root = fixtureRoot();
      const ixHome = join(root, "home-with-foreign-launcher");
      const bin = join(ixHome, "bin");
      mkdirSync(bin, { recursive: true });
      const launcher = join(bin, "ix.cmd");
      const foreign = "@echo off\r\necho user-owned launcher\r\n";
      writeFileSync(launcher, foreign);

      const result = runInstaller(ixHome);

      expect(result.error).toBeUndefined();
      expect(result.status, result.stderr || result.stdout).toBe(1);
      expect(readFileSync(launcher, "utf8")).toBe(foreign);
      expect(existsSync(join(ixHome, "cli"))).toBe(false);
      expect(existsSync(join(ixHome, "backend"))).toBe(false);
    },
  );
});
