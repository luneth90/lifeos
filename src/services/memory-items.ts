import type Database from 'better-sqlite3';
import type {
	ArchiveMemoryItemInput,
	ExpireMemoryItemsResult,
	ListMemoryItemsInput,
	MemoryEventMetadata,
	MemoryItemEventType,
	MemoryItemRow,
	MemoryScope,
	ReclassifyMemoryItemInput,
	RestoreMemoryItemInput,
	ScopedMemoryItem,
	UpsertMemoryItemInput,
	UpsertMemoryItemResult,
} from '../types.js';
import {
	MEMORY_ENFORCEMENTS,
	MEMORY_ITEM_KINDS,
	MEMORY_ITEM_STATUSES,
	MEMORY_SCOPE_TYPES,
	MEMORY_SOURCES,
} from '../types.js';
import { assertGlobalHardItemSafety, assertGlobalHardSafety } from './global-hard-safety.js';

const MEMORY_COLUMNS = `
	item_id, slot_key, content, item_kind, scope_type, scope_key, priority,
	enforcement, source, related_files, manual_flag, status, created_at,
	updated_at, expires_at, archived_at, archive_reason
`;
const SLOT_KEY_PATTERN = /^[a-z]+:[a-z0-9_.-]+$/;

export class MemoryItemValidationError extends Error {
	constructor(message: string) {
		super(message);
		this.name = 'MemoryItemValidationError';
	}
}

export class MemoryItemNotFoundError extends Error {
	constructor(itemId: number) {
		super(`Memory item not found: ${itemId}`);
		this.name = 'MemoryItemNotFoundError';
	}
}

export class MemoryItemConflictError extends Error {
	constructor(message: string) {
		super(message);
		this.name = 'MemoryItemConflictError';
	}
}

function validateItemId(itemId: number): void {
	if (!Number.isInteger(itemId) || itemId <= 0) {
		throw new MemoryItemValidationError('itemId must be a positive integer');
	}
}

function normalizeTimestamp(value: string, field: string): string {
	const timestamp = Date.parse(value);
	if (!value.trim() || !Number.isFinite(timestamp)) {
		throw new MemoryItemValidationError(`${field} must be a valid timestamp`);
	}
	return new Date(timestamp).toISOString();
}

function validateSlotKey(slotKey: string): void {
	if (!SLOT_KEY_PATTERN.test(slotKey)) {
		throw new MemoryItemValidationError(
			'slotKey must match <category>:<topic> and contain only lowercase ASCII letters, digits, dots, underscores, and hyphens',
		);
	}
}

function validateScope(scope: MemoryScope): void {
	if (!MEMORY_SCOPE_TYPES.includes(scope.type)) {
		throw new MemoryItemValidationError(`Invalid scope type: ${scope.type}`);
	}
	if (scope.key !== scope.key.trim()) {
		throw new MemoryItemValidationError(
			'Scope key must not contain leading or trailing whitespace',
		);
	}
	if (scope.type === 'global' ? scope.key !== '' : scope.key === '') {
		throw new MemoryItemValidationError(
			'Global scope key must be empty and all other scope keys must be non-empty',
		);
	}
}

const TEMPORARY_FILE_TYPES = ['plan', 'draft'];

// 拦截逻辑：严禁为临时计划/草稿文件写入持久 rule/decision/fact/profile 记忆。
// file scope key 经 resolveMemoryScopes 规范化为 entity_id || file_path，两种形式都查；
// 命中 vault_index 且 type 为 plan/draft 即拒绝，查不到记录时不拦截。
export function assertNotTemporaryFileScope(db: Database.Database, scope: MemoryScope): void {
	if (scope.type !== 'file') return;
	const row = db
		.prepare('SELECT type FROM vault_index WHERE file_path = ? OR entity_id = ?')
		.get(scope.key, scope.key) as { type: string } | undefined;
	if (row && TEMPORARY_FILE_TYPES.includes(row.type)) {
		throw new MemoryItemValidationError(
			`[Memory Policy Violation] Persistent memory cannot be written for temporary plan or draft files (${scope.key}). Keep interim decisions in the Markdown body.`,
		);
	}
}

