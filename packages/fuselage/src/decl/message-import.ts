// Typed helpers for `sys_integration.import_start`, `sys_integration.classifier`,
// conversation handles, and `sys_message.files` attachments. Guest- and browser-safe.
import { DateTime, Effect, Option, Result, Schema } from 'effect';
import type { Eff, MessageKey } from './ctx.ts';
import type { Refusal } from './errors/refusal.ts';
import { Instant, type Id } from './values.ts';

/** An ISO timestamp carrying an explicit UTC `Z` or numeric offset so its instant is unambiguous. */
const Zoned = Schema.String.check(
	Schema.isPattern(/(?:Z|[+-]\d{2}:?\d{2})$/i),
	Schema.makeFilter((raw) => Option.isSome(DateTime.make(raw)) || 'Invalid zoned timestamp')
);

/**
 * Decoded schema for `sys_integration.import_start`:
 * - `{ kind: 'all' }` admits full history;
 * - `{ kind: 'since', at }` admits messages whose `source_at >= at`;
 * - `{ kind: 'native', selectedAt }` admits messages arriving at or after `selectedAt`.
 */
export const ImportStartSchema = Schema.Union([
	Schema.Struct({ kind: Schema.Literal('all') }),
	Schema.Struct({ kind: Schema.Literal('since'), at: Zoned }),
	Schema.Struct({ kind: Schema.Literal('native'), selectedAt: Zoned })
]);
/** A decoded `sys_integration.import_start` boundary. */
export type ImportStart = typeof ImportStartSchema.Type;

/**
 * Decoded schema for `sys_integration.classifier` matching the protocol classifier configuration:
 * `{ enabled: boolean, guidance?: string }`.
 */
export const ClassifierConfigSchema = Schema.Struct({
	/** Whether captured messages flow through automatic buffering, classification, and processing. */
	enabled: Schema.Boolean,
	/** Optional guidance steering what to keep or ignore during classification. */
	guidance: Schema.optionalKey(Schema.String)
});
/** A decoded `sys_integration.classifier` configuration. */
export type ClassifierConfig = typeof ClassifierConfigSchema.Type;

const NullableImportStart = Schema.NullOr(ImportStartSchema);

/**
 * Decodes a raw `sys_integration.import_start` JSON value into a `Result`.
 * `null` and `undefined` decode as `Result.succeed(null)` (unbounded); malformed values return `Result.fail`.
 */
export const parse_import_start = (
	value: unknown
): Result.Result<ImportStart | null, Schema.SchemaError> =>
	Schema.decodeUnknownResult(NullableImportStart)(value ?? null);

/**
 * Decodes a raw `sys_integration.classifier` JSON value into an `Option`:
 * - `Option.some(null)` when absent (`null` or `undefined`);
 * - `Option.some(config)` when a valid `ClassifierConfig`;
 * - `Option.none()` when the value has an unexpected type or shape (never silently coerced to `null`).
 */
export const parse_classifier = (value: unknown): Option.Option<ClassifierConfig | null> =>
	value === null || value === undefined
		? Option.some(null)
		: Schema.decodeUnknownOption(ClassifierConfigSchema)(value);

/** Minimal account slice (`sys_integration`) checked by `message_import_allows` and `message_import_where`. */
export type MessageImportAccount = {
	/** The `sys_integration` account id. */
	readonly id: Id<'sys_integration'>;
	/** The raw `sys_integration.import_start` JSON column value. */
	readonly import_start: unknown;
};

/** Minimal timestamp slice on a `sys_message` row checked by `message_import_allows`. */
export type MessageImportSource = {
	/** Original provider timestamp (`sys_message.source_at`), or `null` when unknown. */
	readonly source_at: string | null;
	/** Ingestion timestamp (`sys_message.created_at`). */
	readonly created_at: string;
};

/** Optional refusal configuration for `message_import_allows` and `message_import_where`. */
export type MessageImportOptions = {
	/** Catalogue message key passed to `ctx.refuse` when `import_start` is malformed (default `'errors.invalid_import_start'`). */
	readonly refuse_key?: MessageKey;
};

