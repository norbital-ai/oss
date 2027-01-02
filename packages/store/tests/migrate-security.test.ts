import { describe, expect, it } from '@effect/vitest';
import { Effect, Exit } from 'effect';
import {
	check_file,
	executable,
	migration_guard,
	migration_role_prepare,
	migration_search_path,
	record_applied
} from '../src/migrate/migrate.ts';
import { LABEL_FOLLOW, STATEMENT_RULES } from '../src/schema/rules.ts';

const check = (sql: string) => check_file({ name: '0001_test.sql', sql });

describe('migration validator security hardening', () => {
	it.effect('rejects EXECUTE inside user-defined routines and tampered platform routines', () =>
		Effect.gen(function* () {
			for (const sql of [
				`create function evil() returns void language plpgsql as $$ begin execute 'reset role'; end; $$;`,
				`create function evil() returns void language plpgsql as $$ begin execute format('reset role'); end; $$;`,
				`create function evil() returns void language plpgsql as $$ declare q text := 'reset role'; begin execute q; end; $$;`,
				`create function evil() returns void language plpgsql as $$ begin execute 'select pg_read_file(''/etc/passwd'')'; end; $$;`,
				`create or replace function store_statement_rules() returns trigger language plpgsql as $$ begin execute 'reset role'; return null; end; $$;`,
				`create or replace function store_label_follow() returns trigger language plpgsql as $$ begin execute format('%s', 'reset role'); return null; end; $$;`,
				`create or replace function fus_audit() returns trigger language plpgsql as $$ begin execute format('%s', 'reset role'); return null; end; $$;`,
				`create or replace function fus_audit() returns trigger language plpgsql as $$ begin execute format('select pg_read_file(%L)', '/etc/passwd'); return null; end; $$;`
			]) {
				const exit = yield* Effect.exit(check(sql));
				expect(Exit.isFailure(exit), sql).toBe(true);
			}
		})
	);

	it.effect(
		'rejects unsafe SQL hidden inside EXECUTE literals, E-strings, U& escapes, and non-ASCII dollar tags',
		() =>
			Effect.gen(function* () {
				for (const sql of [
					`do $$ begin execute 'select pg_read_file(''/etc/passwd'')'; end; $$;`,
					`do $$ begin execute 'select 1; delete from fus_audit_receipt'; end; $$;`,
					`do E'begin \\x52eset role; end;';`,
					`do E'begin \\122eset role; end;';`,
					`do E'begin \\u0052eset role; end;';`,
					`do E'begin \\Reset role; end;';`,
					`do E'begin re\\set role; end;';`,
					`create function evil() returns void language plpgsql as E'begin \\x52eset role; end;';`,
					`do $$ begin execute E'select pg_\\x72ead_file(''/etc/passwd'')'; end; $$;`,
					`select U&"pg_\\0072ead_file"('/etc/passwd');`,
					`do U&'begin \\0052eset role; end;';`,
					`do U&'begin !0052eset role; end;' uescape '!';`,
					`do $é$ begin reset role; end; $é$;`,
					`do $é$ begin perform pg_read_file('/etc/passwd'); end; $é$;`,
					`do 'begin '\n'reset role; end;';`
				]) {
					const exit = yield* Effect.exit(check(sql));
					expect(Exit.isFailure(exit), sql).toBe(true);
				}
			})
	);

	it.effect('rejects MERGE and COPY FROM targeting protected system ledgers', () =>
		Effect.gen(function* () {
			for (const sql of [
				`merge into fus_audit_receipt using (select 1) s on false when not matched then insert default values;`,
				`merge into public.store_migration using (select 1) s on false when not matched then insert default values;`,
				`merge into only "fus_history" using (select 1) s on false when not matched then insert default values;`,
				`merge into U&"fus_\\0061pprovals" using (select 1) s on false when not matched then insert default values;`,
				`copy fus_audit_receipt from stdin;`,
				`copy public.store_migration (name, checksum) from '/tmp/seed.csv';`,
				`copy "fus_rate" from stdin;`
			]) {
				const exit = yield* Effect.exit(check(sql));
				expect(Exit.isFailure(exit), sql).toBe(true);
			}
		})
	);

	it.effect('admits canonical platform trigger routines and safe SELECT checks', () =>
		Effect.gen(function* () {
			yield* check(`${STATEMENT_RULES};`);
			yield* check(`${LABEL_FOLLOW};`);
			yield* check(
				`do $$ declare n bigint; begin execute 'select count(*) from items' into n; end; $$;`
			);
			yield* check(
				`create trigger t after insert on items for each row execute function fus_audit();`
			);
		})
	);

	it.effect(
		'blocks SESSION AUTHORIZATION, non-trigger EXECUTE function, COPY file paths, query_to_xml, pg_temp.fus_audit, UESCAPE variants, and overlapping -- check:',
		() =>
			Effect.gen(function* () {
				for (const sql of [
					`set session authorization default;`,
					`set session authorization postgres;`,
					`set local session authorization postgres;`,
					`reset session authorization;`,
					`execute function;`,
					`execute procedure;`,
					`do $$ declare function text := 'reset role'; begin execute function; end; $$;`,
					`create function evil() returns void language plpgsql as $$ declare procedure text := 'reset role'; begin execute procedure; end; $$;`,
					`copy items to '/tmp/leak.csv';`,
					`copy (select 1) to '/tmp/leak.csv';`,
					`copy items from '/etc/passwd';`,
					`select query_to_xml('reset role', true, false, '');`,
					`select query_to_xml_and_xmlschema('reset role', true, false, '');`,
					`select query_to_xmlschema('reset role', true, false, '');`,
					`create function pg_temp.fus_audit() returns trigger language plpgsql as $$ begin insert into fus_history(collection) values ('x'); return null; end; $$;`,
					`create function pg_temp.fus_audit() returns trigger language plpgsql as $$ begin execute format('select 1 from %I', 't'); return null; end; $$;`,
					`create function evil.fus_audit() returns trigger language plpgsql as $$ begin insert into fus_history(collection) values ('x'); return null; end; $$;`,
					`do U&'begin !0052eset role; end;'UESCAPE'!';`,
					`do U&'begin !0052eset role; end;'/*c*/UESCAPE/*c*/'!';`,
					`do U&'begin !0052eset role; end;' -- c\nUESCAPE '!';`,
					`-- check: a\n-- check: b\nselect 1;`
				]) {
					const exit = yield* Effect.exit(check(sql));
					expect(Exit.isFailure(exit), sql).toBe(true);
				}
			})
	);

	it.effect(
		'ignores -- check: markers inside string literals, dollar bodies, and block comments',
		() =>
			Effect.gen(function* () {
				const withFakeChecks = [
					`select '\n-- check: in_string\nreset role;\n';`,
					`/*\n-- check: in_block\nreset role;\n*/\nselect 1;`,
					`do $$ declare s text := E'\\n-- check: in_dollar\\nselect 1;'; begin perform s; end; $$;`
				].join('\n');
				yield* check(withFakeChecks);
				expect(executable({ name: '0001_test.sql', sql: withFakeChecks })).toBe(withFakeChecks);
				expect(() =>
					executable({ name: '0001_test.sql', sql: `-- check: a\n-- check: b\nselect 1;` })
				).toThrow(/overlapping -- check/);
			})
	);

	it('pins post-migration search_path and schema-qualifies role prepare, record_applied, and migration_guard', () => {
		expect(migration_search_path('tenant_a')).toBe(
			'set local search_path = pg_catalog, "tenant_a", pg_temp'
		);
		const roleSql = migration_role_prepare('tenant_a');
		expect(roleSql).toContain("schema_name text := 'tenant_a'");
		expect(roleSql).toContain('pg_catalog.format');
		expect(roleSql).toContain('pg_catalog.current_setting');
		expect(roleSql).not.toContain('current_schema()');
		expect(record_applied({ name: '0001_init.sql', sql: 'select 1;' }, 'tenant_a').text).toContain(
			'insert into "tenant_a".store_migration'
		);
		const guardSql = migration_guard([], [], 'after', [], 'tenant_a').text;
		expect(guardSql).toContain('pg_catalog.jsonb_build_object');
		expect(guardSql).toContain('pg_catalog.split_part');
		expect(guardSql).toContain('from "tenant_a".store_migration');
		expect(guardSql).not.toContain('current_schema()');
	});
});