function parseRelatedFiles(value: string): string[] {
	try {
		const parsed: unknown = JSON.parse(value);
		if (!Array.isArray(parsed) || parsed.some((item) => typeof item !== 'string')) {
			throw new Error('invalid');
		}
		return parsed;
	} catch {
		throw new MemoryItemValidationError(
			'related_files in the database is not a valid string array',
		);
	}
}

function rowToItem(row: MemoryItemRow): ScopedMemoryItem {
	return {
		itemId: row.item_id,
		slotKey: row.slot_key,
		content: row.content,
		itemKind: row.item_kind,
		scope: { type: row.scope_type, key: row.scope_key },
		priority: row.priority,
		enforcement: row.enforcement,
		source: row.source,
		relatedFiles: parseRelatedFiles(row.related_files),
		manualFlag: row.manual_flag !== 0,
		status: row.status,
		createdAt: row.created_at,
		updatedAt: row.updated_at,
		expiresAt: row.expires_at,
		archivedAt: row.archived_at,
		archiveReason: row.archive_reason,
	};
}

interface EventContext {
	actor: string;
	correlationId: string;
	reason: string | null;
}

function eventContext(
	metadata: MemoryEventMetadata,
	eventType: MemoryItemEventType,
	itemId: number,
	occurredAt: string,
): EventContext {
	const actor = metadata.actor?.trim() || 'service:memory-items';
	const correlationId =
		metadata.correlationId?.trim() || `${actor}:${eventType}:${itemId}:${occurredAt}`;
	const reason = metadata.reason === undefined ? null : metadata.reason.trim();
	if (metadata.actor !== undefined && !metadata.actor.trim()) {
		throw new MemoryItemValidationError('actor must not be empty');
	}
	if (metadata.correlationId !== undefined && !metadata.correlationId.trim()) {
		throw new MemoryItemValidationError('correlationId must not be empty');
	}
	if (metadata.reason !== undefined && !reason) {
		throw new MemoryItemValidationError('Event reason must not be empty');
	}
	return { actor, correlationId, reason };
}

function appendMemoryItemEvent(
	db: Database.Database,
	input: {
		eventType: Exclude<MemoryItemEventType, 'baseline_snapshot'>;
		before: ScopedMemoryItem | null;
		after: ScopedMemoryItem;
		occurredAt: string;
		metadata: MemoryEventMetadata;
	},
): void {
	const context = eventContext(
		input.metadata,
		input.eventType,
		input.after.itemId,
		input.occurredAt,
	);
	db.prepare(`
		INSERT INTO memory_item_events(
			item_id, event_type, before_json, after_json, reason, actor,
			occurred_at, contract_version, correlation_id
		) VALUES (?, ?, ?, ?, ?, ?, ?, 2, ?)
	`).run(
		input.after.itemId,
		input.eventType,
		input.before === null ? null : JSON.stringify(input.before),
		JSON.stringify(input.after),
		context.reason,
		context.actor,
		input.occurredAt,
		context.correlationId,
	);
}

function selectById(db: Database.Database, itemId: number): MemoryItemRow | undefined {
	return db.prepare(`SELECT ${MEMORY_COLUMNS} FROM memory_items WHERE item_id = ?`).get(itemId) as
		| MemoryItemRow
		| undefined;
}

function requireById(db: Database.Database, itemId: number): MemoryItemRow {
	validateItemId(itemId);
	const row = selectById(db, itemId);
	if (!row) throw new MemoryItemNotFoundError(itemId);
	return row;
}

function isUniqueConstraint(error: unknown): boolean {
	return error instanceof Error && error.message.includes('UNIQUE constraint failed');
}

