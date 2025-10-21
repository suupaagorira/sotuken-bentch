import path from 'path';
import { RuntimeOS } from './jdk-registry.types';

export function getCurrentOS(): RuntimeOS {
  const platform = process.platform;
  if (platform === 'win32') return 'windows';
  if (platform === 'darwin') return 'macos';
  if (platform === 'linux') return 'linux';
  return 'unknown';
}

export function toPosixRelative(basePath: string, targetPath: string): string {
  const relative = path.relative(basePath, targetPath);
  return relative.split(path.sep).join('/');
}

export function generateStructName(sourcePath: string): string {
  const normalized = extractName(sourcePath);
  return normalized.replace(/\.(zip|tar\.gz|tgz)$/i, '');
}

export function generateJdkId(majorVersion: number, structName: string): string {
  let vendor = 'openjdk';
  const lower = structName.toLowerCase();

  if (lower.includes('temurin')) vendor = 'temurin';
  else if (lower.includes('oracle')) vendor = 'oracle';
  else if (lower.includes('zulu')) vendor = 'zulu';
  else if (lower.includes('corretto')) vendor = 'corretto';

  return `jdk-${majorVersion}-${vendor}`;
}

export function extractFileNameFromUrl(downloadUrl: string): string {
  try {
    const url = new URL(downloadUrl);
    const fileName = path.basename(url.pathname);
    return fileName || downloadUrl;
  } catch {
    return path.basename(downloadUrl);
  }
}

export function nowIso(): string {
  return new Date().toISOString();
}

function extractName(source: string): string {
  // Try to parse as URL first
  try {
    const url = new URL(source);
    const base = path.basename(url.pathname);
    if (base) return base;
  } catch {
    // ignore
  }
  return path.basename(source);
}
