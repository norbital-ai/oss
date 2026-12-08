// A held import is decided in a fixed number of round trips and statements whatever its size: approving or rejecting
// 1, 100 or 2,000 rows sends the same batches, each set-based over every held row.
import { expect, it } from '@effect/vitest';
import { Context, Effect, Layer } from 'effect';
import { TestClock } from 'effect/testing';
import type { PGlite } from '@electric-sql/pglite';
import { db_error, type Lock, type RawDb } from '@norbital-ai/host-api';
import { PgliteDb } from '@norbital-ai/host-api/node';
import { Approvals, Callables } from '../src/engine/services.ts';
import type { Json } from '../src/decl/values.ts';
import type { EngineManifest, GrantData } from '../src/engine/manifest.ts';
import { TenantDb, type TenantDbShape } from '../src/engine/db/tenant-db.ts';
import type { Authority, Outcome } from '../src/engine/contracts.ts';
import { Authorities } from '../src/engine/identity/actor.ts';
import { TestDb } from '../../fuselage-cli/src/test/database.ts';
import { program } from '../../fuselage-cli/src/test/guest.ts';
import { acquire_engine } from './effect-engine.ts';
import { NOW, TODAY } from './write-fixture.ts';
import { teams_sql } from './support/teams.ts';

const TEAMS = { Leaders: { policies: ['leader'] }, Managers: { policies: ['manager'] } };
const leaderId = '0199a000-0000-7000-8000-000000000001',
	managerId = '0199a000-0000-7000-8000-000000000002',
	siteA = '0199a000-0000-7000-8000-00000000000a',
	siteB = '0199a000-0000-7000-8000-00000000000b';
const columns = ['person', 'day', 'note', 'site'];
const grant: GrantData = {
	outputs: { default: {} },
	create: { columns: { shifts: columns }, verdict: true },
	update: { columns: { shifts: columns }, verdict: true }
};
const manifest: EngineManifest = {
	needs: [],
	workspace: { tz: 'UTC', locale: 'en' },
	models: {
		shifts: {
			description: 'A rostered day',
			record_label: "record.person + ' · ' + string(record.day)",
			key: ['person', 'day'],
			unique: [{ fields: ['person', 'day'], name: 'shifts_day_key', import_key: true }],
			fields: {
				person: { kind: 'text' },
				day: { kind: 'date' },
				note: { kind: 'text', optional: true }
			}
		},
		sites: { description: 'A site', record_label: 'record.name', fields: { name: { kind: 'text' } } },
		postings: {
			description: 'What an approved day posts',
			record_label: 'record.source',
			fields: { source: { kind: 'text' } }
		}
	},
	relationships: { 'shifts.site': { to: 'sites', optional: true, on_delete: 'set_null' } },
	exposures: {
		shifts: {
			// the default output embeds the site, as the HRMS roster embeds its shift
			outputs: { default: { shifts: { fields: 'all' }, 'shifts.site': { fields: 'all' } } },
			create: { columns: { shifts: columns }, transform: true, effect: true },
			update: { columns: { shifts: columns }, transform: true, effect: true }
		},
		sites: { outputs: { default: { sites: { fields: 'all' } } } },
		postings: {
			outputs: { default: { postings: { fields: 'all' } } },
			create: { columns: { postings: ['source'] } }
		}
	},
	policies: {
		leader: { description: 'Uploads rosters', grants: { shifts: grant, sites: { outputs: { default: {} } } } },
		manager: { description: 'Approves rosters', grants: { shifts: { outputs: { default: {} } } } }
	},
	automations: {
		heard: { description: 'Hears rosters', policies: ['manager'], on: [{ model: 'shifts', verbs: ['create', 'update'] }] }
	},
	integrations: {},
	mcp: {},
	apps: {},
	custom_fields: {},
	agent: { skills: {} }
};
// as the HRMS roster: the rows read again `as_of: 'act'`, one posting per approved day, an effect per verb
const guest = program(`export default {
 model: { shifts: { bodies: {
  create: function*(changes,ctx){
   const { shifts } = yield* ctx.query({ shifts: { as_of: 'act', where: { person: { in: [...new Set(changes.map((c)=>c.after.person))] } } } });
   if (shifts.rows.length < changes.length) return yield* ctx.refuse('The act read lost its rows.');
   return { sets: changes.map(({set})=>set), on_approved: { postings: { create: changes.map((c)=>({ source: c.after.person + ' ' + c.after.day })) } } };
  },
  update: function*(changes){ return { sets: changes.map(({set})=>set) }; },
  effect: { create: function*(){}, update: function*(){} }
 } } },
 policy: { leader: { grants: { shifts: {
  create: { verdict: function*(_c,ctx){ return ctx.approve({ steps: [{ name: 'Manager', teams: ['Managers'] }] }); } },
  update: { verdict: function*(_c,ctx){ return ctx.approve({ steps: [{ name: 'Manager', teams: ['Managers'] }] }); } }
 } } } }
};`);

let pg: PGlite, db: TenantDbShape, e: Effect.Success<ReturnType<typeof acquire_engine>>, leader: Authority, manager: Authority;
/** Every batch the engine sends and the statements in it, its lock statements included. */
const sent = { batches: 0, statements: 0 };
const locks = (lock: Lock | undefined) => (lock?.tables === undefined ? 0 : 1) + (lock?.advisory?.length ?? 0);
const counted = (raw: RawDb): RawDb => ({
	read: (statements) =>
		Effect.suspend(() => {
			sent.batches++;
			sent.statements += statements.length;
			return raw.read(statements);
		}),
	write: (statement, lock) =>
		Effect.suspend(() => {
			sent.batches++;
			sent.statements += 1 + locks(lock);
			return raw.write(statement, lock);
		}),
	transaction: (batch) =>
		Effect.suspend(() => {
			sent.batches++;
			sent.statements += batch.statements.length + locks(batch.lock);
			return raw.transaction(batch);
		})
});
const exec = (text: string) => Effect.tryPromise({ try: () => pg.exec(text), catch: db_error });
const value = (sql: string) =>
	Effect.map(db.read([{ text: sql, params: [] }]), (r) => r[0]?.rows[0]?.['n']);
