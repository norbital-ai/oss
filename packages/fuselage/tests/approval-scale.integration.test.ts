// One decision commits all rows together. Each approval callback reads its own batch.
// Count those reads separately so no statement per row can hide behind a correct outcome.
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
import { LIMITS, type Authority, type Outcome } from '../src/engine/contracts.ts';
import { readOptions } from '../src/engine/query/reader.ts';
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
	queries: { default: {} },
	create: { columns: { shifts: columns }, verdict: true },
	update: { columns: { shifts: columns }, verdict: true }
};
const manifest = {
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
		sites: {
			description: 'A site',
			record_label: 'record.name',
			fields: { name: { kind: 'text' } }
		},
		postings: {
			description: 'What an approved day posts',
			record_label: 'record.source',
			fields: { source: { kind: 'text' } }
		}
	},
	relationships: { 'shifts.site': { to: 'sites', optional: true, on_delete: 'set_null' } },
	exposures: {
		shifts: {
			// the default query embeds the site, as the HRMS roster embeds its shift
			queries: { default: { shifts: { fields: 'all' }, 'shifts.site': { fields: 'all' } } },
			create: { columns: { shifts: columns }, transform: true, effect: true },
			update: { columns: { shifts: columns }, transform: true, effect: true }
		},
		sites: { queries: { default: { sites: { fields: 'all' } } } },
		postings: {
			queries: { default: { postings: { fields: 'all' } } },
			create: { columns: { postings: ['source'] } }
		}
	},
	policies: {
		leader: {
			audience: 'member',
			description: 'Uploads rosters',
			grants: { shifts: grant, sites: { queries: { default: {} } } }
		},
		manager: {
			audience: 'member',
			description: 'Approves rosters',
			grants: { shifts: { queries: { default: {} } } }
		}
	},
	automations: {
		heard: {
			description: 'Hears rosters',
			policies: ['manager'],
			on: [{ model: 'shifts', verbs: ['create', 'update'] }]
		}
	},
	integrations: {},
	apps: {},
	custom_fields: {},
	agent: { skills: {} }
} satisfies EngineManifest;
// as the HRMS roster: the rows read again `as_of: 'write'`, one posting per approved day, an effect per verb
const guest = program(`export default {
 model: { shifts: { bodies: {
  create: function*(changes,ctx){
   if (changes.length > ${LIMITS.writeChunk}) return yield* ctx.refuse('The approval exceeded the write callback budget.');
   if (ctx.approving && changes.length === 1 && changes[0].after.person.startsWith('halt-')) return yield* ctx.refuse('Last batch refused.');
   const shifts = yield* ctx.query.shifts({ name: 'default', as_of: 'write', where: { person: { in: [...new Set(changes.map((c)=>c.after.person))] } } });
   if (shifts.rows.length < changes.length) return yield* ctx.refuse('The act read lost its rows.');
   if (ctx.approving && shifts.rows.some(row => row.$approval?.status !== 'Pending' || row.$approval.pending_delete))
    return yield* ctx.refuse('The approval read lost the pending roster or marked it for deletion.');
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

let pg: PGlite,
	db: TenantDbShape,
	e: Effect.Success<ReturnType<typeof acquire_engine>>,
	leader: Authority,
	manager: Authority;
/** Every batch the engine sends and the statements in it, its lock statements included. */
const sent = { batches: 0, statements: 0, writes: 0 };
const locks = (lock: Lock | undefined) =>
	(lock?.tables === undefined ? 0 : 1) + (lock?.advisory?.length ?? 0);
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
			sent.writes++;
			sent.statements += 1 + locks(lock);
			return raw.write(statement, lock);
		}),
	transaction: (batch) =>
		Effect.suspend(() => {
			sent.batches++;
			sent.writes += batch.statements.length;
			sent.statements += batch.statements.length + locks(batch.lock);
			return raw.transaction(batch);
		})
});
const exec = (text: string) => Effect.tryPromise({ try: () => pg.exec(text), catch: db_error });
const value = (sql: string) =>
	Effect.map(db.read([{ text: sql, params: [] }]), (r) => r[0]?.rows[0]?.['n']);
const fixtureFor = (workspace: EngineManifest) =>
	Layer.effectDiscard(
		Effect.gen(function* () {
			yield* TestClock.setTime(Date.parse(NOW));
			pg = yield* TestDb.open(workspace);
			db = TenantDb.typed(counted(PgliteDb.make(pg)));
			// a roster table with history of its own: what a decision reads must not scan it per held row
			yield* exec(`${teams_sql(TEAMS)};INSERT INTO sys_user(id,name,team) VALUES('${leaderId}','Leader','Leaders'),('${managerId}','Manager','Managers');
			INSERT INTO sites(id,name) VALUES('${siteA}','A'),('${siteB}','B');
			INSERT INTO shifts(id,person,day) SELECT gen_random_uuid(),'old'||(n/300),DATE '2025-01-01'+(n%300) FROM generate_series(0,19999) n`);
			const authorities = new Authorities(workspace, 'test');
			const l = yield* authorities.member(db, 'bootstrap', leaderId),
				r = yield* authorities.member(db, 'bootstrap', managerId);
			if (l === null || r === null) throw new Error('Missing test actors');
			leader = l;
			manager = r;
			e = yield* acquire_engine(workspace, db, yield* guest);
		})
	);
const fixture = fixtureFor(manifest);
const day = (n: number) =>
	new Date(Date.UTC(2026, 9, 1) + (n % 28) * 86_400_000).toISOString().slice(0, 10);
const roster = (size: number, crew: string, note: string, site: string) =>
	Array.from({ length: size }, (_, i) => ({
		person: `${crew}${String(Math.floor(i / 28)).padStart(4, '0')}`,
		day: day(i),
		note,
		site
	}));
const upload = (key: string, rows: readonly Json[]) =>
	Effect.map(
		Context.get(e, Callables).acts({
			name: 'shifts.import',
			acts: [
				{ model: 'shifts', verb: 'import', input: { rows: [...rows], on_conflict: 'update' } }
			],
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
		const took = {
			ms: Math.round(performance.now() - start),
			batches: sent.batches - before.batches,
			statements: sent.statements - before.statements,
			writes: sent.writes - before.writes
		};
		console.log(`${label}: ${took.ms} ms, ${took.batches} batches, ${took.statements} statements`);
		return { result, ...took };
	});
const decide = (request_id: string, decision: 'approve' | 'reject') =>
	Context.get(e, Approvals).decide({
		request_id,
		decision,
		authority: manager,
		now: NOW,
		...(decision === 'reject' ? { reason: 'Not this week' } : {})
	});
/** A crew's roster held and approved, then changed (note and site) and held again, and that change rejected. */
const decided = (size: number, crew: string) =>
	Effect.gen(function* () {
		const first = held(yield* upload(`${crew}-1`, roster(size, crew, 'first', siteA)));
		const approved = yield* measured(`approve ${size}`, decide(first, 'approve'));
		expect(approved.result, JSON.stringify(approved.result).slice(0, 800)).toMatchObject({
			kind: 'decided',
			status: 'Approved'
		});
		expect(yield* value(`SELECT count(*)::int n FROM postings WHERE source LIKE '${crew}%'`)).toBe(
			size
		);
		const second = held(yield* upload(`${crew}-2`, roster(size, crew, 'second', siteB)));
		const rejected = yield* measured(`reject ${size}`, decide(second, 'reject'));
		expect(rejected.result, JSON.stringify(rejected.result).slice(0, 800)).toMatchObject({
			kind: 'decided',
			status: 'Rejected'
		});
		// every held row is back as it stood: its note and its site
		expect(
			yield* value(
				`SELECT count(*)::int n FROM shifts WHERE person LIKE '${crew}%' AND note = 'first' AND site = '${siteA}'`
			)
		).toBe(size);
		expect(
			yield* value(
				`SELECT count(*)::int n FROM fus_history WHERE cause = 'restored' AND request = '${second}'`
			)
		).toBe(size);
		return { approved, rejected };
	});

it.effect(
	'one approval or rejection writes the whole group with at most one callback read per chunk',
	() =>
		Effect.gen(function* () {
			const one = yield* decided(1, 'A');
			for (const size of [50, 100, 999, 1_000, 1_001, 2_000, 10_000]) {
				const many = yield* decided(size, `crew${size}-`);
				for (const step of ['approved', 'rejected'] as const) {
					const reads = step === 'approved' ? Math.ceil(size / LIMITS.writeChunk) - 1 : 0;
					expect(many[step].writes, `${step} ${size}`).toBe(one[step].writes);
					expect(many[step].batches, `${step} ${size}`).toBeLessThanOrEqual(
						one[step].batches + reads
					);
					expect(many[step].statements, `${step} ${size}`).toBeLessThanOrEqual(
						one[step].statements + reads
					);
				}
			}
			// the bound is the statement count above; wall time depends on the machine and is only logged
		}).pipe(Effect.provide(fixture)),
	600_000
);

it.effect(
	'each row reads the open request holding it, a held deletion included, and none once it is released',
	() =>
		Effect.gen(function* () {
			const first = held(yield* upload('lookup-a', roster(1, 'lookup-a', 'new', siteA)));
			const second = held(yield* upload('lookup-b', roster(1, 'lookup-b', 'new', siteA)));
			const read = () => {
				const columns = readOptions(
					{ as: 'workspace' },
					{ now: NOW, today: TODAY, tz: 'UTC' },
					{ approvals: new Set(['shifts']) }
				).root?.('shifts', 's');
				return value(`SELECT jsonb_agg(r."$approval" ORDER BY r.person) n FROM
				(SELECT s.person, ${columns?.map(([name, text]) => `(${text})::jsonb AS "${name}"`).join(', ')} FROM shifts s WHERE s.person LIKE 'lookup-%') r`);
			};
			const compare = (expected: unknown[]) =>
				Effect.gen(function* () {
					expect(yield* read()).toMatchObject(expected);
				});
			yield* compare([{ request_id: first }, { request_id: second }]);
			// Hold a deletion, then close the other request without removing its roster row.
			yield* exec(
				`UPDATE fus_approvals SET records = jsonb_set(records, '{0,op}', '"delete"') WHERE id = '${first}'`
			);
			yield* compare([{ request_id: first, pending_delete: true }, { request_id: second }]);
			expect(yield* decide(second, 'approve')).toMatchObject({ status: 'Approved' });
			yield* compare([{ request_id: first, pending_delete: true }, null]);
		}).pipe(Effect.provide(fixture))
);

it.effect('a refusal in the last batch leaves the entire request pending with no postings', () =>
	Effect.gen(function* () {
		const size = LIMITS.writeChunk + 1;
		const id = held(yield* upload('halt', roster(size, 'halt-', 'first', siteA)));
		expect(yield* decide(id, 'approve')).toMatchObject({
			kind: 'refused',
			message: 'Last batch refused.'
		});
		expect(yield* value(`SELECT state n FROM fus_approvals WHERE id = '${id}'`)).toBe('Pending');
		expect(yield* value("SELECT count(*)::int n FROM postings WHERE source LIKE 'halt-%'")).toBe(0);
		expect(yield* value("SELECT count(*)::int n FROM shifts WHERE person LIKE 'halt-%'")).toBe(
			size
		);
		expect(yield* decide(id, 'reject')).toMatchObject({ kind: 'decided', status: 'Rejected' });
		expect(yield* value("SELECT count(*)::int n FROM shifts WHERE person LIKE 'halt-%'")).toBe(0);
	}).pipe(Effect.provide(fixture))
);

it.effect('reject restores held changes even when those changes lock their own rows', () => {
	const locked = fixtureFor({
		...manifest,
		models: {
			...manifest.models,
			shifts: {
				...manifest.models.shifts,
				locks: { submitted: { where: { note: { eq: 'second' } } } }
			}
		}
	});
	return decided(3, 'locked-').pipe(Effect.asVoid, Effect.provide(locked));
});
