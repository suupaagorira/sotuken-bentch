import * as fs from 'fs';
import * as fsp from 'fs/promises';
import * as path from 'path';
import * as os from 'os';
import { exec } from 'child_process';
import { promisify } from 'util';
import { v4 as uuidv4 } from 'uuid';

import {
  AddJdkParams,
  AvailableJdk,
  FileChecksum,
  InstallInfo,
  JdkInstance,
  JdkRegistry,
  LoggerLike,
  Result,
  RuntimeLock,
  UpdateInfo,
  VerificationResult,
  VerificationStatus,
} from './jdk-registry.types';

const execAsync = promisify(exec);

function nowISO(): string {
  return new Date().toISOString();
}

function ensureDirSync(dir: string): void {
  if (!fs.existsSync(dir)) {
    fs.mkdirSync(dir, { recursive: true });
  }
}

function mapPlatform(platform: NodeJS.Platform): string {
  if (platform === 'win32') return 'windows';
  if (platform === 'darwin') return 'macos';
  if (platform === 'linux') return 'linux';
  return 'unknown';
}

async function sha256File(filePath: string): Promise<string> {
  const crypto = await import('crypto');
  const hash = crypto.createHash('sha256');
  const stream = fs.createReadStream(filePath);
  return new Promise<string>((resolve, reject) => {
    stream.on('data', (chunk) => hash.update(chunk));
    stream.on('end', () => resolve(hash.digest('hex')));
    stream.on('error', reject);
  });
}

function generateStructNameFromArchive(archivePath: string): string {
  let fileName: string;
  try {
    if (/^https?:\/\//i.test(archivePath)) {
      const u = new URL(archivePath);
      fileName = path.basename(u.pathname);
    } else {
      fileName = path.basename(archivePath);
    }
  } catch {
    fileName = path.basename(archivePath);
  }
  const without = fileName.replace(/\.(zip|tar\.gz|tgz)$/i, '');
  return without;
}

function generateId(majorVersion: number, structName: string): string {
  let vendor = 'openjdk';
  const lowerName = structName.toLowerCase();
  if (lowerName.includes('temurin') || lowerName.includes('adoptium')) vendor = 'temurin';
  else if (lowerName.includes('oracle')) vendor = 'oracle';
  else if (lowerName.includes('zulu')) vendor = 'zulu';
  else if (lowerName.includes('corretto')) vendor = 'corretto';
  return `jdk-${majorVersion}-${vendor}`;
}

