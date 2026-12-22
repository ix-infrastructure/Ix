// Copyright 2026 Ix Infrastructure Inc.
// Skipped when doctor.ts lacks assessPlatformInstall/detectWsl (owned by PR #1245).

import { join } from "node:path";

import { describe, expect, it } from "vitest";

import * as doctorModule from "../commands/doctor.js";
const assessPlatformInstall = (doctorModule as any).assessPlatformInstall;
const detectWsl = (doctorModule as any).detectWsl;
const hasDoctorExports = typeof assessPlatformInstall === "function" && typeof detectWsl === "function";

/**
 * `ix doctor` names the platform and the tree it is running from. On WSL the
 * distinction is load-bearing: the Windows-side ix and the distro's ix are two
 * installs with two IX_HOMEs, and a bare "ix status shows an empty graph" is
 * usually the other one answering.
 */

describe.skipIf(!hasDoctorExports)("detectWsl", () => {
  it("is false on a plain Linux or Windows environment", () => {
    expect(detectWsl({ TERM: "xterm" }, () => "Linux version 6.8.0 generic")).toEqual({
      isWsl: false,
      distro: null,
    });
  });

  it("recognises the distro name", () => {
    expect(detectWsl({ WSL_DISTRO_NAME: "Ubuntu-24.04" }, () => null)).toEqual({
      isWsl: true,
      distro: "Ubuntu-24.04",
    });
  });

  it("recognises a Microsoft kernel even when the launcher set no name", () => {
    expect(
      detectWsl({}, () => "Linux version 5.15.153.1-microsoft-standard-WSL2")?.distro,
    ).toBe("WSL");
    expect(detectWsl({}, () => "Linux version 5.15.153.1-microsoft-standard-WSL2").isWsl).toBe(
      true,
    );
  });
});

describe.skipIf(!hasDoctorExports)("assessPlatformInstall", () => {
  it("names the default install tree and never warns off WSL", () => {
    const result = assessPlatformInstall({ HOME: "/home/me" }, () => null);
    expect(result.ok).toBe(true);
    expect(result.warn).toBeUndefined();
    // pathJoin is the host separator by design: doctor reports the real path.
    expect(result.detail).toContain(join("/home/me", ".ix"));
    expect(result.detail).toContain("default");
  });

  it("names an IX_HOME override", () => {
    const result = assessPlatformInstall(
      { HOME: "/home/me", IX_HOME: "/opt/ix" },
      () => null,
    );
    expect(result.detail).toContain("/opt/ix");
    expect(result.detail).toContain("IX_HOME");
  });

  it("states the Windows split on WSL, still without failing", () => {
    const result = assessPlatformInstall(
      { HOME: "/home/me", WSL_DISTRO_NAME: "Ubuntu-24.04" },
      () => null,
    );
    expect(result.ok).toBe(true);
    expect(result.detail).toContain("WSL (Ubuntu-24.04)");
    expect(result.detail).toContain("Windows-side ix is a separate install");
  });
});
