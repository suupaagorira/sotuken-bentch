import { promises as fs, constants as fsConstants, createReadStream } from 'fs';
import { createHash } from 'crypto';
import path from 'path';
import { exec } from 'child_process';
import { promisify } from 'util';
import AdmZip from 'adm-zip';
import tar from 'tar';
import { v4 as uuidv4 } from 'uuid';
import {
  AddJdkParams,
  FileChecksum,
  InstallInfo,
  JdkInstance,
  JdkManagerOptions,
  JdkRegistry,
  Logger,
  Result,
  RuntimeLock,
  RuntimeOS,
  VerificationResult,
  VerificationStatus,
  AvailableJdk,
  ok,
  fail,
  REGISTRY_SCHEMA_VERSION,
} from './jdk-registry.types';
import {
  extractFileNameFromUrl,
  generateJdkId,
  generateStructName,
  getCurrentOS,
  nowIso,
} from './utils';

const execAsync = promisify(exec);

type ArchiveKind = 'zip' | 'tar.gz';

interface StagedArchive {
  tempDir: string;
  stagedArchivePath: string;
  extractedRoot: string;
}

interface ResolvedUpdate {
  structName: string;
  downloadUrl: string;
}

export interface UpdateInfo {
  entry: JDKEntry;
  currentStructName: string;
  availableStructName: string;
  downloadUrl: string;
  majorVersion: number;
}

class SimpleFileLogger implements Logger {
  private readonly resolvedPath: string;

  constructor(filePath: string) {
    this.resolvedPath = path.resolve(filePath);
  }

  error(message: string, ...meta: unknown[]): void {
    void this.append('ERROR', message, meta);
  }

  warn(message: string, ...meta: unknown[]): void {
    void this.append('WARN', message, meta);
  }

  info(message: string, ...meta: unknown[]): void {
    void this.append('INFO', message, meta);
  }

  debug(message: string, ...meta: unknown[]): void {
    void this.append('DEBUG', message, meta);
  }

  private async append(level: string, message: string, meta: unknown[]): Promise<void> {
    const timestamp = new Date().toISOString();
    const metaPart = meta.length > 0 ? ` ${JSON.stringify(meta)}` : '';
    const line = `[${timestamp}] [${level}] ${message}${metaPart}\n`;

    try {
      await fs.mkdir(path.dirname(this.resolvedPath), { recursive: true });
      await fs.appendFile(this.resolvedPath, line, 'utf8');
    } catch {
      // Swallow logging errors to avoid cascading failures
    }
  }
}

async function pathExists(target: string): Promise<boolean> {
  try {
    await fs.access(target, fsConstants.F_OK);
    return true;
  } catch {
    return false;
  }
}

async function computeChecksum(filePath: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const hash = createHash('sha256');
    const stream = createReadStream(filePath);

    stream.on('error', reject);
    stream.on('data', (chunk) => hash.update(chunk));
    stream.on('end', () => resolve(hash.digest('hex')));
  });
}

function detectArchiveKind(fileName: string): ArchiveKind {
  if (/\.zip$/i.test(fileName)) return 'zip';
  if (/\.(tar\.gz|tgz)$/i.test(fileName)) return 'tar.gz';
  throw new Error(`Unsupported archive type: ${fileName}`);
}

function toNativePath(...segments: string[]): string {
  return path.join(...segments);
}

export class JdkManager {
  private registry: JdkRegistry;
  private isLoaded: boolean;
  private readonly registryFilePath: string;
  private readonly entryCache = new Map<string, JDKEntry>();
  private readonly logger?: Logger;
  private installLock: boolean;
  private readonly dryRun: boolean;

  public readonly Data: DataManager;
  public readonly Entrys: EntryManager;