async function getJavaMajorVersion(javaPath: string): Promise<number> {
  const { stdout, stderr } = await execAsync(`"${javaPath}" -version`);
  const output = stderr || stdout;
  const match = output.match(/version \"(\d+)\.?((\d+))?/);
  if (match) {
    const major = parseInt(match[1]);
    if (major === 1 && match[2]) {
      return parseInt(match[2]);
    }
    return major;
  }
  throw new Error('Failed to parse Java version');
}

async function rimraf(targetPath: string): Promise<void> {
  await fsp.rm(targetPath, { recursive: true, force: true });
}

async function movePath(src: string, dest: string): Promise<void> {
  try {
    await fsp.rename(src, dest);
  } catch (e) {
    // Cross-device move fallback: copy then remove
    await copyDir(src, dest);
    await rimraf(src);
  }
}

async function copyDir(src: string, dest: string): Promise<void> {
  await fsp.mkdir(dest, { recursive: true });
  const entries = await fsp.readdir(src, { withFileTypes: true });
  for (const entry of entries) {
    const s = path.join(src, entry.name);
    const d = path.join(dest, entry.name);
    if (entry.isDirectory()) await copyDir(s, d);
    else if (entry.isSymbolicLink()) {
      const link = await fsp.readlink(s);
      await fsp.symlink(link, d);
    } else {
      await fsp.copyFile(s, d);
    }
  }
}

async function extractArchive(archivePath: string, destPath: string, logger?: LoggerLike): Promise<void> {
  ensureDirSync(destPath);
  const lower = archivePath.toLowerCase();
  const isZip = lower.endsWith('.zip');
  const isTarGz = lower.endsWith('.tar.gz') || lower.endsWith('.tgz');
  const osName = mapPlatform(process.platform);

  if (osName === 'windows' && isZip) {
    // Use PowerShell Expand-Archive to avoid extra deps
    const cmd = `powershell -NoLogo -NoProfile -Command "Expand-Archive -LiteralPath '${archivePath.replace(/'/g, "''")}' -DestinationPath '${destPath.replace(/'/g, "''")}' -Force"`;
    logger?.info?.(`Extracting ZIP via PowerShell: ${path.basename(archivePath)}`);
    const { stderr } = await execAsync(cmd);
    if (stderr && stderr.trim()) {
      // PowerShell writes some non-error text to stderr sometimes; ignore non-fatal
    }
    return;
  }

  if (osName === 'linux' && isTarGz) {
    const cmd = `tar -xzf "${archivePath}" -C "${destPath}"`;
    logger?.info?.(`Extracting tar.gz via tar: ${path.basename(archivePath)}`);
    await execAsync(cmd);
    return;
  }

  // Fallbacks using optional deps if available
  if (isZip) {
    try {
      // eslint-disable-next-line @typescript-eslint/no-var-requires
      const AdmZip = require('adm-zip');
      const zip = new AdmZip(archivePath);
      zip.extractAllTo(destPath, true);
      return;
    } catch (e) {
      throw new Error('Failed to extract ZIP. Consider installing adm-zip or run on Windows with PowerShell available.');
    }
  }
  if (isTarGz) {
    try {
      const tar = require('tar');
      await tar.x({ file: archivePath, cwd: destPath });
      return;
    } catch (e) {
      throw new Error('Failed to extract tar.gz. Ensure tar is available or install tar package.');
    }
  }

  throw new Error(`Unsupported archive type: ${archivePath}`);
}

async function findTopLevelDir(dir: string): Promise<string | null> {
  const entries = await fsp.readdir(dir, { withFileTypes: true });
  const dirs = entries.filter((e) => e.isDirectory()).map((e) => e.name);
  if (dirs.length === 1) return path.join(dir, dirs[0]);
  // Prefer one containing bin/java
  for (const d of dirs) {
    const p = path.join(dir, d);
    if (fs.existsSync(path.join(p, 'bin', process.platform === 'win32' ? 'java.exe' : 'java'))) {
      return p;
    }
  }
  return null;
}

function expectedFileList(osName: string): string[] {
  const list: string[] = [];
  if (osName === 'windows') {
    list.push(path.join('bin', 'java.exe'));
    list.push(path.join('bin', 'javaw.exe'));
    list.push(path.join('bin', 'javac.exe'));
  } else {
    list.push(path.join('bin', 'java'));
    list.push(path.join('bin', 'javac'));
  }
  list.push(path.join('lib', 'modules'));
  list.push(path.join('lib', 'jrt-fs.jar'));
  return list;
}

export class JdkManager {
  private registry: JdkRegistry;
  private isLoaded = false;
  private baseRuntimePath: string;
  private registryFilePath: string;
  private entryCache: Map<string, JDKEntry> = new Map();
  private logger?: LoggerLike;
  public installLock = false;
  private dryRun = false;

  private dataManager: DataManager;
  private entryManager: EntryManager;

  constructor(baseRuntimePath: string, options?: { logPath?: string; dryRun?: boolean; logger?: LoggerLike }) {
    this.baseRuntimePath = path.resolve(baseRuntimePath);
    this.registryFilePath = path.join(this.baseRuntimePath, 'jdk-registry.json');
    this.logger = options?.logger ?? console;
    this.dryRun = options?.dryRun ?? false;
    ensureDirSync(this.baseRuntimePath);
    this.registry = {
      schemaVersion: '1.0.0',
      baseRuntimePath: this.baseRuntimePath,
      instances: [],
      lastUpdated: nowISO(),
    };
    this.dataManager = new DataManager(this);
    this.entryManager = new EntryManager(this);
  }

  // Expose managers per spec naming
  get Data(): DataManager {
    return this.dataManager;
  }
  get Entrys(): EntryManager {
    return this.entryManager;
  }

  // Internal accessors
  _getRegistry(): JdkRegistry {
    return this.registry;
  }
  _setRegistry(r: JdkRegistry): void {
    this.registry = r;
  }
  _setLoaded(v: boolean): void {
    this.isLoaded = v;
  }
  _isLoaded(): boolean {
    return this.isLoaded;
  }
  _getBasePath(): string {
    return this.baseRuntimePath;
  }
  _getRegistryPath(): string {
    return this.registryFilePath;
  }
  _getLogger(): LoggerLike | undefined {
    return this.logger;
  }
  _getEntryCached(id: string): JDKEntry | undefined {
    return this.entryCache.get(id);
  }
  _setEntryCached(id: string, entry: JDKEntry): void {
    this.entryCache.set(id, entry);
  }
  _deleteEntryCached(id: string): void {
    this.entryCache.delete(id);
  }
  _isDryRun(): boolean {
    return this.dryRun;
  }
}

export class DataManager {
  private manager: JdkManager;
  constructor(manager: JdkManager) {
    this.manager = manager;
  }

  init(): Result<void> {
    const reg: JdkRegistry = {
      schemaVersion: '1.0.0',
      baseRuntimePath: this.manager._getBasePath(),
      instances: [],
      lastUpdated: nowISO(),
    };
    this.manager._setRegistry(reg);
    this.manager._setLoaded(true);
    return { success: true, data: undefined };
  }

  async load(): Promise<Result<void>> {
    try {
      const file = this.manager._getRegistryPath();
      if (!fs.existsSync(file)) {
        return { success: false, error: 'Registry file not found' };
      }
      const json = await fsp.readFile(file, 'utf-8');
      const reg = JSON.parse(json) as JdkRegistry;
      // Simple schema version acceptance
      if (!reg.schemaVersion) {
        return { success: false, error: 'Invalid registry schema' };
      }
      this.manager._setRegistry(reg);
      this.manager._setLoaded(true);
      this.manager._getLogger()?.info?.('JDK registry loaded');
      return { success: true, data: undefined };
    } catch (e: any) {
      this.manager._getLogger()?.error?.('Failed to load registry:', e.message);
      return { success: false, error: `Failed to load registry: ${e.message}` };
    }
  }

  async save(): Promise<Result<void>> {
    try {
      if (this.manager._isDryRun()) {
        this.manager._getLogger()?.info?.('[DRY RUN] Skipped saving registry');
        return { success: true, data: undefined };
      }
      const reg = this.manager._getRegistry();
      reg.lastUpdated = nowISO();
      const file = this.manager._getRegistryPath();
      ensureDirSync(path.dirname(file));
      await fsp.writeFile(file, JSON.stringify(reg, null, 2), 'utf-8');
      this.manager._getLogger()?.info?.('JDK registry saved');
      return { success: true, data: undefined };
    } catch (e: any) {
      this.manager._getLogger()?.error?.('Failed to save registry:', e.message);
      return { success: false, error: `Failed to save registry: ${e.message}` };
    }
  }
}

export class EntryManager {
  private manager: JdkManager;
  constructor(manager: JdkManager) {
    this.manager = manager;
  }

  private getOrCreateEntry(instance: JdkInstance): JDKEntry {
    const cached = this.manager._getEntryCached(instance.id);
    if (cached) return cached;
    const entry = new JDKEntry(instance, this.manager);
    this.manager._setEntryCached(instance.id, entry);
    return entry;
  }

  async checkFileHealthAll(): Promise<Result<VerificationResult[]>> {
    const reg = this.manager._getRegistry();
    const results: VerificationResult[] = [];
    for (const inst of reg.instances) {
      const e = this.getOrCreateEntry(inst);
      const r = await e.checkFileHealth();
      if (r.success) {
        results.push({ id: inst.id, status: r.data });
      } else {
        results.push({ id: inst.id, status: 'unverified', corruptedFiles: [], missingFiles: [] });
      }
    }
    await this.manager.Data.save();
    return { success: true, data: results };
  }

  getByStructName(structName: string): Result<JDKEntry> {
    const reg = this.manager._getRegistry();
    const inst = reg.instances.find((i) => i.structName === structName);
    if (!inst) return { success: false, error: 'JDK not found' };
    return { success: true, data: this.getOrCreateEntry(inst) };
  }

  getByVersion(majorVersion: number): Result<JDKEntry> {
    const reg = this.manager._getRegistry();
    const inst = reg.instances.find((i) => i.majorVersion === majorVersion);
    if (!inst) return { success: false, error: 'JDK not found' };
    return { success: true, data: this.getOrCreateEntry(inst) };
  }

  async add(params: AddJdkParams): Promise<Result<JDKEntry>> {
    try {
      if (this.manager.installLock) {
        return { success: false, error: 'Installation in progress' };
      }
      const reg = this.manager._getRegistry();
      if (reg.instances.some((i) => i.majorVersion === params.majorVersion)) {
        return { success: false, error: `JDK for major ${params.majorVersion} already exists` };
      }
      if (!fs.existsSync(params.archivePath)) {
        return { success: false, error: 'Archive file not found' };
      }

      this.manager.installLock = true;
      this.manager._getLogger()?.info?.('Starting JDK install (add)');

      // temp workspace
      const tempBase = await fsp.mkdtemp(path.join(os.tmpdir(), 'jdk-add-'));
      const extractDir = path.join(tempBase, 'extract');
      await fsp.mkdir(extractDir, { recursive: true });

      if (this.manager._isDryRun()) {
        this.manager._getLogger()?.info?.(`[DRY RUN] Would extract ${params.archivePath} to ${extractDir}`);
      } else {
        await extractArchive(params.archivePath, extractDir, this.manager._getLogger());
      }

      // determine folder and structName
      const topLevel = await findTopLevelDir(extractDir);
      const structName = params.structName ?? (topLevel ? path.basename(topLevel) : generateStructNameFromArchive(params.archivePath));
      const id = generateId(params.majorVersion, structName);

      const installDir = path.join(this.manager._getBasePath(), id);
      if (fs.existsSync(installDir)) {
        await rimraf(tempBase);
        this.manager.installLock = false;
        return { success: false, error: `Install target already exists: ${installDir}` };
      }

      if (!this.manager._isDryRun()) {
        const moveFrom = topLevel ?? extractDir;
        await fsp.mkdir(path.dirname(installDir), { recursive: true });
        await movePath(moveFrom, installDir);
      }

      // Build instance
      const osName = mapPlatform(process.platform);
      const name = params.name ?? `Java ${params.majorVersion}`;
      const instance: JdkInstance = {
        id,
        name,
        structName,
        majorVersion: params.majorVersion,
        os: osName,
        installedAt: nowISO(),
        checksums: [],
        verificationStatus: 'unverified',
      };

      // Validate java -version
      const javaBin = path.join(installDir, 'bin', process.platform === 'win32' ? 'java.exe' : 'java');
      if (!this.manager._isDryRun()) {
        const major = await getJavaMajorVersion(javaBin);
        if (major !== params.majorVersion) {
          await rimraf(installDir).catch(() => void 0);
          await rimraf(tempBase).catch(() => void 0);
          this.manager.installLock = false;
          return { success: false, error: `Java version mismatch: expected ${params.majorVersion}, got ${major}` };
        }
      }

      // Compute checksums and finalize
      if (!this.manager._isDryRun()) {
        const files = expectedFileList(osName)
          .map((p) => ({ abs: path.join(installDir, p), rel: p }))
          .filter(({ abs }) => fs.existsSync(abs));
        instance.checksums = [];
        for (const f of files) {
          const sum = await sha256File(f.abs);
          instance.checksums.push({ path: f.rel, checksum: sum, lastVerified: nowISO() });
        }
        instance.verificationStatus = 'verified';
      }

      // Register
      reg.instances.push(instance);
      this.manager._setRegistry(reg);
      await this.manager.Data.save();

      // Clean temp
      if (!this.manager._isDryRun()) {
        await rimraf(tempBase).catch(() => void 0);
      }

      this.manager.installLock = false;
      const entry = this.getOrCreateEntry(instance);
      return { success: true, data: entry };
    } catch (e: any) {
      this.manager.installLock = false;
      this.manager._getLogger()?.error?.('Failed to add JDK:', e.message);
      return { success: false, error: `Failed to add JDK: ${e.message}` };
    }
  }

  async remove(id: string): Promise<Result<void>> {
    const reg = this.manager._getRegistry();
    const idx = reg.instances.findIndex((i) => i.id === id);
    if (idx === -1) return { success: false, error: 'JDK not found' };
    const entry = this.getOrCreateEntry(reg.instances[idx]);
    if (entry.isLocked()) return { success: false, error: 'JDK is locked' };

    const installDir = path.join(this.manager._getBasePath(), id);
    if (this.manager._isDryRun()) {
      this.manager._getLogger()?.info?.(`[DRY RUN] Would remove ${installDir}`);
    } else {
      await rimraf(installDir).catch(() => void 0);
    }

    reg.instances.splice(idx, 1);
    this.manager._deleteEntryCached(id);
    if (reg.activeJdkId === id) {
      delete reg.activeJdkId;
    }
    await this.manager.Data.save();
    return { success: true, data: undefined };
  }

  getInstallList(): InstallInfo[] {
    const reg = this.manager._getRegistry();
    return reg.instances.map((i) => ({
      id: i.id,
      majorVersion: i.majorVersion,
      name: i.name,
      structName: i.structName,
      verificationStatus: i.verificationStatus,
    }));
  }

  updateCheck(availableJdks: AvailableJdk[]): UpdateInfo[] {
    const reg = this.manager._getRegistry();
    const osName = mapPlatform(process.platform);
    const results: UpdateInfo[] = [];
    for (const inst of reg.instances) {
      const avail = availableJdks.find((a) => parseInt(a.version) === inst.majorVersion);
      if (!avail) continue;
      const dl = avail.downloads.find((d) => d.os.toLowerCase() === osName);
      if (!dl) continue;
      const availableStructName = generateStructNameFromArchive(dl.downloadUrl);
      if (availableStructName !== inst.structName) {
        results.push({
          entry: this.getOrCreateEntry(inst),
          currentStructName: inst.structName,
          availableStructName,
          downloadUrl: dl.downloadUrl,
          majorVersion: inst.majorVersion,
        });
      }
    }
    return results;
  }
}

export class JDKEntry {
  private instance: JdkInstance;
  private manager: JdkManager;
  private locks: RuntimeLock[] = [];

  constructor(instance: JdkInstance, manager: JdkManager) {
    this.instance = instance;
    this.manager = manager;
  }

  useRuntime(purpose?: string): string {
    const lock: RuntimeLock = { lockId: uuidv4(), lockedAt: nowISO(), purpose };
    this.locks.push(lock);
    this.manager._getLogger()?.info?.(`Runtime locked: ${this.instance.id} (${lock.lockId})`);
    return lock.lockId;
  }

  unUseRuntime(lockId: string): Result<void> {
    const idx = this.locks.findIndex((l) => l.lockId === lockId);
    if (idx === -1) return { success: false, error: 'Lock not found' };
    this.locks.splice(idx, 1);
    this.manager._getLogger()?.info?.(`Runtime unlocked: ${this.instance.id} (${lockId})`);
    return { success: true, data: undefined };
  }

  isLocked(): boolean {
    return this.locks.length > 0 || this.manager.installLock;
  }

  async checkFileHealth(): Promise<Result<VerificationStatus>> {
    try {
      const osName = mapPlatform(process.platform);
      const base = path.join(this.manager._getBasePath(), this.instance.id);
      const files = expectedFileList(osName);
      const missing: string[] = [];
      const corrupted: string[] = [];

      for (const rel of files) {
        const abs = path.join(base, rel);
        if (!fs.existsSync(abs)) {
          missing.push(rel);
          continue;
        }
        try {
          const sum = await sha256File(abs);
          const found = this.instance.checksums.find((c) => c.path === rel);
          if (found) {
            if (found.checksum !== sum) {
              corrupted.push(rel);
              found.checksum = sum; // update to current to prevent repeated false positives
            }
            found.lastVerified = nowISO();
          } else {
            this.instance.checksums.push({ path: rel, checksum: sum, lastVerified: nowISO() });
          }
        } catch {
          corrupted.push(rel);
        }
      }

      let status: VerificationStatus = 'verified';
      if (corrupted.length > 0) status = 'corrupted';
      else if (missing.length > 0) status = 'missing';

      this.instance.verificationStatus = status;
      return { success: true, data: status };
    } catch (e: any) {
      return { success: false, error: `Health check failed: ${e.message}` };
    }
  }

  getUpdate(availableJdks: AvailableJdk[]): UpdateHandler | null {
    const osName = mapPlatform(process.platform);
    const avail = availableJdks.find((a) => parseInt(a.version) === this.instance.majorVersion);
    if (!avail) return null;
    const dl = avail.downloads.find((d) => d.os.toLowerCase() === osName);
    if (!dl) return null;
    const availableStructName = generateStructNameFromArchive(dl.downloadUrl);
    if (availableStructName === this.instance.structName) return null;
    return new UpdateHandler(this, avail, this.manager, dl.downloadUrl);
  }

  getId(): string { return this.instance.id; }
  getName(): string { return this.instance.name; }
  getStructName(): string { return this.instance.structName; }
  getMajorVersion(): number { return this.instance.majorVersion; }
  getPath(): string { return path.join(this.manager._getBasePath(), this.instance.id); }
  getVerificationStatus(): VerificationStatus { return this.instance.verificationStatus; }

  // internal for UpdateHandler
  _getInstance(): JdkInstance { return this.instance; }
  _setStructName(n: string): void { this.instance.structName = n; }
  _setInstalledAt(ts: string): void { this.instance.installedAt = ts; }
  _setChecksums(list: FileChecksum[]): void { this.instance.checksums = list; }
  _setVerified(): void { this.instance.verificationStatus = 'verified'; }
}

export class UpdateHandler {
  private entry: JDKEntry;
  private newVersion: AvailableJdk;
  private manager: JdkManager;
  private downloadUrl: string;

  constructor(entry: JDKEntry, newVersion: AvailableJdk, manager: JdkManager, downloadUrl: string) {
    this.entry = entry;
    this.newVersion = newVersion;
    this.manager = manager;
    this.downloadUrl = downloadUrl;
  }

  async install(archivePath: string): Promise<Result<void>> {
    try {
      if (this.entry.isLocked()) return { success: false, error: 'JDK is locked' };
      if (this.manager.installLock) return { success: false, error: 'Installation in progress' };
      if (!fs.existsSync(archivePath)) return { success: false, error: 'Archive file not found' };

      this.manager.installLock = true;

      const base = this.entry.getPath();
      const id = this.entry.getId();
      const backupDir = path.join(this.manager._getBasePath(), 'backup', `${id}-${Date.now()}`);
      const tempBase = await fsp.mkdtemp(path.join(os.tmpdir(), 'jdk-update-'));
      const extractDir = path.join(tempBase, 'extract');
      await fsp.mkdir(extractDir, { recursive: true });

      // backup current
      if (this.manager._isDryRun()) {
        this.manager._getLogger()?.info?.(`[DRY RUN] Would backup ${base} to ${backupDir}`);
      } else {
        await fsp.mkdir(path.dirname(backupDir), { recursive: true });
        await movePath(base, backupDir);
      }

      // extract new
      if (this.manager._isDryRun()) {
        this.manager._getLogger()?.info?.(`[DRY RUN] Would extract ${archivePath} to ${extractDir}`);
      } else {
        await extractArchive(archivePath, extractDir, this.manager._getLogger());
      }

      const topLevel = await findTopLevelDir(extractDir);
      const structName = topLevel ? path.basename(topLevel) : generateStructNameFromArchive(archivePath);

      // move into place
      if (this.manager._isDryRun()) {
        this.manager._getLogger()?.info?.(`[DRY RUN] Would move ${topLevel ?? extractDir} to ${base}`);
      } else {
        await movePath(topLevel ?? extractDir, base);
      }

      // validate
      if (!this.manager._isDryRun()) {
        const javaBin = path.join(base, 'bin', process.platform === 'win32' ? 'java.exe' : 'java');
        const major = await getJavaMajorVersion(javaBin);
        const expected = this.entry.getMajorVersion();
        if (major !== expected) {
          // restore backup
          await rimraf(base).catch(() => void 0);
          await movePath(backupDir, base).catch(() => void 0);
          await rimraf(tempBase).catch(() => void 0);
          this.manager.installLock = false;
          return { success: false, error: `Java version mismatch: expected ${expected}, got ${major}` };
        }
      }

      // compute checksums
      if (!this.manager._isDryRun()) {
        const osName = mapPlatform(process.platform);
        const files = expectedFileList(osName)
          .map((p) => ({ abs: path.join(base, p), rel: p }))
          .filter(({ abs }) => fs.existsSync(abs));
        const sums: FileChecksum[] = [];
        for (const f of files) {
          const sum = await sha256File(f.abs);
          sums.push({ path: f.rel, checksum: sum, lastVerified: nowISO() });
        }
        this.entry._setChecksums(sums);
        this.entry._setStructName(structName);
        this.entry._setInstalledAt(nowISO());
        this.entry._setVerified();
      }

      // cleanup
      if (!this.manager._isDryRun()) {
        await rimraf(tempBase).catch(() => void 0);
        await rimraf(backupDir).catch(() => void 0);
      }

      await this.manager.Data.save();
      this.manager.installLock = false;
      return { success: true, data: undefined };
    } catch (e: any) {
      this.manager.installLock = false;
      this.manager._getLogger()?.error?.('Update install failed:', e.message);
      return { success: false, error: `Failed to install update: ${e.message}` };
    }
  }

  getNewVersionInfo(): { structName: string; downloadUrl: string } {
    const structName = generateStructNameFromArchive(this.downloadUrl);
    return { structName, downloadUrl: this.downloadUrl };
  }
}

export default JdkManager;
