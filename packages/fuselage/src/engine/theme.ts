// Runtime workspace visual theme stored in `sys_config` under `'theme'`, cached in memory with instant
// local invalidation via `db.configWrites()` and 5 s cross-process TTL so SSR and shell boot add ~0 ms overhead.
import { Effect, Option, Schema } from 'effect';
import {
	normalizeWorkspaceTheme,
	theme_css,
	WorkspaceThemeData,
	type WorkspaceThemeDataType
} from '../decl/theme.ts';
import { remembered } from './db/held.ts';
import type { TenantDbShape } from './db/tenant-db.ts';
import type { EngineError } from './errors.ts';
import { clearThemeSql, saveThemeSql, themeSql } from './theme.sql.ts';

export const THEME_KEY = 'theme';

/** Stored workspace theme from `sys_config`, or `null` when using Fuselage's defaults. */
export const workspaceTheme = (
	db: Pick<TenantDbShape, 'one'>
): Effect.Effect<WorkspaceThemeDataType | null, EngineError> =>
	db.one(Schema.Struct({ value: Schema.fromJsonString(WorkspaceThemeData) }), themeSql()).pipe(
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

/** Cached workspace theme and precompiled CSS, refreshed at once on any local `sys_config` write and within 5 s across processes. */
export const cachedWorkspaceTheme = remembered(
	(db: Pick<TenantDbShape, 'one' | 'configWrites'>) => db.configWrites(),
	(db) =>
		Effect.map(workspaceTheme(db), (theme): CachedWorkspaceTheme => ({
			theme,
			css: theme_css(theme)
		}))
);

/** Saves or clears (`null`/default) the runtime workspace theme in `sys_config`. */
export const saveWorkspaceTheme = Effect.fn('Theme.save')(function* (
	db: Pick<TenantDbShape, 'write'>,
	theme: WorkspaceThemeDataType | null
): Effect.fn.Return<WorkspaceThemeDataType | null, EngineError> {
	const normalized = normalizeWorkspaceTheme(theme);
	if (normalized === null) {
		yield* db.write(clearThemeSql());
		return null;
	}
	yield* db.write(saveThemeSql(JSON.stringify(normalized)));
	return normalized;
});