  constructor(private readonly baseRuntimePath: string, options?: JdkManagerOptions) {
    this.baseRuntimePath = path.resolve(baseRuntimePath);
    this.registryFilePath = path.join(this.baseRuntimePath, 'jdk-registry.json');
    this.isLoaded = false;
    this.installLock = false;
    this.dryRun = options?.dryRun ?? false;
    this.logger = options?.logger ?? (options?.logPath ? new SimpleFileLogger(options.logPath) : undefined);

    this.registry = {
      schemaVersion: REGISTRY_SCHEMA_VERSION,
      baseRuntimePath: this.baseRuntimePath,
      instances: [],
      lastUpdated: nowIso(),
    };

    this.Data = new DataManager(this);
    this.Entrys = new EntryManager(this);
  }

  get isDryRun(): boolean {
    return this.dryRun;
  }

  get basePath(): string {
    return this.baseRuntimePath;
  }

  get registryPath(): string {
    return this.registryFilePath;
  }

  get hasInstallLock(): boolean {
    return this.installLock;
  }

  setInstallLock(state: boolean): void {
    this.installLock = state;
  }

  getRegistry(): JdkRegistry {
    return this.registry;
  }

  setRegistry(registry: JdkRegistry): void {
    this.registry = registry;
  }

  setLoaded(value: boolean): void {
    this.isLoaded = value;
  }

  getLoaded(): boolean {
    return this.isLoaded;
  }

  getLogger(): Logger | undefined {
    return this.logger;
  }

  getOrCreateEntry(instance: JdkInstance): JDKEntry {
    const cached = this.entryCache.get(instance.id);
    if (cached) return cached;

    const entry = new JDKEntry(instance, this);
    this.entryCache.set(instance.id, entry);
    return entry;
  }

  purgeEntryCache(id: string): void {
    this.entryCache.delete(id);
  }

  clearEntryCache(): void {
    this.entryCache.clear();
  }

  async ensureBasePath(): Promise<void> {
    await this.ensureDir(this.baseRuntimePath);
  }

  async ensureDir(target: string): Promise<void> {
    if (await pathExists(target)) return;
    if (this.dryRun) {
      this.logInfo(`[DRY RUN] Would create directory: ${target}`);
      return;
    }
    await fs.mkdir(target, { recursive: true });
  }

  async writeFile(target: string, contents: string): Promise<void> {
    if (this.dryRun) {
      this.logInfo(`[DRY RUN] Would write file: ${target}`);
      return;
    }
    await fs.mkdir(path.dirname(target), { recursive: true });
    await fs.writeFile(target, contents, 'utf8');
  }

  async removePath(target: string): Promise<void> {
    if (!(await pathExists(target))) return;
    if (this.dryRun) {
      this.logInfo(`[DRY RUN] Would remove path: ${target}`);
      return;
    }
    await fs.rm(target, { recursive: true, force: true });
  }

  async movePath(source: string, destination: string): Promise<void> {
    if (this.dryRun) {
      this.logInfo(`[DRY RUN] Would move ${source} -> ${destination}`);
      return;
    }

    await fs.mkdir(path.dirname(destination), { recursive: true });

    try {
      await fs.rename(source, destination);
    } catch (error: unknown) {
      if (error instanceof Error && (error as { code?: string }).code === 'EXDEV') {
        await fs.copyFile(source, destination);
        await fs.rm(source, { recursive: true, force: true });
      } else {
        throw error;
      }
    }
  }

  async copyFile(source: string, destination: string): Promise<void> {
    if (this.dryRun) {
      this.logInfo(`[DRY RUN] Would copy ${source} -> ${destination}`);
      return;
    }
    await fs.mkdir(path.dirname(destination), { recursive: true });
    await fs.copyFile(source, destination);
  }

  async readJsonFile<T>(filePath: string): Promise<T> {
    const raw = await fs.readFile(filePath, 'utf8');
    return JSON.parse(raw) as T;
  }

