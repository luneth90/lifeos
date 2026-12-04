import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
	registerMcp,
	resolveAntigravityMcpEntry,
} from '../../../src/cli/utils/mcp-register.js';

describe('registerMcp 配置保全', () => {
	const temporaryRoots: string[] = [];

	function makeRoot(): string {
		const root = mkdtempSync(join(tmpdir(), 'lifeos-mcp-register-'));
		temporaryRoots.push(root);
		return root;
	}

	afterEach(() => {
		for (const root of temporaryRoots.splice(0)) rmSync(root, { recursive: true, force: true });
	});

	it('现有 .mcp.json 无法解析时拒绝覆盖并保留原文', async () => {
		const root = makeRoot();
		const path = join(root, '.mcp.json');
		const malformed = '{"mcpServers":\n';
		writeFileSync(path, malformed, 'utf-8');

		await expect(
			registerMcp(root, 'replace', { dshHome: join(root, '.absent-dsh') }),
		).rejects.toThrow(/cannot be parsed; refusing to overwrite/);

		expect(readFileSync(path, 'utf-8')).toBe(malformed);
		expect(existsSync(join(root, '.codex', 'config.toml'))).toBe(false);
	});

	it('现有 JSON 根节点或目标 section 不是对象时拒绝覆盖', async () => {
		const rootWithArray = makeRoot();
		const arrayPath = join(rootWithArray, '.mcp.json');
		writeFileSync(arrayPath, '[1, 2, 3]\n', 'utf-8');
		await expect(
			registerMcp(rootWithArray, 'replace', { dshHome: join(rootWithArray, '.absent-dsh') }),
		).rejects.toThrow(/root must be an object/);
		expect(readFileSync(arrayPath, 'utf-8')).toBe('[1, 2, 3]\n');

		const rootWithInvalidSection = makeRoot();
		const sectionPath = join(rootWithInvalidSection, '.mcp.json');
		const original = '{"sentinel":true,"mcpServers":[]}\n';
		writeFileSync(sectionPath, original, 'utf-8');
		await expect(
			registerMcp(rootWithInvalidSection, 'replace', {
				dshHome: join(rootWithInvalidSection, '.absent-dsh'),
			}),
		).rejects.toThrow(/mcpServers.*must be an object/);
		expect(readFileSync(sectionPath, 'utf-8')).toBe(original);
	});

	it('TOML 中注释和多行字符串里的同名文本不会被当成目标 section', async () => {
		const root = makeRoot();
		const path = join(root, '.codex', 'config.toml');
		mkdirSync(join(root, '.codex'));
		const original = `# [mcp_servers.lifeos]
description = """
[mcp_servers.lifeos]
"""

[mcp_servers.other]
command = "other"
`;
		writeFileSync(path, original, 'utf-8');

		await registerMcp(root, 'replace', { dshHome: join(root, '.absent-dsh') });

		const updated = readFileSync(path, 'utf-8');
		expect(updated).toContain(original.trim());
		expect(updated.match(/^\[mcp_servers\.lifeos\]$/gm)).toHaveLength(2);
		expect(updated).toContain('command = "lifeos"');
	});

	it('重复目标 section 或畸形 table header 时拒绝改写 TOML', async () => {
		const duplicateRoot = makeRoot();
		const duplicatePath = join(duplicateRoot, '.codex', 'config.toml');
		mkdirSync(join(duplicateRoot, '.codex'));
		const duplicate = `[mcp_servers.lifeos]
command = "one"

[mcp_servers.lifeos]
command = "two"
`;
		writeFileSync(duplicatePath, duplicate, 'utf-8');
		await expect(
			registerMcp(duplicateRoot, 'replace', { dshHome: join(duplicateRoot, '.absent-dsh') }),
		).rejects.toThrow(/defines .* more than once/);
		expect(readFileSync(duplicatePath, 'utf-8')).toBe(duplicate);

		const malformedRoot = makeRoot();
		const malformedPath = join(malformedRoot, '.codex', 'config.toml');
		mkdirSync(join(malformedRoot, '.codex'));
		const malformed = '[mcp_servers.other\ncommand = "other"\n';
		writeFileSync(malformedPath, malformed, 'utf-8');
		await expect(
			registerMcp(malformedRoot, 'replace', { dshHome: join(malformedRoot, '.absent-dsh') }),
		).rejects.toThrow(/cannot be located safely/);
		expect(readFileSync(malformedPath, 'utf-8')).toBe(malformed);
	});

	it('自动生成 Antigravity 插件配置（.agents/plugins/lifeos/）且不生成旧路径', async () => {
		const root = makeRoot();
		await registerMcp(root, 'replace', { dshHome: join(root, '.absent-dsh') });

		const manifestPath = join(root, '.agents', 'plugins', 'lifeos', 'plugin.json');
		const mcpPath = join(root, '.agents', 'plugins', 'lifeos', 'mcp_config.json');
		expect(existsSync(manifestPath)).toBe(true);
		expect(existsSync(mcpPath)).toBe(true);
		expect(existsSync(join(root, '.agents', 'mcp_config.json'))).toBe(false);

		expect(JSON.parse(readFileSync(manifestPath, 'utf-8'))).toEqual({ name: 'lifeos' });
		expect(JSON.parse(readFileSync(mcpPath, 'utf-8'))).toEqual({
			mcpServers: {
				lifeos: resolveAntigravityMcpEntry(root),
			},
		});
	});

	it('Antigravity 运行时路径解析：正常安装使用绝对路径，_npx 或入口缺失时回退裸命令', () => {
		const root = '/tmp/my-notes';
		expect(
			resolveAntigravityMcpEntry(root, {
				execPath: '/custom/node/bin/node',
				cliEntry: '/custom/node/lib/node_modules/lifeos/bin/lifeos.js',
				exists: () => true,
			}),
		).toEqual({
			command: '/custom/node/bin/node',
			args: ['/custom/node/lib/node_modules/lifeos/bin/lifeos.js', '--vault-root', root],
		});

		expect(
			resolveAntigravityMcpEntry(root, {
				execPath: '/custom/node/bin/node',
				cliEntry: '/Users/alice/.npm/_npx/12345/node_modules/lifeos/bin/lifeos.js',
				exists: () => true,
			}),
		).toEqual({
			command: 'lifeos',
			args: ['--vault-root', root],
		});

		expect(
			resolveAntigravityMcpEntry(root, {
				execPath: '/custom/node/bin/node',
				cliEntry: '/missing/bin/lifeos.js',
				exists: () => false,
			}),
		).toEqual({
			command: 'lifeos',
			args: ['--vault-root', root],
		});
	});

	it('合并 Antigravity 插件配置时保留现有字段和其他 MCP Server', async () => {
		const root = makeRoot();
		const pluginDir = join(root, '.agents', 'plugins', 'lifeos');
		const manifestPath = join(pluginDir, 'plugin.json');
		const mcpPath = join(pluginDir, 'mcp_config.json');
		mkdirSync(pluginDir, { recursive: true });
		writeFileSync(
			manifestPath,
			`${JSON.stringify({ name: 'custom-lifeos', description: 'keep me' }, null, 2)}\n`,
			'utf-8',
		);
		writeFileSync(
			mcpPath,
			`${JSON.stringify(
				{
					projectSetting: 'keep',
					mcpServers: {
						other: { command: 'other' },
						lifeos: { command: 'legacy-lifeos', disabled: true },
					},
				},
				null,
				2,
			)}\n`,
			'utf-8',
		);

		await registerMcp(root, 'replace', { dshHome: join(root, '.absent-dsh') });

		expect(JSON.parse(readFileSync(manifestPath, 'utf-8'))).toEqual({
			name: 'lifeos',
			description: 'keep me',
		});
		expect(JSON.parse(readFileSync(mcpPath, 'utf-8'))).toEqual({
			projectSetting: 'keep',
			mcpServers: {
				other: { command: 'other' },
				lifeos: resolveAntigravityMcpEntry(root),
			},
		});
	});

	it('迁移旧 .agents/mcp_config.json：仅含 lifeos 时删除，含其他配置时仅移除 lifeos', async () => {
		const onlyLifeosRoot = makeRoot();
		const onlyLifeosLegacy = join(onlyLifeosRoot, '.agents', 'mcp_config.json');
		mkdirSync(dirname(onlyLifeosLegacy), { recursive: true });
		writeFileSync(
			onlyLifeosLegacy,
			`${JSON.stringify({ mcpServers: { lifeos: { command: 'lifeos' } } }, null, 2)}\n`,
			'utf-8',
		);

		await registerMcp(onlyLifeosRoot, 'replace', {
			dshHome: join(onlyLifeosRoot, '.absent-dsh'),
		});
		expect(existsSync(onlyLifeosLegacy)).toBe(false);

		const mixedRoot = makeRoot();
		const mixedLegacy = join(mixedRoot, '.agents', 'mcp_config.json');
		mkdirSync(dirname(mixedLegacy), { recursive: true });
		writeFileSync(
			mixedLegacy,
			`${JSON.stringify(
				{
					projectSetting: 'keep',
					mcpServers: {
						other: { command: 'other' },
						lifeos: { command: 'lifeos' },
					},
				},
				null,
				2,
			)}\n`,
			'utf-8',
		);

		await registerMcp(mixedRoot, 'replace', { dshHome: join(mixedRoot, '.absent-dsh') });
		expect(existsSync(mixedLegacy)).toBe(true);
		expect(JSON.parse(readFileSync(mixedLegacy, 'utf-8'))).toEqual({
			projectSetting: 'keep',
			mcpServers: {
				other: { command: 'other' },
			},
		});

		const brokenRoot = makeRoot();
		const brokenLegacy = join(brokenRoot, '.agents', 'mcp_config.json');
		mkdirSync(dirname(brokenLegacy), { recursive: true });
		const brokenRaw = '{"mcpServers":\n';
		writeFileSync(brokenLegacy, brokenRaw, 'utf-8');

		await registerMcp(brokenRoot, 'replace', { dshHome: join(brokenRoot, '.absent-dsh') });
		expect(readFileSync(brokenLegacy, 'utf-8')).toBe(brokenRaw);
	});
});
