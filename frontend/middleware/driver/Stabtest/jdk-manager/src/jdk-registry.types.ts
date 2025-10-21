// Types and interfaces for the JDK Manager as defined in the spec

export interface FileChecksum {
  path: string; // relative path within JDK dir
  checksum: string; // SHA-256 hex
  lastVerified: string; // ISO 8601
}

export type VerificationStatus =
  | 'verified'
  | 'unverified'
  | 'corrupted'
  | 'missing';

export interface JdkInstance {
  id: string;
  name: string;
  structName: string;
  majorVersion: number;
  os: string; // 'windows' | 'linux' | 'macos' | 'unknown'
  installedAt: string; // ISO 8601
  checksums: FileChecksum[];
  verificationStatus: VerificationStatus;
}

export interface JdkRegistry {
  schemaVersion: string;
  baseRuntimePath: string;
  activeJdkId?: string;
  instances: JdkInstance[];
  lastUpdated: string; // ISO 8601
}

export interface RuntimeLock {
  lockId: string; // UUID-like
  lockedAt: string; // ISO 8601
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

export interface AvailableJdk {
  version: string; // e.g. '8', '17', '21'
  downloads: {
    os: string; // 'windows' | 'linux' | 'macos'
    downloadUrl: string;
  }[];
  vendor?: string;
  isLTS?: boolean;
}

export interface UpdateInfo {
  entry: import('./JdkManager').JDKEntry; // circular type via runtime import
  currentStructName: string;
  availableStructName: string;
  downloadUrl: string;
  majorVersion: number;
}

export interface VerificationResult {
  id: string;
  status: VerificationStatus;
  missingFiles?: string[];
  corruptedFiles?: string[];
}

export interface LoggerLike {
  info: (...args: any[]) => void;
  warn: (...args: any[]) => void;
  error: (...args: any[]) => void;
  debug?: (...args: any[]) => void;
}