  async javaMajorVersion(javaPath: string): Promise<number> {
    if (this.dryRun) {
      this.logInfo(`[DRY RUN] Would inspect Java version using ${javaPath}`);
      return 0;
    }

    const quoted = `"${javaPath}" -version`;
    const { stdout, stderr } = await execAsync(quoted);
    const output = `${stdout}\n${stderr}`.trim();
    const match = output.match(/version "(?<major>\d+)(?:\.(?<minor>\d+))?/);

    if (!match || !match.groups) {
      throw new Error('Failed to parse Java version');
    }

    const major = parseInt(match.groups.major, 10);
    if (major === 1) {
      const minor = match.groups.minor ? parseInt(match.groups.minor, 10) : NaN;
      if (Number.isNaN(minor)) {
        throw new Error('Failed to determine Java version minor component');
      }
      return minor;
    }
    return major;
  }

  javaExecutableName(os: RuntimeOS): string {
    return os === 'windows' ? 'java.exe' : 'java';
  }

  javawExecutableName(os: RuntimeOS): string {
    return os === 'windows' ? 'javaw.exe' : 'javaw';
  }

  javacExecutableName(os: RuntimeOS): string {
    return os === 'windows' ? 'javac.exe' : 'javac';
  }

  getInstallPath(id: string): string {
    return path.join(this.baseRuntimePath, id);
  }

  getBackupPath(id: string): string {
    return path.join(this.baseRuntimePath, 'backup', id);
  }

  getTempRoot(): string {
    return path.join(this.baseRuntimePath, 'temp');
  }

  logInfo(message: string, ...meta: unknown[]): void {
    this.logger?.info(message, ...meta);
  }

  logWarn(message: string, ...meta: unknown[]): void {
    this.logger?.warn(message, ...meta);
  }

  logError(message: string, ...meta: unknown[]): void {
    this.logger?.error(message, ...meta);
  }

  logDebug(message: string, ...meta: unknown[]): void {
    this.logger?.debug?.(message, ...meta);
  }

  async stageArchive(archivePath: string, id: string): Promise<StagedArchive> {
    const tempRoot = this.getTempRoot();
    await this.ensureDir(tempRoot);

    const tempDir = path.join(tempRoot, `${id}-${Date.now()}`);
    await this.ensureDir(tempDir);

    const stagedArchivePath = path.join(tempDir, path.basename(archivePath));

    if (await pathExists(archivePath)) {
      await this.movePath(archivePath, stagedArchivePath);
    } else if (!this.dryRun) {
      throw new Error(`Archive file not found: ${archivePath}`);
    }

    const extractionDir = path.join(tempDir, 'extracted');
    await this.ensureDir(extractionDir);

    const archiveKind = detectArchiveKind(stagedArchivePath);

    if (!this.dryRun) {
      if (archiveKind === 'zip') {
        const zip = new AdmZip(stagedArchivePath);
        zip.extractAllTo(extractionDir, true);
      } else {
        await tar.x({ file: stagedArchivePath, cwd: extractionDir });
      }
    } else {
      this.logInfo(`[DRY RUN] Would extract ${stagedArchivePath} to ${extractionDir}`);
    }

    const extractedRoot = await this.resolveExtractionRoot(extractionDir);

    return {
      tempDir,
      stagedArchivePath,
      extractedRoot,
    };
  }

  async resolveExtractionRoot(extractionDir: string): Promise<string> {
    if (this.dryRun) return extractionDir;

    const entries = await fs.readdir(extractionDir, { withFileTypes: true });
    const directories = entries.filter((entry) => entry.isDirectory());

    if (directories.length === 1) {
      return path.join(extractionDir, directories[0].name);
    }

    return extractionDir;
  }

  async disposeTemp(tempDir: string): Promise<void> {
    await this.removePath(tempDir);
  }

  async computeRequiredChecksums(basePath: string, os: RuntimeOS): Promise<FileChecksum[]> {
    if (this.dryRun) {
      this.logInfo(`[DRY RUN] Would compute checksums under ${basePath}`);
      return [];
    }

    const targets = new Set<string>();
    if (os === 'windows') {
      targets.add('bin/java.exe');
      targets.add('bin/javaw.exe');
      targets.add('bin/javac.exe');
    } else {
      targets.add('bin/java');
      targets.add('bin/javac');
    }
    targets.add('lib/modules');
    targets.add('lib/jrt-fs.jar');

    const checksums: FileChecksum[] = [];
    const now = nowIso();
    const missing: string[] = [];

    for (const relative of targets) {
      const absolute = path.join(basePath, ...relative.split('/'));
      if (!(await pathExists(absolute))) {
        missing.push(relative);
        continue;
      }

      const checksum = await computeChecksum(absolute);
      checksums.push({
        path: relative,
        checksum,
        lastVerified: now,
      });
    }

    if (missing.length > 0) {
      throw new Error(`Missing required files: ${missing.join(', ')}`);
    }

    return checksums;
  }
}

class DataManager {
  constructor(private readonly manager: JdkManager) {}

