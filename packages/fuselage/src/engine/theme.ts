// Runtime workspace visual theme stored in `sys_config` under `'theme'`, cached in memory with instant
// local invalidation via `db.configWrites()` and 5 s cross-process TTL so SSR and shell boot add ~0 ms overhead.
import { Effect, Exit, Option, Schema } from 'effect';
import {
	normalizeWorkspaceTheme,
	theme_css,
	WorkspaceThemeData,
	type WorkspaceThemeDataType
} from '../decl/theme.ts';
import { sql } from './db/sql.ts';
import type { TenantDbShape } from './db/tenant-db.ts';
import type { EngineError } from './errors.ts';

export const THEME_KEY = 'theme';

/** Stored workspace theme from `sys_config`, or `null` when using Fuselage's defaults. */
export const workspaceTheme = (
	db: Pick<TenantDbShape, 'one'>
): Effect.Effect<WorkspaceThemeDataType | null, EngineError> =>
	db
		.one(
			Schema.Struct({ value: Schema.fromJsonString(WorkspaceThemeData) }),
			sql(`SELECT value FROM sys_config WHERE key = '${THEME_KEY}'`)
		)
		.pipe(
			Effect.map(
				Option.match({
					onNone: () => null,
					onSome: ({ value }) => normalizeWorkspaceTheme(value)
				})
			)
		);

export type CachedWorkspaceTheme = {
	readonly theme: WorkspaceThemeDataType | null;
	readonly css: string;
};

type ThemeReadDb = Pick<TenantDbShape, 'one' | 'configWrites'>;
const THEME_CACHE_MS = 5_000;
type StampedTheme = CachedWorkspaceTheme & { readonly stamp: number };
const rememberedThemes = new WeakMap<
	ThemeReadDb,
	readonly [read: Effect.Effect<StampedTheme, EngineError>, forget: Effect.Effect<void>]
>();

const readStampedTheme = (db: ThemeReadDb) =>
	Effect.suspend(() => {
		const stamp = db.configWrites();
		return Effect.map(workspaceTheme(db), (theme): StampedTheme => ({
			theme,
			css: theme_css(theme),
			stamp
		}));
	});

/** Cached workspace theme and precompiled CSS, refreshed immediately on any local `sys_config` write and within 5 s across processes. */
export const cachedWorkspaceTheme = Effect.fn('Theme.cached')(function* (
	db: ThemeReadDb
): Effect.fn.Return<CachedWorkspaceTheme, EngineError> {
	const memo =
		rememberedThemes.get(db) ??
		(yield* Effect.cachedInvalidateWithTTL(readStampedTheme(db), (exit) =>
			Exit.isSuccess(exit) ? THEME_CACHE_MS : 0
		));
	rememberedThemes.set(db, memo);
	const [read, forget] = memo;
	const held = yield* read;
	if (held.stamp === db.configWrites()) return { theme: held.theme, css: held.css };
	yield* forget;
	const fresh = yield* read;
	return { theme: fresh.theme, css: fresh.css };
});

/** Saves or clears (`null`/default) the runtime workspace theme in `sys_config`. */
export const saveWorkspaceTheme = Effect.fn('Theme.save')(function* (
	db: Pick<TenantDbShape, 'write'>,
	theme: WorkspaceThemeDataType | null
): Effect.fn.Return<WorkspaceThemeDataType | null, EngineError> {
	const normalized = normalizeWorkspaceTheme(theme);
	if (normalized === null) {
		yield* db.write(sql(`DELETE FROM sys_config WHERE key = '${THEME_KEY}'`));
		return null;
	}
	yield* db.write(
		sql(
			`INSERT INTO sys_config (key, value) VALUES ('${THEME_KEY}', $1) ON CONFLICT (key) DO UPDATE SET value = excluded.value`,
			JSON.stringify(normalized)
		)
	);
	return normalized;
});
