import { Effect } from 'effect';
import {
	INTROSPECT,
	StoreError,
	canonical,
	check_file_with,
	literal as lit,
	lock_of,
	pending,
	physical_hash,
	read_lock,
	type MigrationFile
} from '@norbital-ai/store';
import { equal_json } from '@norbital-ai/store/kind';
import { log_spec, read_log_snapshot, type AppendOnlyLogSpec } from './spec.ts';

const invalid = (message: string) =>
	StoreError.of('migration_changed', 'admission', `append-only log: ${message}`);

/** Native definitions and effective privileges; owners normalize only when they are the executing deployment role. */
export function log_introspect(spec: AppendOnlyLogSpec): string {
	const namespace = lit(spec.namespace);
	const definitions = INTROSPECT.replaceAll('current_schema()', namespace);
	const role = (value: string) =>
		`CASE WHEN ${value}=(SELECT oid FROM pg_roles WHERE rolname=current_user) THEN 'OWNER' WHEN ${value}=0 THEN 'PUBLIC' ELSE pg_get_userbyid(${value}) END`;
	const grant = (owner: string, acl: string) =>
		`${role(owner)} || ' to ' || ${role(`${acl}.grantee`)} || ' by ' || ${role(`${acl}.grantor`)} || ' ' || ${acl}.privilege_type || ' grant ' || ${acl}.is_grantable::text`;
	return `WITH native AS (${definitions})
SELECT line FROM native
UNION ALL SELECT 'namespace ' || n.nspname || ' owner ' || ${role('n.nspowner')} FROM pg_namespace n WHERE n.nspname=${namespace}
UNION ALL SELECT 'namespace acl ' || n.nspname || ' ' || ${grant('n.nspowner', 'a')}
 FROM pg_namespace n CROSS JOIN LATERAL aclexplode(coalesce(n.nspacl,acldefault('n',n.nspowner))) a WHERE n.nspname=${namespace}
UNION ALL SELECT 'table acl ' || c.relname || ' ' || ${grant('c.relowner', 'a')}
 FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace
 CROSS JOIN LATERAL aclexplode(coalesce(c.relacl,acldefault('r',c.relowner))) a
 WHERE n.nspname=${namespace} AND c.relkind IN ('r','p','v','m','f')
UNION ALL SELECT 'column acl ' || c.relname || '.' || col.attname || ' ' || ${grant('c.relowner', 'a')}
 FROM pg_attribute col JOIN pg_class c ON c.oid=col.attrelid JOIN pg_namespace n ON n.oid=c.relnamespace
 CROSS JOIN LATERAL aclexplode(col.attacl) a WHERE n.nspname=${namespace} AND col.attnum>0 AND NOT col.attisdropped
UNION ALL SELECT 'routine acl ' || p.proname || '(' || pg_get_function_identity_arguments(p.oid) || ') ' || ${grant('p.proowner', 'a')}
 FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace
 CROSS JOIN LATERAL aclexplode(coalesce(p.proacl,acldefault('f',p.proowner))) a WHERE n.nspname=${namespace}
UNION ALL SELECT 'policy ' || c.relname || '.' || p.polname || ' ' || p.polcmd::text || ' ' || p.polpermissive::text
 || ' roles ' || (SELECT string_agg(${role('r')},',' ORDER BY ${role('r')}) FROM unnest(p.polroles) r)
 || ' using ' || coalesce(pg_get_expr(p.polqual,p.polrelid),'') || ' check ' || coalesce(pg_get_expr(p.polwithcheck,p.polrelid),'')
 FROM pg_policy p JOIN pg_class c ON c.oid=p.polrelid JOIN pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname=${namespace}
UNION ALL SELECT 'type ' || t.typname || ' ' || t.typtype::text || ' owner ' || ${role('t.typowner')}
 || ' definition ' || coalesce((SELECT string_agg(e.enumlabel,',' ORDER BY e.enumsortorder) FROM pg_enum e WHERE e.enumtypid=t.oid),'')
 FROM pg_type t JOIN pg_namespace n ON n.oid=t.typnamespace WHERE n.nspname=${namespace} AND t.typrelid=0 AND t.typelem=0
UNION ALL SELECT 'extension placement ' || e.extname || ' ' || n.nspname || ' ' || e.extversion
 FROM pg_extension e JOIN pg_namespace n ON n.oid=e.extnamespace WHERE e.extname='pg_trgm'
ORDER BY 1`;
}

export const log_current = (snapshot: string, declaration: AppendOnlyLogSpec) =>
	Effect.gen(function* () {
		const actual = yield* read_log_snapshot(snapshot),
			expected = yield* log_spec(declaration);
		if (canonical(actual) !== canonical(expected))
			return yield* invalid('source declaration differs from the committed snapshot');
	});

/** A host independently replays files and compiles the declaration, then supplies their native catalogues here. */
export const verify_log = (
	files: readonly MigrationFile[],
	snapshot: string,
	declaration: AppendOnlyLogSpec,
	replayed: readonly string[],
	declared: readonly string[],
	physical: Readonly<Record<string, readonly string[]>>
) =>
	Effect.gen(function* () {
		yield* log_current(snapshot, declaration);
		yield* Effect.forEach(files, (file) => check_file_with(file, { allowSecurityDefiner: true }));
		const names = ['', ...files.map((file) => file.name)].sort();
		if (!equal_json(Object.keys(physical).sort(), names))
			return yield* invalid('physical proof must cover every migration prefix exactly');
		const last = files.at(-1)?.name ?? '';
		if (
			physical_hash(replayed) !== physical_hash(declared) ||
			physical_hash(physical[last] ?? []) !== physical_hash(replayed)
		)
			return yield* invalid(
				'edited migrations do not reach the declared native log schema and privileges'
			);
		const lock = lock_of(snapshot, files, {
			physical: Object.fromEntries(
				Object.entries(physical).map(([name, lines]) => [name, physical_hash(lines)])
			)
		});
		// Validate numbering, checksums and file structure through the same immutable-history machinery as tables.
		yield* pending(files, yield* read_lock(lock), [], snapshot, [], {
			allowSecurityDefiner: true
		});
		return lock;
	});
