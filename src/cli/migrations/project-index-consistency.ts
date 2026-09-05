import { lstatSync } from 'node:fs';
import { extname, isAbsolute, join, win32 } from 'node:path';
import type Database from 'better-sqlite3';
import type { VaultConfig } from '../../config.js';
import { assertSchemaV5 } from '../../db/schema.js';
import { assertVaultPathSafe } from '../../utils/safe-path.js';
import { deleteScanStateRows } from '../../utils/scan-state.js';
import { indexFiles, recomputeAllBacklinks } from '../../utils/vault-indexer.js';
import type { ScopeMapProject } from './v4-scope-map.js';

interface CatalogProjectFile {
	id: string;
	filePath: string;
}

interface PreparedProjectCatalog {
	projectFiles: CatalogProjectFile[];
	directoryPaths: string[];
}

export interface ProjectCatalogIndexResult {
	reindexed: number;
	projectFiles: string[];
	directoryPaths: string[];
	removedStaleProjectPaths: string[];
}

function portableCatalogPath(rawPath: string, projectId: string): string {
	if (rawPath !== rawPath.trim() || !rawPath || rawPath.includes('\0')) {
		throw new Error(`Project ${projectId} has an invalid catalog path: ${JSON.stringify(rawPath)}`);
	}
	const portable = rawPath.replaceAll('\\', '/');
	if (
		isAbsolute(rawPath) ||
		win32.isAbsolute(rawPath) ||
		portable.startsWith('/') ||
		portable.split('/').some((component) => !component || component === '.' || component === '..')
	) {
		throw new Error(
			`Project ${projectId} catalog path must be a safe Vault-relative path: ${rawPath}`,
		);
	}
	return portable;
}

function prepareCatalog(
	vaultRoot: string,
	config: VaultConfig,
	catalog: readonly ScopeMapProject[],
): PreparedProjectCatalog {
	const projectPrefix = config.dirPrefix('projects').replaceAll('\\', '/');
	const ids = new Set<string>();
	const owners = new Map<string, string>();
	const projectFiles: CatalogProjectFile[] = [];
	const directoryPaths = new Set<string>();

	for (const project of catalog) {
		const id = project.id;
		if (!id || id !== id.trim())
			throw new Error('Project catalog contains an empty id or an id with surrounding whitespace');
		if (ids.has(id)) throw new Error(`Duplicate id in project catalog: ${id}`);
		ids.add(id);

		const paths = project.paths ?? [];
		const ownFiles: string[] = [];
		const ownPaths = new Set<string>();
		for (const rawPath of paths) {
			const path = portableCatalogPath(rawPath, id);
			if (ownPaths.has(path))
				throw new Error(`Project ${id} has a duplicate catalog path: ${path}`);
			ownPaths.add(path);
			if (!path.startsWith(projectPrefix)) {
				throw new Error(`Project ${id} catalog path is outside the projects directory: ${path}`);
			}

			const safePath = assertVaultPathSafe(vaultRoot, join(vaultRoot, path));
			let stat: ReturnType<typeof lstatSync>;
			try {
				stat = lstatSync(safePath);
			} catch (error) {
				if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
					throw new Error(`Project ${id} catalog path does not exist: ${path}`);
				}
				throw error;
			}
			if (stat.isSymbolicLink())
				throw new Error(`Project ${id} catalog path is a symbolic link: ${path}`);
			if (stat.isDirectory()) {
				directoryPaths.add(path);
				continue;
			}
			if (!stat.isFile() || extname(path).toLowerCase() !== '.md') {
				throw new Error(`Project ${id} main file must be a regular Markdown file: ${path}`);
			}
			ownFiles.push(path);
		}

		if (ownFiles.length !== 1) {
			throw new Error(`Project ${id} must declare exactly one main file; found ${ownFiles.length}`);
		}
		const filePath = ownFiles[0] as string;
		const owner = owners.get(filePath);
		if (owner)
			throw new Error(
				`Project main file is shared by multiple projects: ${filePath} (${owner}, ${id})`,
			);
		owners.set(filePath, id);
		projectFiles.push({ id, filePath });
	}

	return {
		projectFiles: projectFiles.sort((a, b) => a.filePath.localeCompare(b.filePath)),
		directoryPaths: [...directoryPaths].sort((a, b) => a.localeCompare(b)),
	};
}

function assertCatalogIndex(
	db: Database.Database,
	projectFiles: readonly CatalogProjectFile[],
	directoryPaths: readonly string[],
): void {
	const rowsByPath = db.prepare(
		'SELECT file_path, type, entity_id FROM vault_index WHERE file_path = ?',
	);
	const rowsById = db.prepare(
		'SELECT file_path, type, entity_id FROM vault_index WHERE entity_id = ? ORDER BY file_path',
	);
	for (const project of projectFiles) {
		const pathRows = rowsByPath.all(project.filePath) as Array<{
			file_path: string;
			type: string | null;
			entity_id: string | null;
		}>;
		if (pathRows.length !== 1) {
			throw new Error(
				`Project main file must have exactly one row in vault_index: ${project.filePath} (found ${pathRows.length})`,
			);
		}
		const row = pathRows[0];
		if (row?.type !== 'project') {
			throw new Error(`Project main file index type is not project: ${project.filePath}`);
		}
		if (row.entity_id !== project.id) {
			throw new Error(
				`Project main file index id does not match the plan: ${project.filePath} (planned ${project.id}, actual ${row.entity_id ?? 'null'})`,
			);
		}

		const idRows = rowsById.all(project.id) as Array<{
			file_path: string;
			type: string | null;
			entity_id: string | null;
		}>;
		if (idRows.length !== 1 || idRows[0]?.file_path !== project.filePath) {
			const paths = idRows.map((item) => item.file_path).join(', ') || 'none';
			throw new Error(`Project entity_id is not unique: ${project.id} (indexed paths: ${paths})`);
		}
	}

	for (const directoryPath of directoryPaths) {
		const rows = rowsByPath.all(directoryPath) as unknown[];
		if (rows.length > 0) {
			throw new Error(
				`Project directory must not be written to vault_index as a file: ${directoryPath}`,
			);
		}
	}

	const expectedPaths = projectFiles
		.map((project) => project.filePath)
		.sort((a, b) => a.localeCompare(b));
	const actualPaths = (
		db
			.prepare("SELECT file_path FROM vault_index WHERE type = 'project' ORDER BY file_path")
			.all() as Array<{ file_path: string }>
	)
		.map((row) => row.file_path)
		.sort((a, b) => a.localeCompare(b));
	if (JSON.stringify(actualPaths) !== JSON.stringify(expectedPaths)) {
		throw new Error(
			`The active project closure in vault_index does not match the current catalog: expected ${expectedPaths.join(', ') || 'none'}; actual ${actualPaths.join(', ') || 'none'}`,
		);
	}
}