  init(): Result<void> {
    const now = nowIso();
    const registry: JdkRegistry = {
      schemaVersion: REGISTRY_SCHEMA_VERSION,
      baseRuntimePath: this.manager.basePath,
      instances: [],
      lastUpdated: now,
    };

    this.manager.setRegistry(registry);
    this.manager.clearEntryCache();
    this.manager.setLoaded(true);

    return ok(undefined);
  }

  async load(): Promise<Result<void>> {
    if (!(await pathExists(this.manager.registryPath))) {
      return fail(`Registry file does not exist: ${this.manager.registryPath}`);
    }

    try {
      const registry = await this.manager.readJsonFile<JdkRegistry>(this.manager.registryPath);
      if (registry.schemaVersion !== REGISTRY_SCHEMA_VERSION) {
        return fail(`Unsupported schema version: ${registry.schemaVersion}`);
      }

      this.manager.setRegistry(registry);
      this.manager.clearEntryCache();
      this.manager.setLoaded(true);
      this.manager.logInfo('Registry loaded', registry.instances.length);
      return ok(undefined);
    } catch (error: unknown) {
      this.manager.logError('Failed to load registry', error);
      return fail((error as Error).message);
    }
  }

  async save(): Promise<Result<void>> {
    if (!this.manager.getLoaded()) {
      return fail('Registry is not loaded');
    }

    const registry = this.manager.getRegistry();
    registry.lastUpdated = nowIso();
    const json = JSON.stringify(registry, null, 2);

    try {
      await this.manager.ensureBasePath();
      await this.manager.writeFile(this.manager.registryPath, json);
      this.manager.logInfo('Registry saved', registry.instances.length);
      return ok(undefined);
    } catch (error: unknown) {
      this.manager.logError('Failed to save registry', error);
      return fail((error as Error).message);
    }
  }
}

class EntryManager {
  constructor(private readonly manager: JdkManager) {}

  getInstallList(): InstallInfo[] {
    return this.manager.getRegistry().instances.map((instance) => ({
      id: instance.id,
      majorVersion: instance.majorVersion,
      name: instance.name,
      structName: instance.structName,
      verificationStatus: instance.verificationStatus,
    }));
  }

  getByStructName(structName: string): Result<JDKEntry> {
    const instance = this.manager.getRegistry().instances.find((candidate) => candidate.structName === structName);
    if (!instance) {
      return fail(`JDK with structName ${structName} not found`);
    }

    return ok(this.manager.getOrCreateEntry(instance));
  }

  getByVersion(majorVersion: number): Result<JDKEntry> {
    const instance = this.manager.getRegistry().instances.find((candidate) => candidate.majorVersion === majorVersion);
    if (!instance) {
      return fail(`JDK with major version ${majorVersion} not found`);
    }

    return ok(this.manager.getOrCreateEntry(instance));
  }

  async checkFileHealthAll(): Promise<Result<VerificationResult[]>> {
    const results: VerificationResult[] = [];

    for (const instance of this.manager.getRegistry().instances) {
      const entry = this.manager.getOrCreateEntry(instance);
      const checkResult = await entry.checkFileHealth();

      if (!checkResult.success) {
        return checkResult;
      }

      const report = entry.getLastVerificationReport();
      results.push(report);
    }

    const saveResult = await this.manager.Data.save();
    if (!saveResult.success) {
      return saveResult;
    }

    return ok(results);
  }

