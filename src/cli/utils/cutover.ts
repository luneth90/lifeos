import { createHash, randomUUID } from 'node:crypto';
import {
	closeSync,
	cpSync,
	existsSync,
	fsyncSync,
	lstatSync,
	mkdirSync,
	openSync,
	readFileSync,
	readdirSync,
	readlinkSync,
	realpathSync,
	renameSync,
	rmSync,
	writeFileSync,
} from 'node:fs';
import { basename, dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { cutoverRoot, isValidCutoverId } from '../../cutover-lock.js';
import { canonicalVaultLocation, canonicalVaultRoot } from '../../utils/safe-path.js';
import {
	WRITE_SET_BACKUP_FORMAT,
	type WriteSetBackupHooks,
	type WriteSetTarget,
	assertWriteSetBackupIntegrity,
	assertWriteSetRestored,
	assertWriteSetSourceUnchanged,
	backupWriteSet,
	restoreWriteSet,
} from './write-set-backup.js';

export type CutoverState =
	| 'preparing'
	| 'prepared'
	| 'files_installed'
	| 'db_committed'
	| 'verified'
	| 'opened'
	| 'restored';

export interface CutoverJournal {
	cutover_id: string;
	vault_root: string;
	contract_version: 2;
	schema_version: 5;
	from_version: string;
	to_version: string;
	prepared_at: string;
	package_sha256: string;
	state: CutoverState;
	backup_path: string;
	backup_sha256?: string;
	backup_format?: typeof WRITE_SET_BACKUP_FORMAT;
	error?: string;
	backup_receipt_detached?: boolean;
}

export interface BackupVaultOptions {
	runtimeReceiptPath?: string;
	targets?: readonly WriteSetTarget[];
	retryDelaysMs?: readonly number[];
	hooks?: WriteSetBackupHooks;
	onSqliteRetry?: (attempt: number, error: unknown) => void;
}

interface RuntimeReceiptOverride {
	relativePath: string;
	value: Record<string, unknown>;
	content: Buffer;
}

function assertKnownBackupFormat(journal: CutoverJournal): void {
	if (journal.backup_format !== undefined && journal.backup_format !== WRITE_SET_BACKUP_FORMAT) {
		throw new Error(`Unsupported cutover backup_format: ${String(journal.backup_format)}`);
	}
}

function fsyncDirectory(path: string): void {
	if (process.platform === 'win32') return;
	const directoryDescriptor = openSync(path, 'r');
	try {
		fsyncSync(directoryDescriptor);
	} finally {
		closeSync(directoryDescriptor);
	}
}

function fsyncTree(path: string): void {
	const stat = lstatSync(path);
	if (stat.isSymbolicLink()) return;
	if (stat.isFile()) {
		const descriptor = openSync(path, 'r');
		try {
			fsyncSync(descriptor);
		} finally {
			closeSync(descriptor);
		}
		return;
	}
	if (!stat.isDirectory()) throw new Error(`Cutover contains an unsupported file type: ${path}`);
	for (const entry of readdirSorted(path)) fsyncTree(join(path, entry));
	fsyncDirectory(path);
}

function atomicJson(path: string, value: unknown): void {
	const temporary = `${path}.tmp-${process.pid}-${randomUUID()}`;
	const descriptor = openSync(temporary, 'wx', 0o600);
	try {
		writeFileSync(descriptor, `${JSON.stringify(value, null, 2)}\n`);
		fsyncSync(descriptor);
	} finally {
		closeSync(descriptor);
	}
	renameSync(temporary, path);
	fsyncDirectory(dirname(path));
}

const CUTOVER_TRANSITIONS: Record<CutoverState, ReadonlySet<CutoverState>> = {
	preparing: new Set(['prepared', 'restored']),
	prepared: new Set(['files_installed', 'restored']),
	files_installed: new Set(['db_committed', 'restored']),
	db_committed: new Set(['verified', 'restored']),
	verified: new Set(['opened', 'restored']),
	opened: new Set(['restored']),
	restored: new Set(),
};

export function createCutover(
	vaultRoot: string,
	fromVersion: string,
	toVersion: string,
	packageSha256: string,
): { dir: string; journalPath: string; journal: CutoverJournal } {
	const root = canonicalVaultRoot(vaultRoot);
	const id = `${new Date().toISOString().replace(/[:.]/g, '-')}-${randomUUID().slice(0, 8)}`;
	const cutovers = cutoverRoot(root);
	mkdirSync(cutovers, { recursive: true, mode: 0o700 });
	fsyncDirectory(cutovers);
	fsyncDirectory(dirname(cutovers));
	fsyncDirectory(dirname(dirname(cutovers)));
	const dir = join(cutovers, id);
	const backup = join(dir, 'vault');
	mkdirSync(dir, { recursive: false, mode: 0o700 });
	fsyncDirectory(dir);
	fsyncDirectory(cutovers);
	const journal: CutoverJournal = {
		cutover_id: id,
		vault_root: root,
		contract_version: 2,
		schema_version: 5,
		from_version: fromVersion,
		to_version: toVersion,
		prepared_at: new Date().toISOString(),
		package_sha256: packageSha256,
		state: 'preparing',
		backup_path: backup,
	};
	const journalPath = join(dir, 'journal.json');
	atomicJson(journalPath, journal);
	return { dir, journalPath, journal };
}

export function advanceCutover(
	path: string,
	journal: CutoverJournal,
	state: CutoverState,
	error?: string,
): void {
	if (!CUTOVER_TRANSITIONS[journal.state].has(state)) {
		throw new Error(`Invalid cutover state transition: ${journal.state} → ${state}`);
	}
	journal.state = state;
	if (error) journal.error = error;
	atomicJson(path, journal);
}

function standaloneRuntimeReceiptOverride(
	journal: CutoverJournal,
	path: string | undefined,
): RuntimeReceiptOverride | null {
	if (!path || !existsSync(path)) return null;
	const root = resolve(journal.vault_root);
	const requested = resolve(path);
	const relativePath = relative(root, requested).replace(/\\/g, '/');
	if (!relativePath || relativePath.startsWith('..') || isAbsolute(relativePath)) {
		throw new Error('Runtime receipt must be inside the Vault being backed up');
	}
	const stat = lstatSync(requested);
	if (stat.isSymbolicLink() || !stat.isFile() || realpathSync.native(requested) !== requested) {
		throw new Error('Runtime receipt must be a regular file inside the Vault');
	}
	let source: Record<string, unknown>;
	try {
		source = JSON.parse(readFileSync(requested, 'utf-8')) as Record<string, unknown>;
	} catch {
		throw new Error('Runtime receipt is not valid JSON');
	}
	if (
		source.contract_version !== 2 ||
		(source.schema_version !== 4 && source.schema_version !== 5) ||
		(source.kind !== 'fresh-install' && source.kind !== 'upgrade') ||
		source.state !== 'opened' ||
		typeof source.runtime_version !== 'string' ||
		typeof source.installed_at !== 'string' ||
		typeof source.package_sha256 !== 'string' ||
		!/^[a-f0-9]{64}$/.test(source.package_sha256)
	) {
		throw new Error('Runtime receipt cannot be converted to a standalone rollback receipt');
	}
	if (source.kind === 'fresh-install') return null;
	const value = Object.fromEntries(
		Object.entries(source).filter(([key]) => key !== 'journal_path' && key !== 'cutover_id'),
	);
	value.kind = 'fresh-install';
	const content = Buffer.from(`${JSON.stringify(value, null, 2)}\n`, 'utf-8');
	return { relativePath, value, content };
}

export async function backupVault(
	journal: CutoverJournal,
	options: BackupVaultOptions = {},
): Promise<void> {
	if (existsSync(journal.backup_path)) throw new Error('Cutover backup already exists');
	const receiptOverride = standaloneRuntimeReceiptOverride(journal, options.runtimeReceiptPath);
	if (options.targets) {
		const result = await backupWriteSet({
			vaultRoot: journal.vault_root,
			backupPath: journal.backup_path,
			cutoverId: journal.cutover_id,
			targets: options.targets,
			...(receiptOverride
				? { contentOverrides: new Map([[receiptOverride.relativePath, receiptOverride.content]]) }
				: {}),
			...(options.retryDelaysMs ? { retryDelaysMs: options.retryDelaysMs } : {}),
			...(options.hooks ? { hooks: options.hooks } : {}),
			...(options.onSqliteRetry ? { onSqliteRetry: options.onSqliteRetry } : {}),
		});
		journal.backup_format = WRITE_SET_BACKUP_FORMAT;
		journal.backup_sha256 = result.backupSha256;
		journal.backup_receipt_detached = receiptOverride !== null;
		return;
	}
	const sourceHash = treeSha256(journal.vault_root);
	cpSync(journal.vault_root, journal.backup_path, {
		recursive: true,
		preserveTimestamps: true,
		errorOnExist: true,
		verbatimSymlinks: true,
	});
	if (receiptOverride) {
		atomicJson(join(journal.backup_path, receiptOverride.relativePath), receiptOverride.value);
	}
	fsyncTree(journal.backup_path);
	fsyncDirectory(dirname(journal.backup_path));
	const finalSourceHash = treeSha256(journal.vault_root);
	const expectedBackupHash = treeSha256(
		journal.vault_root,
		receiptOverride
			? new Map([[receiptOverride.relativePath, receiptOverride.content]])
			: undefined,
	);
	const backupHash = treeSha256(journal.backup_path);
	if (sourceHash !== finalSourceHash || expectedBackupHash !== backupHash) {
		throw new Error('Vault changed during backup; refusing to enter the cutover phase');
	}
	journal.backup_sha256 = backupHash;
	journal.backup_receipt_detached = receiptOverride !== null;
}

function controlledBackup(journal: CutoverJournal): { root: string; backup: string } {
	if (!isValidCutoverId(journal.cutover_id)) throw new Error('Invalid cutover ID');
	const root = canonicalVaultLocation(journal.vault_root);
	if (root !== resolve(journal.vault_root))
		throw new Error('Cutover Vault root must be a canonical real path');
	const expectedBackup = join(cutoverRoot(root), journal.cutover_id, 'vault');
	const requestedBackup = resolve(journal.backup_path);
	if (requestedBackup !== expectedBackup)
		throw new Error('Cutover backup is outside the controlled directory');
	if (!existsSync(requestedBackup)) throw new Error('Cutover backup does not exist');
	const backupStat = lstatSync(requestedBackup);
	if (backupStat.isSymbolicLink() || !backupStat.isDirectory()) {
		throw new Error('Cutover backup is not a safe directory');
	}
	const backup = realpathSync.native(requestedBackup);
	if (backup !== expectedBackup) throw new Error('Cutover backup real path does not match');
	return { root, backup };
}

function ordinaryDirectoryExists(path: string, label: string): boolean {
	try {
		const stat = lstatSync(path);
		if (stat.isSymbolicLink() || !stat.isDirectory()) {
			throw new Error(`${label} is not a safe directory: ${path}`);
		}
		return true;
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false;
		throw error;
	}
}

export function restoreVault(journal: CutoverJournal): void {
	const { root, backup } = controlledBackup(journal);
	assertKnownBackupFormat(journal);
	if (journal.backup_format === WRITE_SET_BACKUP_FORMAT) {
		if (!journal.backup_sha256) throw new Error('Cutover write-set backup hash is missing');
		restoreWriteSet({
			vaultRoot: root,
			backupPath: backup,
			cutoverId: journal.cutover_id,
			backupSha256: journal.backup_sha256,
		});
		return;
	}
	const relativeBackup = relative(root, backup);
	if (!existsSync(join(backup, 'lifeos.yaml')) || !journal.backup_sha256) {
		throw new Error('Cutover backup is invalid');
	}
	if (
		!isAbsolute(root) ||
		!isAbsolute(backup) ||
		relativeBackup === '' ||
		!relativeBackup.startsWith('..')
	) {
		throw new Error('Refusing to restore from inside the Vault');
	}
	if (treeSha256(backup) !== journal.backup_sha256) {
		throw new Error('Cutover backup hash verification failed');
	}
	const parent = dirname(root);
	const name = basename(root);
	const staging = join(parent, `.${name}.restore-${journal.cutover_id}`);
	const displaced = join(parent, `.${name}.previous-${journal.cutover_id}`);
	let rootExists = ordinaryDirectoryExists(root, 'Vault');
	let stagingExists = ordinaryDirectoryExists(staging, 'Restore staging');
	let displacedExists = ordinaryDirectoryExists(displaced, 'Restore previous');

	// 上次进程可能在两次 rename 之间退出。优先完成已经校验过的 staging 切换。
	if (!rootExists && stagingExists) {
		if (treeSha256(staging) !== journal.backup_sha256) {
			throw new Error('Residual restore staging hash verification failed');
		}
		fsyncTree(staging);
		fsyncDirectory(parent);
		renameSync(staging, root);
		fsyncDirectory(parent);
		rootExists = true;
		stagingExists = false;
	}
	// 若 staging 丢失但 previous 仍在，先恢复原工作副本，再重新执行完整恢复。
	if (!rootExists && displacedExists) {
		renameSync(displaced, root);
		fsyncDirectory(parent);
		rootExists = true;
		displacedExists = false;
	}
	if (!rootExists)
		throw new Error('Neither the Vault nor restore remnants exist; manual recovery is required');
	if (!stagingExists && !displacedExists && treeSha256(root) === journal.backup_sha256) {
		return;
	}

	// staging 已换入、previous 尚未清理时，校验完成即可收尾。
	if (displacedExists) {
		if (treeSha256(root) !== journal.backup_sha256) {
			throw new Error(
				'Restore remnant state conflict; current Vault hash does not match the backup',
			);
		}
		fsyncTree(root);
		fsyncDirectory(parent);
		if (stagingExists) {
			if (treeSha256(staging) !== journal.backup_sha256) {
				throw new Error('Restore remnant staging hash verification failed');
			}
			rmSync(staging, { recursive: true, force: true });
		}
		rmSync(displaced, { recursive: true, force: true });
		fsyncDirectory(parent);
		return;
	}

	if (!stagingExists) {
		try {
			cpSync(backup, staging, {
				recursive: true,
				preserveTimestamps: true,
				errorOnExist: true,
				verbatimSymlinks: true,
			});
		} catch (error) {
			if (ordinaryDirectoryExists(staging, 'Restore staging')) {
				rmSync(staging, { recursive: true, force: true });
			}
			throw error;
		}
		stagingExists = true;
	}
	fsyncTree(staging);
	fsyncDirectory(parent);
	if (!stagingExists || treeSha256(staging) !== journal.backup_sha256) {
		if (ordinaryDirectoryExists(staging, 'Restore staging')) {
			rmSync(staging, { recursive: true, force: true });
		}
		throw new Error('Restore staging hash verification failed');
	}

	renameSync(root, displaced);
	fsyncDirectory(parent);
	try {
		renameSync(staging, root);
		fsyncDirectory(parent);
	} catch (error) {
		renameSync(displaced, root);
		fsyncDirectory(parent);
		throw error;
	}
	if (treeSha256(root) !== journal.backup_sha256) {
		const invalid = `${staging}.invalid-${randomUUID()}`;
		renameSync(root, invalid);
		renameSync(displaced, root);
		fsyncDirectory(parent);
		throw new Error(`Post-restore hash verification failed; invalid copy retained at ${invalid}`);
	}
	rmSync(displaced, { recursive: true, force: true });
	fsyncDirectory(parent);
}

export function assertVaultMatchesCutoverBackup(journal: CutoverJournal): void {
	if (!/^[a-f0-9]{64}$/.test(journal.backup_sha256 ?? '')) {
		throw new Error('Cutover backup hash is missing or invalid');
	}
	const { root, backup } = controlledBackup(journal);
	assertKnownBackupFormat(journal);
	if (journal.backup_format === WRITE_SET_BACKUP_FORMAT) {
		assertWriteSetRestored({
			vaultRoot: root,
			backupPath: backup,
			cutoverId: journal.cutover_id,
			backupSha256: journal.backup_sha256 as string,
		});
		return;
	}
	if (treeSha256(backup) !== journal.backup_sha256) {
		throw new Error('Cutover backup hash verification failed');
	}
	if (treeSha256(root) !== journal.backup_sha256) {
		throw new Error('Restored Vault hash does not match the cutover backup');
	}
}

export function assertCutoverSourceUnchanged(journal: CutoverJournal): void {
	const { root, backup } = controlledBackup(journal);
	assertKnownBackupFormat(journal);
	if (journal.backup_format !== WRITE_SET_BACKUP_FORMAT || !journal.backup_sha256) {
		throw new Error('Current cutover is not a write-set backup with a verifiable source state');
	}
	assertWriteSetSourceUnchanged({
		vaultRoot: root,
		backupPath: backup,
		cutoverId: journal.cutover_id,
		backupSha256: journal.backup_sha256,
	});
}

export function readCutoverJournal(path: string): CutoverJournal {
	return JSON.parse(readFileSync(path, 'utf-8')) as CutoverJournal;
}

function controlledCutoverBundle(
	vaultRoot: string,
	cutoverId: string,
): { bundlePath: string; journal: CutoverJournal } {
	if (!isValidCutoverId(cutoverId)) throw new Error('Invalid cutover ID');
	const root = canonicalVaultLocation(vaultRoot);
	const bundlePath = join(cutoverRoot(root), cutoverId);
	const bundleStat = lstatSync(bundlePath);
	if (bundleStat.isSymbolicLink() || !bundleStat.isDirectory()) {
		throw new Error(`Cutover bundle is not a safe directory: ${bundlePath}`);
	}
	if (realpathSync.native(bundlePath) !== bundlePath) {
		throw new Error(`Cutover bundle path traverses a symbolic link: ${bundlePath}`);
	}
	const journalPath = join(bundlePath, 'journal.json');
	const journalStat = lstatSync(journalPath);
	if (journalStat.isSymbolicLink() || !journalStat.isFile()) {
		throw new Error(`Cutover journal is not a regular file: ${journalPath}`);
	}
	const journal = readCutoverJournal(journalPath);
	if (
		journal.cutover_id !== cutoverId ||
		canonicalVaultLocation(journal.vault_root) !== root ||
		resolve(journal.backup_path) !== join(bundlePath, 'vault')
	) {
		throw new Error(`Cutover bundle identity verification failed: ${bundlePath}`);
	}
	return { bundlePath, journal };
}

export function retainOnlyCutoverBundle(vaultRoot: string, keepCutoverId: string): string[] {
	const root = canonicalVaultLocation(vaultRoot);
	const directory = cutoverRoot(root);
	const keep = controlledCutoverBundle(root, keepCutoverId);
	if (!/^[a-f0-9]{64}$/.test(keep.journal.backup_sha256 ?? '')) {
		throw new Error('Retained cutover backup hash is missing or invalid');
	}
	const { backup } = controlledBackup(keep.journal);
	assertKnownBackupFormat(keep.journal);
	if (keep.journal.backup_format === WRITE_SET_BACKUP_FORMAT) {
		assertWriteSetBackupIntegrity({
			vaultRoot: root,
			backupPath: backup,
			cutoverId: keepCutoverId,
			backupSha256: keep.journal.backup_sha256 as string,
		});
	} else if (treeSha256(backup) !== keep.journal.backup_sha256) {
		throw new Error('Retained cutover backup hash verification failed');
	}
	const removed: string[] = [];
	for (const entry of readdirSorted(directory)) {
		if (entry === 'active.lock' || entry === keepCutoverId || !isValidCutoverId(entry)) continue;
		const candidate = controlledCutoverBundle(root, entry);
		rmSync(candidate.bundlePath, { recursive: true });
		removed.push(entry);
	}
	fsyncDirectory(directory);
	return removed;
}

export function discardCutoverBundle(vaultRoot: string, cutoverId: string): void {
	const root = canonicalVaultLocation(vaultRoot);
	const { bundlePath } = controlledCutoverBundle(root, cutoverId);
	rmSync(bundlePath, { recursive: true });
	fsyncDirectory(cutoverRoot(root));
}

function treeSha256(root: string, contentOverrides?: ReadonlyMap<string, Buffer>): string {
	const base = resolve(root);
	const hash = createHash('sha256');
	const visit = (path: string): void => {
		const stat = lstatSync(path);
		const rel = relative(base, path).replace(/\\/g, '/') || '.';
		if (stat.isSymbolicLink()) {
			hash.update(`link\0${rel}\0${readlinkSync(path)}\0`);
			return;
		}
		if (stat.isDirectory()) {
			hash.update(`dir\0${rel}\0`);
			for (const entry of readdirSorted(path)) visit(join(path, entry));
			return;
		}
		if (!stat.isFile()) throw new Error(`Vault contains an unsupported file type: ${path}`);
		const content = contentOverrides?.get(rel) ?? readFileSync(path);
		hash.update(`file\0${rel}\0${content.length}\0`);
		hash.update(content);
		hash.update('\0');
	};
	visit(base);
	return hash.digest('hex');
}

function readdirSorted(path: string): string[] {
	return readdirSync(path).sort((a, b) => a.localeCompare(b));
}