export function updateMemoryItemForFileMove(
	db: Database.Database,
	input: {
		itemId: number;
		scope?: MemoryScope;
		relatedFiles?: string[];
		updatedAt: string;
		actor: string;
		correlationId: string;
		reason: string;
	},
): ScopedMemoryItem | null {
	if (!db.inTransaction) {
		throw new MemoryItemValidationError(
			'File-move projection and event must be updated in the same transaction',
		);
	}
	const updatedAt = normalizeTimestamp(input.updatedAt, 'updatedAt');
	const existing = requireById(db, input.itemId);
	const before = rowToItem(existing);
	const scope = input.scope ?? before.scope;
	const relatedFiles = input.relatedFiles ?? before.relatedFiles;
	validateScope(scope);
	assertNotTemporaryFileScope(db, scope);
	if (relatedFiles.some((file) => typeof file !== 'string' || !file.trim())) {
		throw new MemoryItemValidationError('relatedFiles must be an array of non-empty strings');
	}
	const scopeChanged = scope.type !== before.scope.type || scope.key !== before.scope.key;
	const relatedFilesChanged = JSON.stringify(relatedFiles) !== JSON.stringify(before.relatedFiles);
	if (!scopeChanged && !relatedFilesChanged) return null;

	try {
		db.prepare(`
			UPDATE memory_items SET scope_type = ?, scope_key = ?, related_files = ?, updated_at = ?
			WHERE item_id = ?
		`).run(scope.type, scope.key, JSON.stringify(relatedFiles), updatedAt, input.itemId);
	} catch (error) {
		if (isUniqueConstraint(error)) {
			throw new MemoryItemConflictError('Target composite key already exists after file move');
		}
		throw error;
	}
	const after = rowToItem(requireById(db, input.itemId));
	if (
		after.status === 'active' &&
		after.scope.type === 'global' &&
		after.itemKind === 'rule' &&
		after.enforcement === 'hard'
	) {
		assertGlobalHardSafety(db, { now: updatedAt, operation: 'write' });
	}
	appendMemoryItemEvent(db, {
		eventType: scopeChanged ? 'reclassify' : 'update',
		before,
		after,
		occurredAt: updatedAt,
		metadata: input,
	});
	return after;
}

export function upsertMemoryItem(
	db: Database.Database,
	input: UpsertMemoryItemInput,
): UpsertMemoryItemResult {
	validateSlotKey(input.slotKey);
	if (!input.content.trim()) throw new MemoryItemValidationError('content must not be empty');
	if (!MEMORY_ITEM_KINDS.includes(input.itemKind)) {
		throw new MemoryItemValidationError(`Invalid itemKind: ${input.itemKind}`);
	}
	if (input.itemKind === 'event') {
		throw new MemoryItemValidationError('event cannot be created or updated through memory_log');
	}
	validateScope(input.scope);
	assertNotTemporaryFileScope(db, input.scope);
	const priority = input.priority ?? 50;
	if (!Number.isInteger(priority) || priority < 0 || priority > 100) {
		throw new MemoryItemValidationError('priority must be an integer from 0 to 100');
	}
	const enforcement = input.enforcement ?? 'soft';
	if (!MEMORY_ENFORCEMENTS.includes(enforcement)) {
		throw new MemoryItemValidationError(`Invalid enforcement: ${enforcement}`);
	}
	const source = input.source ?? 'preference';
	if (!MEMORY_SOURCES.includes(source)) {
		throw new MemoryItemValidationError(`Invalid source: ${source}`);
	}
	const relatedFiles = input.relatedFiles ?? [];
	if (relatedFiles.some((file) => typeof file !== 'string' || !file.trim())) {
		throw new MemoryItemValidationError('relatedFiles must be an array of non-empty strings');
	}
	const expiresAt =
		input.expiresAt === null || input.expiresAt === undefined
			? null
			: normalizeTimestamp(input.expiresAt, 'expiresAt');
	const now = normalizeTimestamp(input.occurredAt ?? new Date().toISOString(), 'occurredAt');
	const writesGlobalHard =
		input.scope.type === 'global' &&
		input.itemKind === 'rule' &&
		enforcement === 'hard' &&
		(!expiresAt || expiresAt >= now);
	if (writesGlobalHard) {
		assertGlobalHardItemSafety({
			slotKey: input.slotKey,
			content: input.content,
			relatedFiles,
		});
	}

	const write = db.transaction((): UpsertMemoryItemResult => {
		const existing = db
			.prepare(`
				SELECT ${MEMORY_COLUMNS} FROM memory_items
				WHERE scope_type = ? AND scope_key = ? AND slot_key = ?
			`)
			.get(input.scope.type, input.scope.key, input.slotKey) as MemoryItemRow | undefined;
		if (existing) {
			if (existing.status !== 'active') {
				throw new MemoryItemConflictError(
					`Memory item ${existing.item_id} is ${existing.status} and must be restored through the governance interface first`,
				);
			}
			if (existing.item_kind !== input.itemKind) {
				throw new MemoryItemConflictError('itemKind changes must use reclassifyMemoryItem');
			}
			const before = rowToItem(existing);
			const finalSource =
				existing.source === 'correction' && source === 'preference' ? 'correction' : source;
			db.prepare(`
				UPDATE memory_items SET
					content = ?, priority = ?, enforcement = ?, source = ?,
					related_files = ?, updated_at = ?, expires_at = ?
				WHERE item_id = ?
			`).run(
				input.content,
				priority,
				enforcement,
				finalSource,
				JSON.stringify(relatedFiles),
				now,
				expiresAt,
				existing.item_id,
			);
			const item = rowToItem(requireById(db, existing.item_id));
			if (writesGlobalHard) assertGlobalHardSafety(db, { now, operation: 'write' });
			appendMemoryItemEvent(db, {
				eventType: 'update',
				before,
				after: item,
				occurredAt: now,
				metadata: input,
			});
			return { ...item, action: 'updated' };
		}
		const result = db
			.prepare(`
				INSERT INTO memory_items(
					slot_key, content, item_kind, scope_type, scope_key, priority,
					enforcement, source, related_files, manual_flag, status,
					created_at, updated_at, expires_at
				) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 0, 'active', ?, ?, ?)
			`)
			.run(
				input.slotKey,
				input.content,
				input.itemKind,
				input.scope.type,
				input.scope.key,
				priority,
				enforcement,
				source,
				JSON.stringify(relatedFiles),
				now,
				now,
				expiresAt,
			);
		const itemId = Number(result.lastInsertRowid);
		const item = rowToItem(requireById(db, itemId));
		if (writesGlobalHard) assertGlobalHardSafety(db, { now, operation: 'write' });
		appendMemoryItemEvent(db, {
			eventType: 'create',
			before: null,
			after: item,
			occurredAt: now,
			metadata: input,
		});
		return { ...item, action: 'created' };
	});
	return write.immediate();
}