  async add(params: AddJdkParams): Promise<Result<JDKEntry>> {
    if (this.manager.hasInstallLock) {
      return fail('Installation is already in progress');
    }

    if (this.manager.isDryRun) {
      this.manager.logInfo(
        `[DRY RUN] Would install JDK ${params.majorVersion} from ${params.archivePath}`,
        params.structName,
      );
      const virtualInstance: JdkInstance = {
        id: generateJdkId(params.majorVersion, params.structName ?? path.basename(params.archivePath)),
        name: params.name ?? `Java ${params.majorVersion}`,
        structName: params.structName ?? generateStructName(params.archivePath),
        majorVersion: params.majorVersion,
        os: getCurrentOS(),
        installedAt: nowIso(),
        checksums: [],
        verificationStatus: 'unverified',
      };
      return ok(new JDKEntry(virtualInstance, this.manager));
    }

    if (!(await pathExists(params.archivePath))) {
      return fail(`Archive file not found: ${params.archivePath}`);
    }

    const existing = this.manager.getRegistry().instances.some(
      (instance) => instance.majorVersion === params.majorVersion,
    );
    if (existing) {
      return fail(`JDK with major version ${params.majorVersion} already exists`);
    }

    const structName = params.structName ?? generateStructName(params.archivePath);
    const id = generateJdkId(params.majorVersion, structName);
    const name = params.name ?? `Java ${params.majorVersion}`;
    const osType = getCurrentOS();
    const installPath = this.manager.getInstallPath(id);

    if (await pathExists(installPath)) {
      return fail(`Target install directory already exists: ${installPath}`);
    }

    this.manager.setInstallLock(true);
    const registryBackup = JSON.stringify(this.manager.getRegistry());

    let staged: StagedArchive | null = null;

    try {
      staged = await this.manager.stageArchive(params.archivePath, id);

      await this.manager.ensureBasePath();
      await this.manager.movePath(staged.extractedRoot, installPath);

      const javaPath = path.join(installPath, 'bin', this.manager.javaExecutableName(osType));
      if (!(await pathExists(javaPath))) {
        throw new Error(`java executable not found: ${javaPath}`);
      }

      const detectedMajor = await this.manager.javaMajorVersion(javaPath);
      if (detectedMajor !== 0 && detectedMajor !== params.majorVersion) {
        throw new Error(
          `Detected Java version mismatch (expected ${params.majorVersion}, got ${detectedMajor})`,
        );
      }

      const checksums = await this.manager.computeRequiredChecksums(installPath, osType);
      const instance: JdkInstance = {
        id,
        name,
        structName,
        majorVersion: params.majorVersion,
        os: osType,
        installedAt: nowIso(),
        checksums,
        verificationStatus: 'verified',
      };

      this.manager.getRegistry().instances.push(instance);
      this.manager.clearEntryCache();

      const saveResult = await this.manager.Data.save();
      if (!saveResult.success) {
        throw new Error(`Failed to persist registry: ${saveResult.error}`);
      }

      return ok(this.manager.getOrCreateEntry(instance));
    } catch (error: unknown) {
      this.manager.logError('Failed to install JDK', error);
      await this.manager.removePath(installPath);
      this.manager.setRegistry(JSON.parse(registryBackup) as JdkRegistry);
      this.manager.clearEntryCache();
      return fail((error as Error).message);
    } finally {
      if (staged) {
        await this.manager.disposeTemp(staged.tempDir);
      }
      this.manager.setInstallLock(false);
    }
  }

  async remove(id: string): Promise<Result<void>> {
    const instanceIndex = this.manager.getRegistry().instances.findIndex((item) => item.id === id);
    if (instanceIndex === -1) {
      return fail(`JDK with id ${id} not found`);
    }

    const entry = this.manager.getOrCreateEntry(this.manager.getRegistry().instances[instanceIndex]);
    if (entry.isLocked()) {
      return fail('Entry is locked and cannot be removed');
    }

    if (this.manager.isDryRun) {
      this.manager.logInfo(`[DRY RUN] Would remove JDK ${id}`);
      return ok(undefined);
    }

    const installPath = this.manager.getInstallPath(id);

    try {
      await this.manager.removePath(installPath);
    } catch (error: unknown) {
      this.manager.logError('Failed to remove JDK directory', error);
      return fail((error as Error).message);
    }

    this.manager.getRegistry().instances.splice(instanceIndex, 1);
    this.manager.purgeEntryCache(id);

    if (this.manager.getRegistry().activeJdkId === id) {
      delete this.manager.getRegistry().activeJdkId;
    }

    return this.manager.Data.save();
  }

