import { existsSync, mkdirSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { isMap, isSeq, parseDocument } from 'yaml';
import type { Document, YAMLMap, YAMLSeq } from 'yaml';
import { dim, green, log } from './ui.js';

interface McpServerEntry {
	command: string;
	args: string[];
}

export type MergeMode = 'replace' | 'merge-missing';

export interface AntigravityRuntimeOptions {
	/** 覆盖解析出的 Node 可执行文件路径（供测试使用）。 */
	execPath?: string;
	/** 覆盖解析出的 lifeos CLI 入口路径（供测试使用）。 */
	cliEntry?: string;
	/** 覆盖入口文件存在性检查（供测试使用）。 */
	exists?: (path: string) => boolean;
}

export interface RegisterMcpOptions {
	/** DeepSeek Harness home（$DSH_HOME 优先，默认 ~/.dsh），用于覆盖 DSH 注册目标目录。 */
	dshHome?: string;
	/** 覆盖 Antigravity 运行时绝对路径解析参数（供测试使用）。 */
	antigravityRuntime?: AntigravityRuntimeOptions;
}

function defaultLifeosCliEntry(): string {
	return resolve(dirname(fileURLToPath(import.meta.url)), '..', '..', '..', 'bin', 'lifeos.js');
}

function isEphemeralCliPath(filePath: string): boolean {
	return filePath.split(/[\\/]+/).includes('_npx');
}

/**
 * 为 Antigravity（桌面端 2.0 / IDE 与 agy CLI）解析项目级插件 MCP 启动命令。
 * 优先使用运行时绝对路径（process.execPath + bin/lifeos.js），避免 macOS GUI 受限 PATH 触发 ENOENT；
 * 当处于 npx 临时缓存目录或入口不可用时，安全回退为裸命令 `lifeos`。
 */
export function resolveAntigravityMcpEntry(
	vaultRoot: string,
	runtime: AntigravityRuntimeOptions = {},
): McpServerEntry {
	const execPath = runtime.execPath ?? process.execPath;
	const cliEntry = runtime.cliEntry ?? defaultLifeosCliEntry();
	const checkExists = runtime.exists ?? existsSync;
	if (execPath && cliEntry && !isEphemeralCliPath(cliEntry) && checkExists(cliEntry)) {
		return {
			command: execPath,
			args: [cliEntry, '--vault-root', vaultRoot],
		};
	}
	return {
		command: 'lifeos',
		args: ['--vault-root', vaultRoot],
	};
}

/** DSH 的 cordis.patch.yml 中 LifeOS MCP 插件条目 id。 */
const DSH_MCP_ENTRY_ID = 'mcp-lifeos';
/** DSH 的 MCP 桥接插件包名。 */
const DSH_MCP_PLUGIN_NAME = '@deepseek-ai/dsh-mcp-client';

function buildDshEntry(vaultRoot: string): Record<string, unknown> {
	return {
		id: DSH_MCP_ENTRY_ID,
		name: DSH_MCP_PLUGIN_NAME,
		config: {
			serverName: 'lifeos',
			transport: 'stdio',
			command: 'lifeos',
			args: ['--vault-root', vaultRoot],
		},
	};
}

/**
 * 解析 DeepSeek Harness home：与 DSH 的 dsh-home-paths 解析规则一致，
 * 显式配置优先，其次 $DSH_HOME（空白视为未设置），默认 ~/.dsh。
 */
function resolveDshHome(configured: string | undefined): string {
	const fromEnv = process.env.DSH_HOME;
	return resolve(
		configured ??
			(fromEnv !== undefined && fromEnv.trim().length > 0 ? fromEnv : join(homedir(), '.dsh')),
	);
}

export async function registerMcp(
	vaultRoot: string,
	mode: MergeMode = 'replace',
	options: RegisterMcpOptions = {},
): Promise<void> {
	const entry: McpServerEntry = {
		command: 'lifeos',
		args: ['--vault-root', vaultRoot],
	};

	const registered: string[] = [];

	// Claude Code — project-level .mcp.json
	const claudeCodePath = join(vaultRoot, '.mcp.json');
	mergeJsonConfig(claudeCodePath, 'mcpServers', 'lifeos', { ...entry }, mode);
	registered.push(`Claude Code → ${dim(claudeCodePath)}`);

	// Codex — project-level .codex/config.toml
	const codexPath = join(vaultRoot, '.codex', 'config.toml');
	mergeCodexToml(codexPath, 'lifeos', entry, mode);
	registered.push(`Codex → ${dim(codexPath)}`);

	// OpenCode — project-level opencode.json
	const opencodePath = join(vaultRoot, 'opencode.json');
	mergeJsonConfig(
		opencodePath,
		'mcp',
		'lifeos',
		{
			type: 'local',
			command: [entry.command, ...entry.args],
		},
		mode,
	);
	registered.push(`OpenCode → ${dim(opencodePath)}`);

	// Antigravity — project-level plugin .agents/plugins/lifeos/ (Desktop 2.0 / IDE + agy CLI)
	const antigravityPluginDir = join(vaultRoot, '.agents', 'plugins', 'lifeos');
	const antigravityManifestPath = join(antigravityPluginDir, 'plugin.json');
	const antigravityMcpPath = join(antigravityPluginDir, 'mcp_config.json');
	const antigravityEntry = resolveAntigravityMcpEntry(vaultRoot, options.antigravityRuntime);
	ensureAntigravityPluginManifest(antigravityManifestPath, mode);
	mergeJsonConfig(antigravityMcpPath, 'mcpServers', 'lifeos', { ...antigravityEntry }, mode);
	cleanupLegacyAntigravityConfig(join(vaultRoot, '.agents', 'mcp_config.json'));
	registered.push(`Antigravity → ${dim(antigravityPluginDir)}`);

	// DSH（DeepSeek Harness）— home 级 cordis.patch.yml，对所有 profile 生效
	const dshHome = resolveDshHome(options.dshHome);
	const dshPatchPath = join(dshHome, 'cordis.patch.yml');
	mergeDshPatch(dshPatchPath, vaultRoot, mode);
	registered.push(`DSH → ${dim(dshPatchPath)}`);

	for (const r of registered) {
		log(green('✔'), r);
	}
}

/**
 * 把 LifeOS MCP 插件条目合并进 DSH 的 home 级 cordis.patch.yml。
 * DSH 不读取 Claude Code 格式的 .mcp.json，MCP 服务器必须声明为
 * `@deepseek-ai/dsh-mcp-client` 插件实例；home 级 patch 对所有 profile
 * （web/headless 等）生效。DSH home 不存在时也强制创建，以便后续安装
 * DSH 后开箱即用。
 */
function mergeDshPatch(filePath: string, vaultRoot: string, mode: MergeMode): void {
	let doc: Document;
	if (existsSync(filePath)) {
		let parsed: Document;
		try {
			parsed = parseDocument(readFileSync(filePath, 'utf-8'));
		} catch {
			throw new Error(
				`Existing DSH patch configuration cannot be parsed; refusing to overwrite: ${filePath}`,
			);
		}
		if (parsed.errors.length > 0) {
			throw new Error(
				`Existing DSH patch configuration cannot be parsed; refusing to overwrite: ${filePath}`,
			);
		}
		doc = parsed;
	} else {
		doc = parseDocument('');
		doc.commentBefore =
			' DeepSeek Harness user-level patch: maintained automatically by lifeos init/upgrade and applied to all profiles.';
	}
	const root = doc.contents;
	if (root !== null && !isSeq(root)) {
		throw new Error(`Existing DSH patch configuration root must be an array: ${filePath}`);
	}
	if (root === null) doc.contents = doc.createNode([]);
	const seq = doc.contents as YAMLSeq;

	// 复用第一个 insert 条目，避免多次升级堆积重复的 insert 层
	let insertEntry = seq.items.find((item) => isMap(item) && item.has('insert')) as
		| YAMLMap
		| undefined;
	if (insertEntry === undefined) {
		insertEntry = doc.createNode({ insert: [] }) as YAMLMap;
		seq.add(insertEntry);
	}
	const insertSeq = insertEntry.get('insert') as YAMLSeq;
	const existingIndex = insertSeq.items.findIndex(
		(item) => isMap(item) && item.get('id') === DSH_MCP_ENTRY_ID,
	);
	if (existingIndex === -1) {
		insertSeq.add(doc.createNode(buildDshEntry(vaultRoot)));
	} else if (mode === 'replace') {
		const existing = insertSeq.items[existingIndex] as YAMLMap;
		existing.set('name', DSH_MCP_PLUGIN_NAME);
		existing.set('config', doc.createNode(buildDshEntry(vaultRoot).config));
	}

	mkdirSync(dirname(filePath), { recursive: true });
	writeFileSync(filePath, doc.toString());
}

function ensureAntigravityPluginManifest(filePath: string, mode: MergeMode): void {
	let manifest: Record<string, unknown> = {};
	if (existsSync(filePath)) {
		let parsed: unknown;
		try {
			parsed = JSON.parse(readFileSync(filePath, 'utf-8'));
		} catch {
			throw new Error(
				`Existing JSON configuration cannot be parsed; refusing to overwrite: ${filePath}`,
			);
		}
		if (!isRecord(parsed))
			throw new Error(`Existing JSON configuration root must be an object: ${filePath}`);
		manifest = parsed;
	} else {
		mkdirSync(dirname(filePath), { recursive: true });
	}
	if (mode === 'replace' || typeof manifest.name !== 'string' || manifest.name.trim() === '') {
		manifest.name = 'lifeos';
	}
	writeFileSync(filePath, `${JSON.stringify(manifest, null, 2)}\n`);
}

/**
 * 安全迁移清理旧版 `.agents/mcp_config.json` 中的 `lifeos` 条目：
 * - 若文件不存在或非合法 JSON 对象，直接跳过并保留原文；
 * - 若包含其他 MCP Server 或顶层配置，只移除 `mcpServers.lifeos`；
 * - 仅当移除后 `mcpServers` 为空且无其他顶层字段时删除旧文件。
 */
function cleanupLegacyAntigravityConfig(filePath: string): void {
	if (!existsSync(filePath)) return;
	let parsed: unknown;
	try {
		parsed = JSON.parse(readFileSync(filePath, 'utf-8'));
	} catch {
		return;
	}
	if (!isRecord(parsed)) return;
	const servers = parsed.mcpServers;
	if (!isRecord(servers) || !Object.prototype.hasOwnProperty.call(servers, 'lifeos')) return;

	const remainingServers = Object.fromEntries(
		Object.entries(servers).filter(([key]) => key !== 'lifeos'),
	);
	const otherTopKeys = Object.keys(parsed).filter((key) => key !== 'mcpServers');
	if (Object.keys(remainingServers).length === 0 && otherTopKeys.length === 0) {
		unlinkSync(filePath);
		return;
	}
	const updated: Record<string, unknown> = { ...parsed, mcpServers: remainingServers };
	writeFileSync(filePath, `${JSON.stringify(updated, null, 2)}\n`);
}

function mergeJsonConfig(
	filePath: string,
	sectionKey: string,
	serverName: string,
	entry: Record<string, unknown>,
	mode: MergeMode,
): void {
	let config: Record<string, unknown> = {};
	if (existsSync(filePath)) {
		let parsed: unknown;
		try {
			parsed = JSON.parse(readFileSync(filePath, 'utf-8'));
		} catch {
			throw new Error(
				`Existing JSON configuration cannot be parsed; refusing to overwrite: ${filePath}`,
			);
		}
		if (!isRecord(parsed))
			throw new Error(`Existing JSON configuration root must be an object: ${filePath}`);
		config = parsed;
	} else {
		mkdirSync(dirname(filePath), { recursive: true });
	}
	if (config[sectionKey] === undefined) config[sectionKey] = {};
	const section = config[sectionKey];
	if (!isRecord(section)) {
		throw new Error(
			`The ${sectionKey} section in the existing JSON configuration must be an object: ${filePath}`,
		);
	}
	const existingEntry = section[serverName];
	section[serverName] =
		mode === 'merge-missing' && isRecord(existingEntry)
			? mergeMissing(existingEntry, entry)
			: entry;
	writeFileSync(filePath, `${JSON.stringify(config, null, 2)}\n`);
}

function mergeCodexToml(
	filePath: string,
	serverName: string,
	entry: McpServerEntry,
	mode: MergeMode,
): void {
	let existing = '';
	if (existsSync(filePath)) {
		existing = readFileSync(filePath, 'utf-8');
	} else {
		mkdirSync(dirname(filePath), { recursive: true });
	}

	const sectionHeader = `[mcp_servers.${serverName}]`;
	const range = findTomlSection(existing, sectionHeader);

	if (range === null) {
		const content = existing.trim()
			? `${existing.trim()}\n\n${buildTomlSection(serverName, entry)}`
			: buildTomlSection(serverName, entry);
		writeFileSync(filePath, content);
		return;
	}

	if (mode === 'replace') {
		const content = replaceTomlSection(
			existing,
			range,
			buildTomlSection(serverName, entry).trimEnd(),
		);
		writeFileSync(filePath, ensureTrailingNewline(content));
		return;
	}

	const lines = existing.slice(range.start, range.end).trimEnd().split('\n');
	const header = lines[0];
	const body = lines.slice(1);

	if (!body.some((line) => /^\s*command\s*=/.test(line))) {
		body.unshift(`command = "${entry.command}"`);
	}
	if (!body.some((line) => /^\s*args\s*=/.test(line))) {
		const commandIndex = body.findIndex((line) => /^\s*command\s*=/.test(line));
		const argsLine = `args = [${entry.args.map((arg) => `"${arg}"`).join(', ')}]`;
		if (commandIndex === -1) {
			body.push(argsLine);
		} else {
			body.splice(commandIndex + 1, 0, argsLine);
		}
	}

	const mergedSection = [header, ...body].join('\n');
	const content = replaceTomlSection(existing, range, mergedSection);
	writeFileSync(filePath, ensureTrailingNewline(content));
}

function buildTomlSection(serverName: string, entry: McpServerEntry): string {
	const argsStr = entry.args.map((arg) => `"${arg}"`).join(', ');
	return `[mcp_servers.${serverName}]\ncommand = "${entry.command}"\nargs = [${argsStr}]\n`;
}

function findTomlSection(
	content: string,
	sectionHeader: string,
): { start: number; end: number } | null {
	const headers: Array<{ header: string; start: number }> = [];
	let offset = 0;
	let multiline: '"""' | "'''" | null = null;
	for (const line of content.split(/(?<=\n)/)) {
		const withoutNewline = line.replace(/[\r\n]+$/, '');
		const delimiter: '"""' | "'''" | null = multiline ?? multilineDelimiter(withoutNewline);
		if (multiline) {
			if (delimiter && delimiterOccurrences(withoutNewline, delimiter) % 2 === 1) {
				multiline = null;
			}
			offset += line.length;
			continue;
		}
		if (delimiter && delimiterOccurrences(withoutNewline, delimiter) % 2 === 1) {
			multiline = delimiter;
			offset += line.length;
			continue;
		}

		const trimmed = withoutNewline.trim();
		if (trimmed && !trimmed.startsWith('#') && trimmed.startsWith('[')) {
			const match = trimmed.match(/^(\[[^\]\r\n]+\]|\[\[[^\]\r\n]+\]\])\s*(?:#.*)?$/);
			if (!match?.[1])
				throw new Error(
					'Existing Codex TOML contains a table header that cannot be located safely',
				);
			headers.push({ header: match[1], start: offset });
		}
		offset += line.length;
	}
	if (multiline) throw new Error('Existing Codex TOML contains an unterminated multiline string');

	const matches = headers.filter((header) => header.header === sectionHeader);
	if (matches.length > 1)
		throw new Error(`Existing Codex TOML defines ${sectionHeader} more than once`);
	const target = matches[0];
	if (!target) return null;
	const next = headers.find((header) => header.start > target.start);
	return { start: target.start, end: next?.start ?? content.length };
}

function multilineDelimiter(line: string): '"""' | "'''" | null {
	const basic = line.indexOf('"""');
	const literal = line.indexOf("'''");
	if (basic === -1 && literal === -1) return null;
	if (basic === -1) return "'''";
	if (literal === -1) return '"""';
	return basic < literal ? '"""' : "'''";
}

function delimiterOccurrences(line: string, delimiter: '"""' | "'''"): number {
	let count = 0;
	let offset = 0;
	while (true) {
		const next = line.indexOf(delimiter, offset);
		if (next === -1) return count;
		count += 1;
		offset = next + delimiter.length;
	}
}

function replaceTomlSection(
	content: string,
	range: { start: number; end: number },
	section: string,
): string {
	const suffix = content.slice(range.end);
	const normalizedSection = suffix.length > 0 && !section.endsWith('\n') ? `${section}\n` : section;
	return `${content.slice(0, range.start)}${normalizedSection}${suffix}`;
}

function ensureTrailingNewline(content: string): string {
	return content.endsWith('\n') ? content : `${content}\n`;
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function mergeMissing(
	existing: Record<string, unknown>,
	incoming: Record<string, unknown>,
): Record<string, unknown> {
	const merged: Record<string, unknown> = { ...existing };
	for (const [key, value] of Object.entries(incoming)) {
		if (merged[key] === undefined) {
			merged[key] = value;
			continue;
		}
		if (isRecord(merged[key]) && isRecord(value)) {
			merged[key] = mergeMissing(merged[key] as Record<string, unknown>, value);
		}
	}
	return merged;
}
