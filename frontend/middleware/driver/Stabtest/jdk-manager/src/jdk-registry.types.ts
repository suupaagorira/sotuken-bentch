export type VerificationStatus =
  | 'verified'
  | 'unverified'
  | 'corrupted'
  | 'missing';

export interface FileChecksum {
  path: string;
  checksum: string;
  lastVerified: string;
}

export type RuntimeOS = 'windows' | 'linux' | 'macos' | 'unknown';

export interface JdkInstance {
  id: string;
  name: string;
  structName: string;
  majorVersion: number;
  os: RuntimeOS;
  installedAt: string;
  checksums: FileChecksum[];
  verificationStatus: VerificationStatus;
}

export interface JdkRegistry {
  schemaVersion: string;
  baseRuntimePath: string;
  activeJdkId?: string;
  instances: JdkInstance[];
  lastUpdated: string;
}

export interface RuntimeLock {
  lockId: string;
  lockedAt: string;
  purpose?: string;
}

export type Result<T> =
  | { success: true; data: T }
  | { success: false; error: string };

export interface AddJdkParams {
  archivePath: string;
  majorVersion: number;
  structName?: string;
  name?: string;
}

export interface InstallInfo {
  id: string;
  majorVersion: number;
  name: string;
  structName: string;
  verificationStatus: VerificationStatus;
}

export interface AvailableDownload {
  os: RuntimeOS;
  downloadUrl: string;
  checksum?: string;
  structNameHint?: string;
}

export interface AvailableJdk {
  version: string;
  downloads: AvailableDownload[];
  vendor?: string;
  isLTS?: boolean;
}

export interface VerificationResult {
  id: string;
  status: VerificationStatus;
  missingFiles?: string[];
  corruptedFiles?: string[];
}

export interface Logger {
  error(message: string, ...meta: unknown[]): void;
  warn(message: string, ...meta: unknown[]): void;
  info(message: string, ...meta: unknown[]): void;
  debug?(message: string, ...meta: unknown[]): void;
}

export interface JdkManagerOptions {
  logPath?: string;
  dryRun?: boolean;
  logger?: Logger;
}

export const REGISTRY_SCHEMA_VERSION = '1.0.0';

export function ok<T>(data: T): Result<T> {
  return { success: true, data };
}

export function fail<T = never>(error: string): Result<T> {
  return { success: false, error };
}
