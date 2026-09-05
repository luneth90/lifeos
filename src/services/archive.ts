// 归档核心服务：预检 → 移动（obsidian move 自动更新 wikilink）→ archived 字段 → 报告
// 设计原则：确定性操作、幂等重跑、失败输出清单，不引入事务/恢复协议。
import { spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import {
	existsSync,
	lstatSync,
	mkdirSync,
	readFileSync,
	readdirSync,
	renameSync,
	rmSync,
	rmdirSync,
	statSync,
	writeFileSync,
} from 'node:fs';
import { basename, dirname, isAbsolute, join, relative, resolve, win32 } from 'node:path';
import { type LifeOSConfig, resolveConfig } from '../config.js';

export type ArchiveEntityType = 'project' | 'draft' | 'plan' | 'diary';

export interface ArchiveCandidate {
	type: ArchiveEntityType;
	/** Vault 相对源路径（文件或目录） */
	source: string;
	/** Vault 相对目标路径 */
	target: string;
	/** project/draft/plan 的主文件（Vault 相对路径，位于 source 下） */
	main_file?: string;
	/** project 候选的稳定项目 ID */
	project_id?: string;
}

export interface ArchiveMove {
	from: string;
	to: string;
}

export interface ArchiveIssue {
	path: string;
	reason: string;
}

export interface ArchiveReport {
	dryRun: boolean;
	archiveDate: string;
	moved: ArchiveMove[];
	updated: string[];
	skipped: ArchiveIssue[];
	failed: ArchiveIssue[];
	conflicts: ArchiveIssue[];
}

export type MoveRunner = (source: string, target: string) => { ok: boolean; error?: string };

export interface RunArchiveOptions {
	vaultRoot: string;
	candidates: ArchiveCandidate[];
	/** 归档日期 YYYY-MM-DD */
	archiveDate: string;
	dryRun?: boolean;
	/** 可注入的移动执行器（默认调用 obsidian CLI） */
	moveRunner?: MoveRunner;
}

const ENTITY_TYPES: ReadonlySet<string> = new Set(['project', 'draft', 'plan', 'diary']);
const DATE_PATTERN = /^\d{4}-\d{2}-\d{2}$/;

/** 默认移动执行器：显式绑定 Vault 后调用 obsidian move。路径为 Vault 相对路径。 */
function defaultMoveRunner(vaultRoot: string): MoveRunner {
	const vaultName = basename(resolve(vaultRoot));
	return (source, target) => {
		const result = spawnSync(
			'obsidian',
			[`vault=${vaultName}`, 'move', `path=${source}`, `to=${target}`],
			{ encoding: 'utf8' },
		);
		const output = `${result.stdout ?? ''}${result.stderr ?? ''}`;
		if (result.status !== 0 || !/^Moved:/m.test(output)) {
			return { ok: false, error: output.trim().slice(0, 200) || 'obsidian move failed' };
		}
		return { ok: true };
	};
}

interface Frontmatter {
	type?: string;
	status?: string;
	id?: string;
	archived?: string;
	parsed: boolean;
	/** archived 行的插入位置（frontmatter 结束标记前） */
	insertPos?: number;
}

function parseFrontmatter(content: string): Frontmatter {
	const result: Frontmatter = { parsed: false };
	const match = content.match(/^---\r?\n([\s\S]*?)\r?\n---/);
	if (!match) return result;
	result.parsed = true;
	const values: Record<string, string | undefined> = {};
	for (const line of match[1].split(/\r?\n/)) {
		const kv = line.match(/^([A-Za-z_][\w-]*):\s*(.*)$/);
		if (!kv) continue;
		const key = kv[1];
		if (!['type', 'status', 'id', 'archived'].includes(key)) continue;
		let value = kv[2].trim();
		if (
			(value.startsWith('"') && value.endsWith('"')) ||
			(value.startsWith("'") && value.endsWith("'"))
		) {
			value = value.slice(1, -1);
		}
		values[key] = value;
	}
	result.type = values.type;
	result.status = values.status;
	result.id = values.id;
	result.archived = values.archived;
	const endMarker = match[0].lastIndexOf('\n---');
	result.insertPos = (match.index ?? 0) + endMarker + 1;
	return result;
}

interface PreparedCandidate {
	candidate: ArchiveCandidate;
	sourceAbs: string;
	targetAbs: string;
	isDirectory: boolean;
	/** 预检期判定的主文件是否缺失 archived（dry-run 报告依据） */
	needsArchived: boolean;
}

interface MetadataRepair {
	target: string;
	targetAbs: string;
}

/** 空源目录续跑候选：预检只读校验通过，清理与元数据补写延迟到全部预检通过后执行 */
interface PendingResume {
	candidate: ArchiveCandidate;
	sourceAbs: string;
	targetMain: string;
	targetMainAbs: string;
	needsRepair: boolean;
}

interface ArchivePaths {
	sourceRoot: string;
	targetRoot: string;
}

function candidatePaths(config: LifeOSConfig, type: ArchiveEntityType): ArchivePaths {
	const sourceRoots: Record<ArchiveEntityType, string> = {
		project: config.directories.projects,
		draft: config.directories.drafts,
		plan: config.directories.plans,
		diary: config.directories.diary,
	};
	const archive = config.subdirectories.system.archive;
	const targetLeaves: Record<ArchiveEntityType, string> = {
		project: archive.projects,
		draft: archive.drafts,
		plan: archive.plans,
		diary: archive.diary,
	};
	return {
		sourceRoot: sourceRoots[type],
		targetRoot: `${config.directories.system}/${targetLeaves[type]}`,
	};
}

function unsafeRelativePath(path: string): boolean {
	if (!path || path.includes('\0') || path.includes('\\')) return true;
	if (isAbsolute(path) || win32.isAbsolute(path)) return true;
	const parts = path.split('/');
	return parts.some((part) => !part || part === '.' || part === '..');
}

function dateParts(value: string): { year: string; month: string; time: number } | null {
	if (!DATE_PATTERN.test(value)) return null;
	const [year, month, day] = value.split('-').map(Number);
	const time = Date.UTC(year, month - 1, day);
	const date = new Date(time);
	if (
		date.getUTCFullYear() !== year ||
		date.getUTCMonth() + 1 !== month ||
		date.getUTCDate() !== day
	) {
		return null;
	}
	return { year: String(year).padStart(4, '0'), month: String(month).padStart(2, '0'), time };
}

function validateCandidatePath(
	config: LifeOSConfig,
	candidate: ArchiveCandidate,
	archiveDate: string,
): ArchiveIssue | null {
	for (const [field, value] of [
		['source', candidate.source],
		['target', candidate.target],
		['main_file', candidate.main_file],
	] as const) {
		if (value !== undefined && unsafeRelativePath(value)) {
			return { path: value, reason: `${field}_outside_vault` };
		}
	}

	const { sourceRoot, targetRoot } = candidatePaths(config, candidate.type);
	if (dirname(candidate.source) !== sourceRoot) {
		return { path: candidate.source, reason: `invalid_source_location:${candidate.type}` };
	}
	if (candidate.type !== 'project' && !candidate.source.endsWith('.md')) {
		return { path: candidate.source, reason: `invalid_source_shape:${candidate.type}` };
	}
	if (candidate.type !== 'diary') {
		const mainFile = candidate.main_file;
		if (!mainFile) return { path: candidate.source, reason: 'main_file_missing' };
		if (candidate.source.endsWith('.md')) {
			if (mainFile !== candidate.source) {
				return { path: mainFile, reason: 'main_file_outside_source' };
			}
		} else if (!mainFile.startsWith(`${candidate.source}/`)) {
			return { path: mainFile, reason: 'main_file_outside_source' };
		}
	}

	const targetRelative = relative(targetRoot, candidate.target).replace(/\\/g, '/');
	const targetParts = targetRelative.split('/');
	const sourceName = basename(candidate.source);
	if (candidate.type === 'project') {
		if (
			targetParts.length !== 2 ||
			!/^\d{4}$/.test(targetParts[0]) ||
			targetParts[1] !== sourceName
		) {
			return { path: candidate.target, reason: 'invalid_target_location:project' };
		}
	} else if (candidate.type === 'draft') {
		const archived = dateParts(archiveDate);
		if (
			!archived ||
			targetParts.length !== 3 ||
			targetParts[0] !== archived.year ||
			targetParts[1] !== archived.month ||
			targetParts[2] !== sourceName
		) {
			return { path: candidate.target, reason: 'invalid_target_location:draft' };
		}
	} else if (candidate.type === 'plan') {
		if (targetParts.length !== 1 || targetParts[0] !== sourceName) {
			return { path: candidate.target, reason: 'invalid_target_location:plan' };
		}
	} else {
		const diaryName = sourceName.match(/^(\d{4})-(\d{2})-(\d{2})\.md$/);
		const diaryDate = diaryName ? dateParts(diaryName[0].slice(0, -3)) : null;
		const archived = dateParts(archiveDate);
		if (!diaryName || !diaryDate || !archived || diaryDate.time >= archived.time - 6 * 86_400_000) {
			return { path: candidate.source, reason: 'diary_inside_retention_window' };
		}
		if (
			targetParts.length !== 3 ||
			targetParts[0] !== diaryName[1] ||
			targetParts[1] !== diaryName[2] ||
			targetParts[2] !== sourceName
		) {
			return { path: candidate.target, reason: 'invalid_target_location:diary' };
		}
	}
	return null;
}

function validateMainFile(
	candidate: ArchiveCandidate,
	mainPath: string,
	content: string,
	archiveDate: string,
): ArchiveIssue | null {
	const frontmatter = parseFrontmatter(content);
	if (frontmatter.type !== candidate.type) {
		return { path: mainPath, reason: `type_mismatch:${frontmatter.type ?? 'none'}` };
	}
	if (frontmatter.status !== 'done') {
		return { path: mainPath, reason: `status_not_done:${frontmatter.status ?? 'none'}` };
	}
	if (candidate.type === 'project' && frontmatter.id !== candidate.project_id) {
		return { path: mainPath, reason: `project_id_mismatch:${frontmatter.id ?? 'none'}` };
	}
	if (frontmatter.archived !== undefined && frontmatter.archived !== archiveDate) {
		return { path: mainPath, reason: `archived_date_conflict:${frontmatter.archived}` };
	}
	return null;
}

/** 校验既有主文件节点：不存在 → missing；符号链接 → symlink；普通节点 → ok */
function checkMainNode(abs: string): 'missing' | 'symlink' | 'ok' {
	try {
		return lstatSync(abs).isSymbolicLink() ? 'symlink' : 'ok';
	} catch {
		return 'missing';
	}
}

/**
 * 逐级检查 Vault 相对路径的已有祖先组件（不含最终节点，最终节点由 checkMainNode 校验），
 * 返回第一个符号链接组件（Vault 相对路径）；中途遇到不存在的组件即停止（后续组件由本命令
 * 创建，不构成越界）。
 */
function findSymlinkAncestor(vaultRoot: string, relPath: string): string | null {
	const parts = relPath.split('/');
	let current = vaultRoot;
	for (let i = 0; i < parts.length - 1; i++) {
		current = join(current, parts[i]);
		try {
			if (lstatSync(current).isSymbolicLink()) return relative(vaultRoot, current);
		} catch {
			return null;
		}
	}
	return null;
}

/** 把 main_file 的源前缀替换为目标前缀 */
function relocatedPath(source: string, target: string, path: string): string {
	if (path === source) return target;
	if (path.startsWith(`${source}/`)) return `${target}${path.slice(source.length)}`;
	throw new Error(`main_file is not under the candidate source: ${path}`);
}

function collectFiles(directory: string, base = ''): string[] {
	const files: string[] = [];
	for (const entry of readdirSync(directory, { withFileTypes: true })) {
		const rel = base ? `${base}/${entry.name}` : entry.name;
		if (entry.isDirectory()) {
			files.push(...collectFiles(join(directory, entry.name), rel));
		} else if (entry.isFile()) {
			files.push(rel);
		}
	}
	return files.sort((a, b) => a.localeCompare(b));
}

/** 从深到浅移除目录树的空目录（包括根目录本身） */
function removeEmptyDirs(directory: string): void {
	const dirs: string[] = [];
	const walk = (dir: string): void => {
		for (const entry of readdirSync(dir, { withFileTypes: true })) {
			if (entry.isDirectory()) {
				walk(join(dir, entry.name));
				dirs.push(join(dir, entry.name));
			}
		}
	};
	walk(directory);
	for (const dir of dirs.sort((a, b) => b.length - a.length)) {
		rmdirSync(dir);
	}
	rmdirSync(directory);
}

/** 源目录树是否仅剩空目录（无普通文件、符号链接或特殊条目）；扫描异常失败关闭返回 false */
function isEmptyTreeExceptDirs(directory: string): boolean {
	try {
		for (const entry of readdirSync(directory, { withFileTypes: true })) {
			if (entry.isDirectory()) {
				if (!isEmptyTreeExceptDirs(join(directory, entry.name))) return false;
			} else {
				return false;
			}
		}
		return true;
	} catch {
		return false;
	}
}

type DirectoryScanResult =
	| { status: 'clean' }
	| { status: 'unsupported'; entry: string }
	| { status: 'error'; path: string; error: string };

/** 扫描目录树：clean=仅普通文件与目录；unsupported=发现符号链接/特殊条目；error=读取失败 */
function scanDirectoryTree(directory: string, base = ''): DirectoryScanResult {
	try {
		for (const entry of readdirSync(directory, { withFileTypes: true })) {
			const rel = base ? `${base}/${entry.name}` : entry.name;
			if (entry.isDirectory()) {
				const sub = scanDirectoryTree(join(directory, entry.name), rel);
				if (sub.status !== 'clean') return sub;
			} else if (!entry.isFile()) {
				return { status: 'unsupported', entry: rel };
			}
		}
		return { status: 'clean' };
	} catch (error) {
		return { status: 'error', path: base, error: (error as Error).message };
	}
}

function moveFile(item: PreparedCandidate, move: MoveRunner, report: ArchiveReport): boolean {
	const { candidate } = item;
	if (report.dryRun) {
		report.moved.push({ from: candidate.source, to: candidate.target });
		return true;
	}
	const result = move(candidate.source, candidate.target);
	if (!result.ok) {
		report.failed.push({ path: candidate.source, reason: result.error ?? 'move_failed' });
		return false;
	}
	report.moved.push({ from: candidate.source, to: candidate.target });
	return true;
}

function moveDirectory(item: PreparedCandidate, move: MoveRunner, report: ArchiveReport): boolean {
	const { candidate } = item;
	let files: string[];
	try {
		files = collectFiles(item.sourceAbs);
	} catch (error) {
		report.failed.push({
			path: candidate.source,
			reason: `source_scan_failed:${(error as Error).message}`,
		});
		return false;
	}
	if (files.length === 0) {
		report.failed.push({ path: candidate.source, reason: 'empty_directory' });
		return false;
	}
	if (report.dryRun) {
		for (const rel of files) {
			report.moved.push({ from: `${candidate.source}/${rel}`, to: `${candidate.target}/${rel}` });
		}
		return true;
	}
	const mainRel = candidate.main_file?.slice(candidate.source.length + 1);
	const orderedFiles =
		mainRel && files.includes(mainRel)
			? [mainRel, ...files.filter((file) => file !== mainRel)]
			: files;
	for (const rel of orderedFiles) {
		const targetAbs = join(item.targetAbs, rel);
		try {
			mkdirSync(dirname(targetAbs), { recursive: true });
		} catch (error) {
			report.failed.push({
				path: `${candidate.source}/${rel}`,
				reason: `target_dir_create_failed:${(error as Error).message}`,
			});
			return false;
		}
		const result = move(`${candidate.source}/${rel}`, `${candidate.target}/${rel}`);
		if (!result.ok) {
			report.failed.push({
				path: `${candidate.source}/${rel}`,
				reason: result.error ?? 'move_failed',
			});
			return false;
		}
		report.moved.push({ from: `${candidate.source}/${rel}`, to: `${candidate.target}/${rel}` });
	}
	try {
		removeEmptyDirs(item.sourceAbs);
	} catch (error) {
		report.failed.push({
			path: candidate.source,
			reason: `cleanup_failed:${(error as Error).message}`,
		});
		// 仅当源树确认仅剩空目录时清理失败不阻断元数据；无法确认或有残留则保持失败
		if (!isEmptyTreeExceptDirs(item.sourceAbs)) return false;
	}
	return true;
}

/** 幂等写入 archived 字段（保留 status: done；已有同值日期则跳过）；dry-run 只报告预计写入，不做任何文件操作 */
type WriteArchivedResult = 'changed' | 'unchanged' | 'failed';

function writeArchived(
	targetAbs: string,
	archiveDate: string,
	report: ArchiveReport,
): WriteArchivedResult {
	// dry-run 且目标尚未创建（移动未发生）：必然将写入 archived
	if (report.dryRun && !existsSync(targetAbs)) return 'changed';
	let content: string;
	try {
		content = readFileSync(targetAbs, 'utf8');
	} catch (error) {
		report.failed.push({ path: targetAbs, reason: `read_failed:${(error as Error).message}` });
		return 'failed';
	}
	const frontmatter = parseFrontmatter(content);
	if (!frontmatter.parsed) {
		report.failed.push({ path: targetAbs, reason: 'frontmatter_missing' });
		return 'failed';
	}
	if (frontmatter.archived !== undefined) {
		if (frontmatter.archived === archiveDate) return 'unchanged';
		report.failed.push({
			path: targetAbs,
			reason: `archived_date_conflict:${frontmatter.archived}`,
		});
		return 'failed';
	}
	if (report.dryRun) return 'changed';
	const insertPos = frontmatter.insertPos ?? 0;
	// 随机临时名 + 排他创建，避免被预置软链接劫持；继承原文件权限，避免替换后放宽可读范围
	const tmpAbs = `${targetAbs}.lifeos-tmp-${randomBytes(8).toString('hex')}`;
	try {
		// 同目录临时文件 + 原子替换，避免覆盖写中断导致原笔记截断
		const mode = statSync(targetAbs).mode & 0o777;
		writeFileSync(
			tmpAbs,
			`${content.slice(0, insertPos)}archived: "${archiveDate}"\n${content.slice(insertPos)}`,
			{ flag: 'wx', mode },
		);
		renameSync(tmpAbs, targetAbs);
		return 'changed';
	} catch (error) {
		try {
			rmSync(tmpAbs, { force: true });
		} catch {
			// 清理失败不掩盖原始错误
		}
		report.failed.push({ path: targetAbs, reason: `write_failed:${(error as Error).message}` });
		return 'failed';
	}
}

/**
 * 执行归档。
 *
 * 语义：
 * - 任一候选冲突（源缺失、目标冲突、主文件非 done 等）→ 整体停止，不移动任何内容
 * - 源缺失且目标已存在 → skipped(already_moved)，视为已完成（幂等重跑）
 * - 单候选失败不中断其他候选，失败项写入报告
 * - dryRun 只预检与列计划，不产生任何副作用
 */
export function runArchive(options: RunArchiveOptions): ArchiveReport {
	if (!dateParts(options.archiveDate)) {
		throw new Error(`Invalid archive date: ${options.archiveDate} (expected YYYY-MM-DD)`);
	}
	const config = resolveConfig(options.vaultRoot).rawConfig;
	const report: ArchiveReport = {
		dryRun: Boolean(options.dryRun),
		archiveDate: options.archiveDate,
		moved: [],
		updated: [],
		skipped: [],
		failed: [],
		conflicts: [],
	};

	// 1. 候选结构校验
	for (const candidate of options.candidates) {
		if (!ENTITY_TYPES.has(candidate.type)) {
			throw new Error(`Unknown entity type: ${candidate.type}`);
		}
		if (!candidate.source || !candidate.target) {
			throw new Error('Candidate is missing source/target');
		}
		if (candidate.type === 'project' && !candidate.project_id) {
			throw new Error('Project candidate is missing project_id');
		}
		if (candidate.type !== 'diary' && !candidate.main_file) {
			throw new Error(`${candidate.type} candidate is missing main_file`);
		}
	}

	// 2. 预检全部候选
	let prepared: PreparedCandidate[] = [];
	const repairs: MetadataRepair[] = [];
	const pendingResumes: PendingResume[] = [];
	for (const candidate of options.candidates) {
		const pathIssue = validateCandidatePath(config, candidate, options.archiveDate);
		if (pathIssue) {
			report.conflicts.push(pathIssue);
			continue;
		}
		// 逐级拒绝 source / target / main_file 的符号链接祖先，防止经软链接越界 Vault
		const ancestorIssue = [candidate.source, candidate.target, candidate.main_file]
			.filter((rel): rel is string => rel !== undefined)
			.map((rel) => findSymlinkAncestor(options.vaultRoot, rel))
			.find((symlink) => symlink !== null);
		if (ancestorIssue) {
			report.conflicts.push({ path: ancestorIssue, reason: 'ancestor_is_symlink' });
			continue;
		}
		const sourceAbs = join(options.vaultRoot, candidate.source);
		const targetAbs = join(options.vaultRoot, candidate.target);
		let sourceStat = null;
		try {
			sourceStat = lstatSync(sourceAbs);
		} catch {
			sourceStat = null;
		}
		const targetIsDirectoryCandidate = sourceStat?.isDirectory() ?? candidate.type === 'project';
		let targetStat: ReturnType<typeof lstatSync> | null = null;
		let targetExists: boolean;
		if (targetIsDirectoryCandidate) {
			try {
				targetStat = lstatSync(targetAbs);
			} catch (error) {
				if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
					report.conflicts.push({
						path: candidate.target,
						reason: `target_scan_failed:${(error as Error).message}`,
					});
					continue;
				}
			}
			targetExists = targetStat !== null;
		} else {
			targetExists = existsSync(targetAbs);
		}
		if (targetStat) {
			if (targetStat.isSymbolicLink()) {
				report.conflicts.push({
					path: candidate.target,
					reason: 'target_contains_symlink',
				});
				continue;
			}
			if (!targetStat.isDirectory() && !targetStat.isFile()) {
				report.conflicts.push({ path: candidate.target, reason: 'target_collision' });
				continue;
			}
			if (targetStat.isDirectory()) {
				const scan = scanDirectoryTree(targetAbs);
				if (scan.status === 'error') {
					report.conflicts.push({
						path: candidate.target,
						reason: `target_scan_failed:${scan.error}`,
					});
					continue;
				}
				if (scan.status === 'unsupported') {
					const entryPath = `${candidate.target}/${scan.entry}`;
					const targetMain = candidate.main_file
						? relocatedPath(candidate.source, candidate.target, candidate.main_file)
						: null;
					report.conflicts.push({
						path: entryPath,
						reason: entryPath === targetMain ? 'target_is_symlink' : 'target_contains_symlink',
					});
					continue;
				}
			}
		}
		if (!sourceStat) {
			if (targetExists) {
				if (candidate.type !== 'diary') {
					const mainFile = candidate.main_file as string;
					const targetMain = relocatedPath(candidate.source, candidate.target, mainFile);
					const targetMainAbs = join(options.vaultRoot, targetMain);
					const node = checkMainNode(targetMainAbs);
					if (node === 'missing') {
						report.conflicts.push({ path: targetMain, reason: 'main_file_missing' });
						continue;
					}
					if (node === 'symlink') {
						report.conflicts.push({ path: targetMain, reason: 'target_is_symlink' });
						continue;
					}
					let content: string;
					try {
						content = readFileSync(targetMainAbs, 'utf8');
					} catch (error) {
						report.conflicts.push({
							path: targetMain,
							reason: `read_failed:${(error as Error).message}`,
						});
						continue;
					}
					const issue = validateMainFile(candidate, targetMain, content, options.archiveDate);
					if (issue) {
						report.conflicts.push(issue);
						continue;
					}
					if (parseFrontmatter(content).archived === undefined) {
						repairs.push({ target: targetMain, targetAbs: targetMainAbs });
					}
				}
				report.skipped.push({ path: candidate.source, reason: 'already_moved' });
			} else {
				report.conflicts.push({ path: candidate.source, reason: 'source_missing' });
			}
			continue;
		}
		if (sourceStat.isSymbolicLink()) {
			report.conflicts.push({ path: candidate.source, reason: 'source_is_symlink' });
			continue;
		}
		if (sourceStat.isDirectory()) {
			// 预检拒绝源树内的符号链接与特殊条目，避免被 collectFiles 忽略后残留；读取失败转为冲突
			const scan = scanDirectoryTree(sourceAbs);
			if (scan.status === 'error') {
				report.conflicts.push({
					path: scan.path ? `${candidate.source}/${scan.path}` : candidate.source,
					reason: `source_scan_failed:${scan.error}`,
				});
				continue;
			}
			if (scan.status === 'unsupported') {
				report.conflicts.push({
					path: `${candidate.source}/${scan.entry}`,
					reason: 'source_contains_symlink',
				});
				continue;
			}
			// 空源目录续跑：文件全部移动成功但清理失败后的现场（预检只读校验，副作用延迟执行）
			if (collectFiles(sourceAbs).length === 0) {
				if (!existsSync(targetAbs)) {
					report.failed.push({ path: candidate.source, reason: 'empty_directory' });
					continue;
				}
				if (!lstatSync(targetAbs).isDirectory()) {
					report.conflicts.push({ path: candidate.target, reason: 'target_collision' });
					continue;
				}
				let needsRepair = false;
				let targetMain = '';
				let targetMainAbs = '';
				if (candidate.type !== 'diary') {
					const mainFile = candidate.main_file as string;
					targetMain = relocatedPath(candidate.source, candidate.target, mainFile);
					targetMainAbs = join(options.vaultRoot, targetMain);
					const node = checkMainNode(targetMainAbs);
					if (node === 'missing') {
						report.conflicts.push({ path: targetMain, reason: 'main_file_missing' });
						continue;
					}
					if (node === 'symlink') {
						report.conflicts.push({ path: targetMain, reason: 'target_is_symlink' });
						continue;
					}
					let content: string;
					try {
						content = readFileSync(targetMainAbs, 'utf8');
					} catch (error) {
						report.conflicts.push({
							path: targetMain,
							reason: `read_failed:${(error as Error).message}`,
						});
						continue;
					}
					const issue = validateMainFile(candidate, targetMain, content, options.archiveDate);
					if (issue) {
						report.conflicts.push(issue);
						continue;
					}
					needsRepair = parseFrontmatter(content).archived === undefined;
				}
				pendingResumes.push({ candidate, sourceAbs, targetMain, targetMainAbs, needsRepair });
				continue;
			}
		}
		let needsArchived = false;
		if (targetExists && !sourceStat.isDirectory()) {
			report.conflicts.push({ path: candidate.target, reason: 'target_collision' });
			continue;
		}
		if (candidate.type !== 'diary') {
			const mainFile = candidate.main_file;
			if (!mainFile) {
				// 结构校验已保证存在；此处仅用于类型收窄
				continue;
			}
			const targetMain = relocatedPath(candidate.source, candidate.target, mainFile);
			const sourceMainAbs = join(options.vaultRoot, mainFile);
			const targetMainAbs = join(options.vaultRoot, targetMain);
			const mainPath = existsSync(sourceMainAbs)
				? mainFile
				: existsSync(targetMainAbs)
					? targetMain
					: null;
			if (!mainPath) {
				report.conflicts.push({ path: mainFile, reason: 'main_file_missing' });
				continue;
			}
			const mainAbs = join(options.vaultRoot, mainPath);
			const mainNode = checkMainNode(mainAbs);
			if (mainNode === 'missing') {
				report.conflicts.push({ path: mainPath, reason: 'main_file_missing' });
				continue;
			}
			if (mainNode === 'symlink') {
				report.conflicts.push({ path: mainPath, reason: 'target_is_symlink' });
				continue;
			}
			let content: string;
			try {
				content = readFileSync(mainAbs, 'utf8');
			} catch (error) {
				report.conflicts.push({
					path: mainPath,
					reason: `read_failed:${(error as Error).message}`,
				});
				continue;
			}
			const issue = validateMainFile(candidate, mainPath, content, options.archiveDate);
			if (issue) {
				report.conflicts.push(issue);
				continue;
			}
			needsArchived = parseFrontmatter(content).archived === undefined;
		}
		if (targetExists) {
			if (!sourceStat.isDirectory() || !lstatSync(targetAbs).isDirectory()) {
				report.conflicts.push({ path: candidate.target, reason: 'target_collision' });
				continue;
			}
			let targetFiles: string[];
			try {
				targetFiles = collectFiles(targetAbs);
			} catch (error) {
				report.conflicts.push({
					path: candidate.target,
					reason: `target_scan_failed:${(error as Error).message}`,
				});
				continue;
			}
			const targetMain = candidate.main_file
				? relocatedPath(candidate.source, candidate.target, candidate.main_file)
				: null;
			if (
				targetFiles.length > 0 &&
				(!targetMain || !existsSync(join(options.vaultRoot, targetMain)))
			) {
				report.conflicts.push({ path: candidate.target, reason: 'target_collision' });
				continue;
			}
			let sourceFiles: string[];
			try {
				sourceFiles = collectFiles(sourceAbs);
			} catch (error) {
				report.conflicts.push({
					path: candidate.source,
					reason: `source_scan_failed:${(error as Error).message}`,
				});
				continue;
			}
			const collision = sourceFiles.find((file) => existsSync(join(targetAbs, file)));
			if (collision) {
				report.conflicts.push({
					path: `${candidate.target}/${collision}`,
					reason: 'partial_file_collision',
				});
				continue;
			}
		}
		prepared.push({
			candidate,
			sourceAbs,
			targetAbs,
			isDirectory: sourceStat.isDirectory(),
			needsArchived,
		});
	}

	if (report.conflicts.length > 0) return report;

	// 2.5 续跑候选：全部预检通过后统一执行清理与元数据补写；dry-run 只列计划，不产生副作用
	if (report.dryRun) {
		for (const resume of pendingResumes) {
			if (resume.needsRepair) report.updated.push(resume.targetMain);
			report.skipped.push({ path: resume.candidate.source, reason: 'already_moved' });
		}
	} else {
		for (const resume of pendingResumes) {
			try {
				removeEmptyDirs(resume.sourceAbs);
			} catch (error) {
				report.failed.push({
					path: resume.candidate.source,
					reason: `cleanup_failed:${(error as Error).message}`,
				});
				// 仅当源树确认仅剩空目录时清理失败不阻断；无法确认或有残留则保持失败
				if (!isEmptyTreeExceptDirs(resume.sourceAbs)) continue;
			}
			if (resume.needsRepair) {
				repairs.push({ target: resume.targetMain, targetAbs: resume.targetMainAbs });
			}
			report.skipped.push({ path: resume.candidate.source, reason: 'already_moved' });
		}
	}

	// 3. 创建目标父目录（obsidian move 要求目标父目录已存在）；dry-run 不产生任何副作用，跳过
	if (!report.dryRun) {
		const mkdirFailed = new Set<PreparedCandidate>();
		for (const item of prepared) {
			try {
				if (item.isDirectory) {
					mkdirSync(item.targetAbs, { recursive: true });
				} else {
					mkdirSync(dirname(item.targetAbs), { recursive: true });
				}
			} catch (error) {
				report.failed.push({
					path: item.candidate.target,
					reason: `target_dir_create_failed:${(error as Error).message}`,
				});
				mkdirFailed.add(item);
			}
		}
		if (mkdirFailed.size > 0) {
			prepared = prepared.filter((item) => !mkdirFailed.has(item));
		}
	}

	// 4. 移动
	const move = options.moveRunner ?? defaultMoveRunner(options.vaultRoot);
	const movedSources = new Set<string>();
	for (const item of prepared) {
		const ok = item.isDirectory ? moveDirectory(item, move, report) : moveFile(item, move, report);
		if (ok) movedSources.add(item.candidate.source);
	}

	// 5. 主文件写 archived（仅非 diary，且移动成功的候选）
	for (const item of prepared) {
		if (item.candidate.type === 'diary' || !movedSources.has(item.candidate.source)) continue;
		const mainFile = item.candidate.main_file;
		if (!mainFile) continue;
		const targetMain = relocatedPath(item.candidate.source, item.candidate.target, mainFile);
		if (report.dryRun) {
			// 以预检期判定的 needsArchived 报告预计更新，与正式执行语义一致
			if (item.needsArchived) report.updated.push(targetMain);
			continue;
		}
		if (
			writeArchived(join(options.vaultRoot, targetMain), options.archiveDate, report) === 'changed'
		) {
			report.updated.push(targetMain);
		}
	}
	for (const repair of repairs) {
		if (writeArchived(repair.targetAbs, options.archiveDate, report) === 'changed') {
			report.updated.push(repair.target);
		}
	}

	return report;
}