export function getMemoryItemById(db: Database.Database, itemId: number): ScopedMemoryItem | null {
	validateItemId(itemId);
	const row = selectById(db, itemId);
	return row ? rowToItem(row) : null;
}

export function listMemoryItems(
	db: Database.Database,
	input: ListMemoryItemsInput = {},
): ScopedMemoryItem[] {
	if (input.itemKind && !MEMORY_ITEM_KINDS.includes(input.itemKind)) {
		throw new MemoryItemValidationError(`Invalid itemKind: ${input.itemKind}`);
	}
	if (input.status && !MEMORY_ITEM_STATUSES.includes(input.status)) {
		throw new MemoryItemValidationError(`Invalid status: ${input.status}`);
	}
	if (input.source && !MEMORY_SOURCES.includes(input.source)) {
		throw new MemoryItemValidationError(`Invalid source: ${input.source}`);
	}
	const conditions: string[] = [];
	const params: unknown[] = [];
	if (input.itemIds) {
		if (input.itemIds.length === 0) return [];
		for (const itemId of input.itemIds) validateItemId(itemId);
		conditions.push(`item_id IN (${input.itemIds.map(() => '?').join(', ')})`);
		params.push(...input.itemIds);
	}
	if (input.slotKey) {
		conditions.push('slot_key = ?');
		params.push(input.slotKey);
	}
	if (input.itemKind) {
		conditions.push('item_kind = ?');
		params.push(input.itemKind);
	}
	if (input.scope) {
		validateScope(input.scope);
		conditions.push('scope_type = ?', 'scope_key = ?');
		params.push(input.scope.type, input.scope.key);
	}
	if (input.status) {
		conditions.push('status = ?');
		params.push(input.status);
	}
	if (input.source) {
		conditions.push('source = ?');
		params.push(input.source);
	}
	const limit = input.limit ?? 100;
	if (!Number.isInteger(limit) || limit < 1 || limit > 10_000) {
		throw new MemoryItemValidationError('limit must be an integer from 1 to 10000');
	}
	const where = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';
	const rows = db
		.prepare(`
			SELECT ${MEMORY_COLUMNS} FROM memory_items ${where}
			ORDER BY
				CASE enforcement WHEN 'hard' THEN 0 ELSE 1 END,
				priority DESC,
				CASE source WHEN 'correction' THEN 0 ELSE 1 END,
				updated_at DESC,
				scope_type, scope_key, slot_key, item_id
			LIMIT ?
		`)
		.all(...params, limit) as MemoryItemRow[];
	return rows.map(rowToItem);
}

