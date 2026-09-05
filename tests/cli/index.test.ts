import { afterEach, describe, expect, test, vi } from 'vitest';
import { run } from '../../src/cli/index.js';

describe('CLI language', () => {
	afterEach(() => {
		vi.restoreAllMocks();
	});

	test('help output is consistently English', async () => {
		const output: string[] = [];
		vi.spyOn(console, 'log').mockImplementation((value?: unknown) => {
			output.push(String(value ?? ''));
		});

		await run(['help']);

		const help = output.join('\n');
		expect(help).toContain(
			'Upgrade assets, configuration, project identities, and database atomically',
		);
		expect(help).toContain('Candidate manifest JSON file');
		expect(help).not.toMatch(/[\u3400-\u9fff]/u);
	});
});