function removeStaleProjectRows(
	db: Database.Database,
	projectFiles: readonly CatalogProjectFile[],
): string[] {
	const currentPaths = new Set(projectFiles.map((project) => project.filePath));
	const indexedPaths = db
		.prepare("SELECT file_path FROM vault_index WHERE type = 'project' ORDER BY file_path")
		.all() as Array<{ file_path: string }>;
	const stalePaths = indexedPaths
		.map((row) => row.file_path)
		.filter((path) => !currentPaths.has(path))
		.sort((a, b) => a.localeCompare(b));
	if (stalePaths.length === 0) return [];
	const remove = db.prepare('DELETE FROM vault_index WHERE file_path = ?');
	for (const path of stalePaths) remove.run(path);
	deleteScanStateRows(db, stalePaths);
	return stalePaths;
}

/**
 * 在升级事务内强制重建全部项目主文件索引，并校验 catalog 与 V4 vault_index 一致。
 *
 * 调用方可以已经开启事务；better-sqlite3 会将这里及 indexFiles 的嵌套事务转换为
 * savepoint，因此任何断言失败都会回滚本函数的 scan_state 删除和索引写入。
 */
export function reindexAndAssertProjectCatalog(
	db: Database.Database,
	vaultRoot: string,
	config: VaultConfig,
	catalog: readonly ScopeMapProject[],
): ProjectCatalogIndexResult {
	assertSchemaV5(db);
	const prepared = prepareCatalog(vaultRoot, config, catalog);
	const projectPaths = prepared.projectFiles.map((project) => project.filePath);
	const reindex = db.transaction((): ProjectCatalogIndexResult => {
		const removedStaleProjectPaths = removeStaleProjectRows(db, prepared.projectFiles);
		deleteScanStateRows(db, projectPaths);
		const result = indexFiles(db, vaultRoot, projectPaths, config);
		const failed = result.results.filter((item) => item.status !== 'indexed');
		if (failed.length > 0) {
			throw new Error(
				`Forced reindexing failed for project main files: ${failed
					.map(
						(item) => `${item.filePath} (${item.status}${item.reason ? `: ${item.reason}` : ''})`,
					)
					.join(', ')}`,
			);
		}
		if (removedStaleProjectPaths.length > 0) recomputeAllBacklinks(db);
		assertCatalogIndex(db, prepared.projectFiles, prepared.directoryPaths);
		return {
			reindexed: result.results.length,
			projectFiles: [...projectPaths],
			directoryPaths: [...prepared.directoryPaths],
			removedStaleProjectPaths,
		};
	});
	return reindex();
}

/** 严格保证每条 active project scope 都指向当前 catalog 中仍存在且已正确索引的主文件。 */
export function assertProjectMemoryScopesResolveToCatalog(
	db: Database.Database,
	vaultRoot: string,
	config: VaultConfig,
	catalog: readonly ScopeMapProject[],
): void {
	assertSchemaV5(db);
	const prepared = prepareCatalog(vaultRoot, config, catalog);
	const currentProjects = new Map(
		prepared.projectFiles.map((project) => [project.id, project.filePath]),
	);
	const projectScopes = db
		.prepare(
			`SELECT slot_key, scope_key
			 FROM memory_items
			 WHERE scope_type = 'project' AND status = 'active'
			 ORDER BY slot_key, scope_key`,
		)
		.all() as Array<{ slot_key: string; scope_key: string }>;
	const indexedById = db.prepare(
		"SELECT file_path FROM vault_index WHERE type = 'project' AND entity_id = ? ORDER BY file_path",
	);
	const unresolved: string[] = [];
	for (const scope of projectScopes) {
		const expectedPath = currentProjects.get(scope.scope_key);
		if (!expectedPath) {
			unresolved.push(
				`${scope.slot_key}→${scope.scope_key} (not present in the current project catalog)`,
			);
			continue;
		}
		const rows = indexedById.all(scope.scope_key) as Array<{ file_path: string }>;
		if (rows.length !== 1 || rows[0]?.file_path !== expectedPath) {
			unresolved.push(
				`${scope.slot_key}→${scope.scope_key} (current project main file index is inconsistent)`,
			);
		}
	}
	if (unresolved.length > 0) {
		throw new Error(`Unresolved project scopes remain after upgrade: ${unresolved.join(', ')}`);
	}
}