const fixture = Layer.effectDiscard(
	Effect.gen(function* () {
		yield* TestClock.setTime(Date.parse(NOW));
		pg = yield* TestDb.open(manifest);
		db = TenantDb.typed(counted(PgliteDb.make(pg)));
		// a roster table with history of its own: what a decision reads must not scan it per held row
		yield* exec(`${teams_sql(TEAMS)};INSERT INTO sys_user(id,name,team) VALUES('${leaderId}','Leader','Leaders'),('${managerId}','Manager','Managers');
			INSERT INTO sites(id,name) VALUES('${siteA}','A'),('${siteB}','B');
			INSERT INTO shifts(id,person,day) SELECT gen_random_uuid(),'old'||(n/300),DATE '2025-01-01'+(n%300) FROM generate_series(0,19999) n`);
		const authorities = new Authorities(manifest, 'test');
		const l = yield* authorities.member(db, 'bootstrap', leaderId),
			r = yield* authorities.member(db, 'bootstrap', managerId);
		if (l === null || r === null) throw new Error('Missing test actors');
		leader = l;
		manager = r;
		e = yield* acquire_engine(manifest, db, yield* guest);
	})
);
const day = (n: number) => new Date(Date.UTC(2026, 9, 1) + (n % 28) * 86_400_000).toISOString().slice(0, 10);
const roster = (size: number, crew: string, note: string, site: string) =>
	Array.from({ length: size }, (_, i) => ({ person: `${crew}${String(Math.floor(i / 28)).padStart(4, '0')}`, day: day(i), note, site }));
const upload = (key: string, rows: readonly Json[]) =>
	Effect.map(
		Context.get(e, Callables).acts({
			name: 'shifts.import',
			acts: [{ model: 'shifts', verb: 'import', input: { rows: [...rows], on_conflict: 'update' } }],
			authority: leader,
			bindings: { now: NOW, today: TODAY, tz: 'UTC' },
			invocationId: key,
			key,
			issuedAt: NOW,
			from: 'Client'
		}),
		(result) => result.outcome
	);
const held = (outcome: Outcome) => {
	if (outcome.kind !== 'pending_approval') throw new Error(JSON.stringify(outcome).slice(0, 500));
	return outcome.request_id;
};
/** `work`'s wall time and what it sent. */
const measured = <A, E, R>(label: string, work: Effect.Effect<A, E, R>) =>
	Effect.gen(function* () {
		const before = { ...sent },
			start = performance.now();
		const result = yield* work;
		const took = { ms: Math.round(performance.now() - start), batches: sent.batches - before.batches, statements: sent.statements - before.statements };
		console.log(`${label}: ${took.ms} ms, ${took.batches} batches, ${took.statements} statements`);
		return { result, ...took };
	});
const decide = (request_id: string, decision: 'approve' | 'reject') =>
	Context.get(e, Approvals).decide({ request_id, decision, authority: manager, now: NOW, ...(decision === 'reject' ? { reason: 'Not this week' } : {}) });
/** A crew's roster held and approved, then changed (note and site) and held again, and that change rejected. */
const decided = (size: number, crew: string) =>
	Effect.gen(function* () {
		const first = held(yield* upload(`${crew}-1`, roster(size, crew, 'first', siteA)));
		const approved = yield* measured(`approve ${size}`, decide(first, 'approve'));
		expect(approved.result).toMatchObject({ kind: 'decided', status: 'Approved' });
		expect(yield* value(`SELECT count(*)::int n FROM postings WHERE source LIKE '${crew}%'`)).toBe(size);
		const second = held(yield* upload(`${crew}-2`, roster(size, crew, 'second', siteB)));
		const rejected = yield* measured(`reject ${size}`, decide(second, 'reject'));
		expect(rejected.result).toMatchObject({ kind: 'decided', status: 'Rejected' });
		// every held row is back as it stood: its note and its site
		expect(yield* value(`SELECT count(*)::int n FROM shifts WHERE person LIKE '${crew}%' AND note = 'first' AND site = '${siteA}'`)).toBe(size);
		expect(yield* value(`SELECT count(*)::int n FROM fus_history WHERE cause = 'restored' AND request = '${second}'`)).toBe(size);
		return { approved, rejected };
	});

it.effect(
	'approving and rejecting a held import sends the same batches and statements for 1, 100 and 2,000 rows',
	() =>
		Effect.gen(function* () {
			const one = yield* decided(1, 'A'),
				hundred = yield* decided(100, 'B'),
				large = yield* decided(2_000, 'C');
			for (const step of ['approved', 'rejected'] as const) {
				expect(hundred[step].batches).toBe(one[step].batches);
				expect(large[step].batches).toBe(one[step].batches);
				expect(hundred[step].statements).toBe(one[step].statements);
				expect(large[step].statements).toBe(one[step].statements);
			}
			// well under the host's database wall on in-process PGlite
			expect(large.approved.ms).toBeLessThan(5_000);
			expect(large.rejected.ms).toBeLessThan(5_000);
		}).pipe(Effect.provide(fixture)),
	600_000
);