export function archiveMemoryItem(
	db: Database.Database,
	input: ArchiveMemoryItemInput,
): ScopedMemoryItem {
	if (!input.reason.trim()) throw new MemoryItemValidationError('Archive reason must not be empty');
	const archivedAt = normalizeTimestamp(input.archivedAt ?? new Date().toISOString(), 'archivedAt');
	const archive = db.transaction(() => {
		const existing = requireById(db, input.itemId);
		const before = rowToItem(existing);
		if (existing.status === 'archived') {
			throw new MemoryItemConflictError(`Memory item ${input.itemId} is already archived`);
		}
		db.prepare(`
			UPDATE memory_items SET status = 'archived', archived_at = ?,
			archive_reason = ?, updated_at = ? WHERE item_id = ?
		`).run(archivedAt, input.reason.trim(), archivedAt, input.itemId);
		const item = rowToItem(requireById(db, input.itemId));
		appendMemoryItemEvent(db, {
			eventType: 'archive',
			before,
			after: item,
			occurredAt: archivedAt,
			metadata: { ...input, reason: input.reason },
		});
		return item;
	});
	return archive.immediate();
}

export function forgetScopeMemoryItems(
	db: Database.Database,
	scope: MemoryScope,
	reason: string,
	metadata: Omit<MemoryEventMetadata, 'reason'> = {},
): number {
	validateScope(scope);
	if (scope.type === 'global') {
		// 安全保护：禁止一键清空全部全局行为约束（Layer 0），全局条目须逐条 item_id 归档
		throw new MemoryItemValidationError(
			'Bulk archival of global scope is forbidden; archive one item_id at a time',
		);
	}
	if (!reason.trim()) throw new MemoryItemValidationError('Archive reason must not be empty');
	const now = new Date().toISOString();
	const archive = db.transaction(() => {
		const rows = db
			.prepare(`
				SELECT ${MEMORY_COLUMNS} FROM memory_items
				WHERE scope_type = ? AND scope_key = ? AND status = 'active'
				ORDER BY item_id
			`)
			.all(scope.type, scope.key) as MemoryItemRow[];
		const update = db.prepare(`
			UPDATE memory_items
			SET status = 'archived', archived_at = ?, archive_reason = ?, updated_at = ?
			WHERE item_id = ?
		`);
		const correlationId =
			metadata.correlationId ??
			`${metadata.actor ?? 'service:memory-items'}:archive-scope:${scope.type}:${scope.key}:${now}`;
		for (const row of rows) {
			const before = rowToItem(row);
			update.run(now, reason.trim(), now, row.item_id);
			const after = rowToItem(requireById(db, row.item_id));
			appendMemoryItemEvent(db, {
				eventType: 'archive',
				before,
				after,
				occurredAt: now,
				metadata: { ...metadata, correlationId, reason },
			});
		}
		return rows.length;
	});
	return archive.immediate();
}

export function restoreMemoryItem(
	db: Database.Database,
	input: RestoreMemoryItemInput,
): ScopedMemoryItem {
	const restoredAt = normalizeTimestamp(input.restoredAt ?? new Date().toISOString(), 'restoredAt');
	const restore = db.transaction(() => {
		const existing = requireById(db, input.itemId);
		const before = rowToItem(existing);
		if (existing.status !== 'archived') {
			throw new MemoryItemConflictError(`Memory item ${input.itemId} is not archived`);
		}
		if (existing.item_kind === 'event') {
			throw new MemoryItemConflictError('event cannot be restored as active memory');
		}
		const nextStatus =
			existing.expires_at && Date.parse(existing.expires_at) < Date.parse(restoredAt)
				? 'expired'
				: 'active';
		db.prepare(`
			UPDATE memory_items SET status = ?, archived_at = NULL,
			archive_reason = NULL, updated_at = ? WHERE item_id = ?
		`).run(nextStatus, restoredAt, input.itemId);
		const item = rowToItem(requireById(db, input.itemId));
		if (
			item.status === 'active' &&
			item.scope.type === 'global' &&
			item.itemKind === 'rule' &&
			item.enforcement === 'hard'
		) {
			assertGlobalHardSafety(db, { now: restoredAt, operation: 'write' });
		}
		appendMemoryItemEvent(db, {
			eventType: 'restore',
			before,
			after: item,
			occurredAt: restoredAt,
			metadata: input,
		});
		return item;
	});
	return restore.immediate();
}

