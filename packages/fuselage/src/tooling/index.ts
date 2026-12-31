// `@norbital-ai/fuselage/tooling`: the internals fuselage-cli (the compiler, the `fuselage` command and the test kit) builds on beside
// Fuselage's public entries. First-party tooling only: no workspace or host imports it, and nothing here is a stable API.
import * as uiZh from '@norbital-ai/ui/i18n-zh';
import { use_framework_zh } from '../shell/i18n.ts';
import * as shellZh from '../shell/i18n-zh.ts';
export { BUILTIN_FIELDS } from '../decl/builtin-fields.ts';
export {
	LAYOUT_HELP,
	NAME,
	NON_MANIFEST_ROLES,
	ROLES,
	ROLE_NAMES,
	file_re,
	match_dir,
	role_at
} from '../decl/layout.ts';
export { layer_models } from '../decl/model.ts';
export { split_model } from '../decl/model-data.ts';
export {
	DRIVERS,
	allows_personal,
	allows_workspace,
	driver_of
} from '../decl/runtime/integration.ts';
export { with_syncs } from '../decl/runtime/sync.ts';
export { literal } from './literal.ts';
export { parse_rate } from '../engine/access/rate.ts';
export { compile_authority, narrowerThan } from '../engine/access/authority.ts';
export { catalog_of, toPred } from '../engine/access/pred.ts';
export { storedRowSql } from '../engine/db/stored.ts';
export { judging } from '../engine/query/eval.ts';
export { readOptions } from '../engine/query/reader.ts';
export { named as named_read } from '../protocol/reads.ts';
export { PRELUDE } from '../engine/guest/prelude.ts';
export { type LoadedManifest } from '../engine/manifest.ts';
export { parse_cron } from '../engine/runs/cron.ts';
export { boot_triggers, writerOf } from '../engine/runs/queue.ts';
export { CommitAnswer, compileCommit, type Commit } from '../engine/write/commit.ts';
export {
	compileTimers,
	parseGrainSeconds,
	parseOffset,
	parsePeriod,
	resolveAtField,
	resolveZoneSpec
} from '../engine/runs/timers.ts';
export { is_zone } from '../decl/zones.ts';
export { engineObjects } from '../engine/schema/engine.ts';
export { history_schema_objects } from '../engine/schema/history.ts';
export { migration_lines, read_migration_sources } from '../engine/schema/migrations.ts';
export { fingerprint, schema_slice, type SchemaSlice } from '../engine/schema/plan.ts';
export {
	CONFIG_SEED,
	IDENTITY,
	SYNC_SEED,
	decode_identity,
	drain,
	memory_source
} from '../engine/write/pack.ts';
export { pack_asset_loader } from '../engine/artifact/read.ts';
export { call, serve_release } from '../node/host.ts';
export { node_ports } from '../node/ports.ts';
export { FieldsSchema } from '../protocol/public-page.ts';
export { from_store } from '../protocol/errors.ts';
export { response_error } from '../protocol/http.ts';
export { page_chunk_key, route, type ShellManifest } from '../shell/nav.ts';
export { preboot_script } from '../page/preboot.ts';
export { framework_keys, is_native_locale } from '../shell/i18n.ts';
// tooling reads every framework message (the compiler's message checks), Chinese included
use_framework_zh(shellZh, uiZh);
export { SYSTEM } from '../system/index.ts';
export { KitInvalid, RunsFailed, TestEngine, test_engine } from './test-engine.ts';

export { theme_css } from '../decl/theme.ts';