/** Context slice carrying `refuse` (satisfied by `AutomationCtx`, `WriteCtx`, `PolicyCtx`, and `SyncCtx`). */
export interface MessageImportCtx {
	/** Refuses the current invocation with a catalogue message key. */
	refuse(message: string): Eff<never, Refusal>;
}

/** One per-account filter clause over `sys_message` columns (`integration`, optional `created_at` or `source_at` bound). */
export type MessageImportClause = {
	/** Matches messages belonging to this integration account. */
	readonly integration: { readonly eq: Id<'sys_integration'> };
	/** Present when `import_start` is `{ kind: 'native', selectedAt }`. */
	readonly created_at?: { readonly gte: Instant };
	/** Present when `import_start` is `{ kind: 'since', at }`. */
	readonly source_at?: { readonly gte: Instant };
};

/**
 * A `sys_message` (or `source_message` relation layer) `where` filter matching messages admitted by
 * each account's `import_start` boundary. Returns `{ integration: { in: [] } }` when `accounts` is empty.
 */
export type MessageImportWhere =
	| { readonly integration: { readonly in: readonly [] } }
	| { readonly or: readonly MessageImportClause[] };

const DEFAULT_INVALID_IMPORT_START = 'errors.invalid_import_start';

const decodeStartOrRefuse = (
	value: unknown,
	ctx: MessageImportCtx,
	options?: MessageImportOptions
): Effect.Effect<ImportStart | null, Refusal> => {
	const parsed = parse_import_start(value);
	return Result.isSuccess(parsed)
		? Effect.succeed(parsed.success)
		: ctx.refuse(options?.refuse_key ?? DEFAULT_INVALID_IMPORT_START);
};

const parseUtcMillis = (raw: string): Option.Option<number> =>
	Option.map(DateTime.make(raw), DateTime.toEpochMillis);

const canonicalInstant = (raw: string): Option.Option<Instant> =>
	Option.map(DateTime.make(raw), (dt) => Instant.unsafe(DateTime.formatIso(dt)));

/**
 * Checks whether a single `sys_message` (`source`) falls within `account.import_start`.
 * Refuses via `ctx.refuse` if `account.import_start` is malformed.
 */
export const message_import_allows = Effect.fnUntraced(function* (
	account: MessageImportAccount,
	source: MessageImportSource,
	ctx: MessageImportCtx,
	options?: MessageImportOptions
): Effect.fn.Return<boolean, Refusal> {
	const start = yield* decodeStartOrRefuse(account.import_start, ctx, options);
	if (start === null || start.kind === 'all') return true;
	if (start.kind === 'native') {
		const created = parseUtcMillis(source.created_at);
		const selected = parseUtcMillis(start.selectedAt);
		if (Option.isNone(created) || Option.isNone(selected)) return false;
		return created.value >= selected.value;
	}
	if (source.source_at === null) return false;
	const occurred = parseUtcMillis(source.source_at);
	const since = parseUtcMillis(start.at);
	if (Option.isNone(occurred) || Option.isNone(since)) return false;
	return occurred.value >= since.value;
});

/**
 * Builds a `sys_message` (or `source_message` layer) `where` predicate covering all `accounts` according
 * to each account's `import_start` boundary. Refuses via `ctx.refuse` if any account has a malformed `import_start`.
 */
export const message_import_where = Effect.fnUntraced(function* (
	accounts: readonly MessageImportAccount[],
	ctx: MessageImportCtx,
	options?: MessageImportOptions
): Effect.fn.Return<MessageImportWhere, Refusal> {
	const clauses: MessageImportClause[] = [];
	for (const account of accounts) {
		const start = yield* decodeStartOrRefuse(account.import_start, ctx, options);
		if (start?.kind === 'native') {
			const at = canonicalInstant(start.selectedAt);
			if (Option.isNone(at))
				return yield* ctx.refuse(options?.refuse_key ?? DEFAULT_INVALID_IMPORT_START);
			clauses.push({
				integration: { eq: account.id },
				created_at: { gte: at.value }
			});
		} else if (start?.kind === 'since') {
			const at = canonicalInstant(start.at);
			if (Option.isNone(at))
				return yield* ctx.refuse(options?.refuse_key ?? DEFAULT_INVALID_IMPORT_START);
			clauses.push({
				integration: { eq: account.id },
				source_at: { gte: at.value }
			});
		} else {
			clauses.push({ integration: { eq: account.id } });
		}
	}
	return clauses.length === 0 ? { integration: { in: [] } } : { or: clauses };
});