  updateCheck(availableJdks: AvailableJdk[]): UpdateInfo[] {
    const updates: UpdateInfo[] = [];

    for (const instance of this.manager.getRegistry().instances) {
      const entry = this.manager.getOrCreateEntry(instance);
      const updateHandler = entry.getUpdate(availableJdks);
      if (!updateHandler) continue;

      updates.push({
        entry,
        currentStructName: instance.structName,
        availableStructName: updateHandler.getNewVersionInfo().structName,
        downloadUrl: updateHandler.getNewVersionInfo().downloadUrl,
        majorVersion: instance.majorVersion,
      });
    }

    return updates;
  }
}

export class JDKEntry {
  private readonly locks: RuntimeLock[] = [];
  private lastReport: VerificationResult | null = null;

  constructor(private readonly instance: JdkInstance, private readonly manager: JdkManager) {}

  useRuntime(purpose?: string): string {
    const lock: RuntimeLock = {
      lockId: uuidv4(),
      lockedAt: nowIso(),
      purpose,
    };

    this.locks.push(lock);
    this.manager.logDebug('Runtime lock acquired', this.instance.id, lock.lockId);
    return lock.lockId;
  }

  unUseRuntime(lockId: string): Result<void> {
    const index = this.locks.findIndex((lock) => lock.lockId === lockId);
    if (index === -1) {
      return fail(`Lock not found: ${lockId}`);
    }

    this.locks.splice(index, 1);
    this.manager.logDebug('Runtime lock released', this.instance.id, lockId);
    return ok(undefined);
  }

  isLocked(): boolean {
    return this.locks.length > 0;
  }

  async checkFileHealth(): Promise<Result<VerificationStatus>> {
    if (this.manager.isDryRun) {
      const report: VerificationResult = {
        id: this.instance.id,
        status: this.instance.verificationStatus,
      };
      this.lastReport = report;
      return ok(this.instance.verificationStatus);
    }

    const basePath = this.getPath();
    const missing: string[] = [];
    const corrupted: string[] = [];

    try {
      for (const checksum of this.instance.checksums) {
        const absolutePath = path.join(basePath, ...checksum.path.split('/'));
        if (!(await pathExists(absolutePath))) {
          missing.push(checksum.path);
          continue;
        }

        const current = await computeChecksum(absolutePath);
        if (current !== checksum.checksum) {
          corrupted.push(checksum.path);
        }

        checksum.lastVerified = nowIso();
      }
    } catch (error: unknown) {
      this.manager.logError('Failed to verify checksums', error);
      return fail((error as Error).message);
    }

    let status: VerificationStatus = 'verified';
    if (missing.length > 0) status = 'missing';
    else if (corrupted.length > 0) status = 'corrupted';

    this.instance.verificationStatus = status;
    this.lastReport = {
      id: this.instance.id,
      status,
      missingFiles: missing.length > 0 ? missing : undefined,
      corruptedFiles: corrupted.length > 0 ? corrupted : undefined,
    };

    return ok(status);
  }

  getLastVerificationReport(): VerificationResult {
    return this.lastReport ?? { id: this.instance.id, status: this.instance.verificationStatus };
  }

  getUpdate(availableJdks: AvailableJdk[]): UpdateHandler | null {
    const osType = getCurrentOS();
    const target = availableJdks.find((candidate) => {
      const major = parseInt(candidate.version, 10);
      return !Number.isNaN(major) && major === this.instance.majorVersion;
    });

    if (!target) return null;

    const download = target.downloads.find((item) => item.os === osType);
    if (!download) return null;

    const structName = download.structNameHint ?? generateStructName(download.downloadUrl);
    if (structName === this.instance.structName) return null;

    return new UpdateHandler(this, this.manager, {
      structName,
      downloadUrl: download.downloadUrl,
    });
  }

