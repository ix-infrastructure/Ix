// Copyright 2026 Ix Infrastructure Inc.

export interface ArchivePreflightResult {
  root: string;
  entries: number;
  files: number;
}

export function verifyZipArchive(zipPathOrBytes: string | Buffer, expectedRoot?: string): ArchivePreflightResult;
export function extractZipArchive(zipPathOrBytes: string | Buffer, destination: string, expectedRoot: string | undefined, expectedSha256: string, boundary?: string): ArchivePreflightResult;
export function verifyPinnedArchiveSha256(archiveBytes: Buffer, expectedSha256: string): void;
export function verifyTarArchive(tarPath: string | Buffer, expectedRoot?: string): Promise<ArchivePreflightResult>;
export function extractTarArchive(archivePathOrBytes: string | Buffer, destination: string, expectedRoot: string | undefined, expectedSha256: string, boundary?: string): Promise<ArchivePreflightResult>;