export function reclassifyMemoryItem(
	db: Database.Database,
	input: ReclassifyMemoryItemInput,
): ScopedMemoryItem {
	const updatedAt = normalizeTimestamp(input.updatedAt ?? new Date().toISOString(), 'updatedAt');
	const reclassify = db.transaction(() => {
		const existing = requireById(db, input.itemId);
		const before = rowToItem(existing);
		const scope = input.scope ?? { type: existing.scope_type, key: existing.scope_key };
		const slotKey = input.slotKey ?? existing.slot_key;
		const itemKind = input.itemKind ?? existing.item_kind;
		validateScope(scope);
		assertNotTemporaryFileScope(db, scope);
		validateSlotKey(slotKey);
		if (!MEMORY_ITEM_KINDS.includes(itemKind)) {
			throw new MemoryItemValidationError(`Invalid itemKind: ${itemKind}`);
		}
		if (itemKind === 'event' && existing.status !== 'archived') {
			throw new MemoryItemConflictError('Only archived items can be reclassified as event');
		}
		try {
			db.prepare(`
				UPDATE memory_items SET scope_type = ?, scope_key = ?, slot_key = ?,
				item_kind = ?, updated_at = ? WHERE item_id = ?
			`).run(scope.type, scope.key, slotKey, itemKind, updatedAt, input.itemId);
		} catch (error) {
			if (isUniqueConstraint(error)) {
				throw new MemoryItemConflictError('Reclassification target composite key already exists');
			}
			throw error;
		}
		const item = rowToItem(requireById(db, input.itemId));
		if (
			item.status === 'active' &&
			item.scope.type === 'global' &&
			item.itemKind === 'rule' &&
			item.enforcement === 'hard'
		) {
			assertGlobalHardSafety(db, { now: updatedAt, operation: 'write' });
		}
		appendMemoryItemEvent(db, {
			eventType: 'reclassify',
			before,
			after: item,
			occurredAt: updatedAt,
			metadata: input,
		});
		return item;
	});
	return reclassify.immediate();
}

export function expireMemoryItems(
	db: Database.Database,
	options: { now?: string; dryRun?: boolean; actor?: string; correlationId?: string } = {},
): ExpireMemoryItemsResult {
	const now = normalizeTimestamp(options.now ?? new Date().toISOString(), 'now');
	const selectCandidates = () =>
		db
			.prepare(`
			SELECT ${MEMORY_COLUMNS} FROM memory_items
			WHERE status = 'active' AND expires_at IS NOT NULL AND expires_at < ?
			ORDER BY item_id
		`)
			.all(now) as MemoryItemRow[];
	if (options.dryRun) {
		return { expired: selectCandidates().length, dryRun: true };
	}
	const expire = db.transaction(() => {
		const rows = selectCandidates();
		if (rows.length === 0) return 0;
		const update = db.prepare(
			`UPDATE memory_items SET status = 'expired', updated_at = ?
			 WHERE item_id = ? AND status = 'active'
			   AND expires_at IS NOT NULL AND expires_at < ?`,
		);
		const correlationId =
			options.correlationId ?? `${options.actor ?? 'service:memory-items'}:expire-batch:${now}`;
		let expired = 0;
		for (const row of rows) {
			const before = rowToItem(row);
			const result = update.run(now, row.item_id, now);
			if (result.changes !== 1) continue;
			const after = rowToItem(requireById(db, row.item_id));
			appendMemoryItemEvent(db, {
				eventType: 'expire',
				before,
				after,
				occurredAt: now,
				metadata: { actor: options.actor, correlationId },
			});
			expired += 1;
		}
		return expired;
	});
	return { expired: expire.immediate(), dryRun: false };
}