  getId(): string {
    return this.instance.id;
  }

  getName(): string {
    return this.instance.name;
  }

  getStructName(): string {
    return this.instance.structName;
  }

  getMajorVersion(): number {
    return this.instance.majorVersion;
  }

  getPath(): string {
    return this.manager.getInstallPath(this.instance.id);
  }

  getVerificationStatus(): VerificationStatus {
    return this.instance.verificationStatus;
  }

  updateInstance(updates: Partial<JdkInstance>): void {
    Object.assign(this.instance, updates);
  }

  replaceChecksums(checksums: FileChecksum[]): void {
    this.instance.checksums = checksums;
  }
}

class UpdateHandler {
  constructor(
    private readonly entry: JDKEntry,
    private readonly manager: JdkManager,
    private readonly resolved: ResolvedUpdate,
  ) {}

  async install(archivePath: string): Promise<Result<void>> {
    if (this.entry.isLocked()) {
      return fail('Entry is locked and cannot be updated');
    }

    if (this.manager.hasInstallLock) {
      return fail('Another installation is in progress');
    }

    if (this.manager.isDryRun) {
      this.manager.logInfo(
        `[DRY RUN] Would update ${this.entry.getId()} using ${archivePath}`,
        this.resolved.structName,
      );
      return ok(undefined);
    }

    if (!(await pathExists(archivePath))) {
      return fail(`Archive file not found: ${archivePath}`);
    }

    this.manager.setInstallLock(true);
    const registryBackup = JSON.stringify(this.manager.getRegistry());

    const instance = this.manager.getRegistry().instances.find((item) => item.id === this.entry.getId());
    if (!instance) {
      this.manager.setInstallLock(false);
      return fail(`Registry entry not found for ${this.entry.getId()}`);
    }

    const osType = instance.os;
    const installPath = this.manager.getInstallPath(instance.id);
    const backupPath = this.manager.getBackupPath(instance.id);

    let staged: StagedArchive | null = null;

    try {
      await this.manager.ensureDir(path.dirname(backupPath));
      await this.manager.removePath(backupPath);
      await this.manager.movePath(installPath, backupPath);

      staged = await this.manager.stageArchive(archivePath, instance.id);
      await this.manager.movePath(staged.extractedRoot, installPath);

      const javaPath = path.join(installPath, 'bin', this.manager.javaExecutableName(osType));
      if (!(await pathExists(javaPath))) {
        throw new Error(`java executable not found: ${javaPath}`);
      }

      const detectedMajor = await this.manager.javaMajorVersion(javaPath);
      if (detectedMajor !== 0 && detectedMajor !== instance.majorVersion) {
        throw new Error(
          `Detected Java version mismatch (expected ${instance.majorVersion}, got ${detectedMajor})`,
        );
      }

      const checksums = await this.manager.computeRequiredChecksums(installPath, osType);

      this.entry.updateInstance({
        structName: this.resolved.structName,
        installedAt: nowIso(),
        verificationStatus: 'verified',
      });
      this.entry.replaceChecksums(checksums);

      await this.manager.removePath(backupPath);

      const saveResult = await this.manager.Data.save();
      if (!saveResult.success) {
        throw new Error(`Failed to persist registry after update: ${saveResult.error}`);
      }

      return ok(undefined);
    } catch (error: unknown) {
      this.manager.logError('Failed to update JDK', error);

      await this.manager.removePath(installPath);
      if (await pathExists(backupPath)) {
        await this.manager.movePath(backupPath, installPath);
      }

      this.manager.setRegistry(JSON.parse(registryBackup) as JdkRegistry);
      this.manager.clearEntryCache();
      return fail((error as Error).message);
    } finally {
      if (staged) {
        await this.manager.disposeTemp(staged.tempDir);
      }
      this.manager.setInstallLock(false);
    }
  }

  getNewVersionInfo(): { structName: string; downloadUrl: string } {
    return {
      structName: this.resolved.structName,
      downloadUrl: this.resolved.downloadUrl,
    };
  }
}