/**
 * Normalizes a conversation handle into a comparable lowercase key:
 * - `slack:U012AB` → `'slack:u012ab'`
 * - `discord:@1234` → `'discord:1234'`
 * - `telegram:@Avery`, `telegram:avery`, `@Avery` → `'@avery'`
 * - `Avery <AVERY@Example.test>` → `'avery@example.test'`
 * - `whatsapp:+65 8123 4501`, `6581234501@s.whatsapp.net`, `6581234501:14@s.whatsapp.net` → `'6581234501'`
 * Returns `null` for group/LID JIDs (`@g.us`, `@lid`) or values that cannot be matched.
 */
export function handle_key(handle: string): string | null {
	const trimmed = handle.trim();
	if (trimmed === '') return null;
	const platform = trimmed.match(/^(slack|discord):\s*@?(\S+)$/i);
	if (platform !== null) {
		const kind = platform[1];
		const id = platform[2];
		if (kind !== undefined && id !== undefined)
			return `${kind.toLowerCase()}:${id.toLowerCase()}`;
	}
	const telegram = trimmed.match(/^(?:telegram:\s*@?|@)([^\s@]+)$/i)?.[1];
	if (telegram !== undefined) return `@${telegram.toLowerCase()}`;
	const lowered = trimmed.toLowerCase();
	if (lowered.endsWith('@lid') || lowered.endsWith('@g.us')) return null;
	const mail = trimmed.match(/[^\s<>"]+@[^\s<>"]+\.[^\s<>"]+/)?.[0];
	if (mail !== undefined && !mail.toLowerCase().endsWith('.whatsapp.net')) return mail.toLowerCase();
	const digits = trimmed
		.replace(/^whatsapp:/i, '')
		.replace(/[:@].*$/, '')
		.replace(/\D/g, '');
	return digits.length >= 6 ? digits : null;
}

const DEFAULT_MAX_FILE_BYTES = 20 * 1024 * 1024;

const StoredAttachmentSchema = Schema.Struct({
	id: Schema.String.check(Schema.isMinLength(1)),
	name: Schema.String,
	mime: Schema.String.check(Schema.isMinLength(1)),
	bytes: Schema.Number.check(Schema.isFinite(), Schema.isGreaterThanOrEqualTo(0))
});

/** A stored attachment reference extracted from `sys_message.files`. */
export type MessageAttachment = {
	/** Stored file id (`sys_file.id`). */
	readonly id: string;
	/** Attachment filename. */
	readonly name: string;
	/** Attachment MIME type. */
	readonly mime: string;
};

/** Options for `files_of`. */
export type FilesOfOptions = {
	/** Maximum allowed attachment byte size (default 20 MiB). */
	readonly max_bytes?: number;
};

/**
 * Safely extracts stored attachment references (`{ id, name, mime }`) from a raw `sys_message.files` JSON array,
 * skipping entries lacking stored file metadata or exceeding `max_bytes` (default 20 MiB).
 */
export function files_of(raw: unknown, options?: FilesOfOptions): readonly MessageAttachment[] {
	if (!Array.isArray(raw)) return [];
	const max = options?.max_bytes ?? DEFAULT_MAX_FILE_BYTES;
	const out: MessageAttachment[] = [];
	for (const entry of raw) {
		const decoded = Schema.decodeUnknownOption(StoredAttachmentSchema)(entry);
		if (Option.isSome(decoded) && decoded.value.bytes <= max) {
			const { id, name, mime } = decoded.value;
			out.push({ id, name, mime });
		}
	}
	return out;
}
