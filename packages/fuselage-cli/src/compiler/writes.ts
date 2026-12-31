// The build's write certificate: the engine's act statement, run on PostgreSQL over the certificates' rows, changes what
// the act says and no more. One update a model, by an administrator: the row's image after is its image before with the
// one field changed, its revision one more, and one history row kept. It certifies the statement's own pieces: the
// workspace's triggers are off (the rows are made up, and a rule of the workspace would refuse most of them), so what a
// trigger adds or refuses is not seen. Each act runs from the same rows, in one transaction that is rolled back.
// sql-inline: a certificate's own statements; every build runs them on its scratch database
import { Effect, Result, Schema } from 'effect';
import { q, type Json } from '@norbital-ai/store';
import type { EngineManifest, TenantDbShape } from '@norbital-ai/fuselage/engine';
import {
	CommitAnswer,
	boot_triggers,
	catalog_of,
	compileCommit,
	compile_authority,
	engineObjects,
	writerOf,
	type Commit
} from '@norbital-ai/fuselage/tooling';
import type { CheckDiagnostic, Sql } from '@norbital-ai/host-api';
import { ACTOR, SETUP, STAMPED, TEAM, generate, keyOf, type Made } from './rows.ts';

/** When the certificate's acts are issued. */
const NOW = '2026-01-02T00:00:00.000Z';
const decodeAnswer = Schema.decodeUnknownResult(CommitAnswer);

/** A field one update can set to a value it did not hold, and that value: a plain field no unique rule names. */
function change(
	spec: EngineManifest['models'][string],
	row: Made
): readonly [field: string, value: Json] | undefined {
	const held = new Set((spec.unique ?? []).flatMap((rule) => rule.fields));
	for (const [name, field] of Object.entries(spec.fields)) {
		if (held.has(name) || ('many' in field && field.many === true)) continue;
		const before = row[name] ?? null;
		if (field.kind === 'text' && !('format' in field)) return [name, 'certified'];
		if (field.kind === 'bool') return [name, before !== true];
		if (field.kind === 'int') return [name, typeof before === 'number' ? before + 1 : 1];
		if (field.kind === 'date') return [name, '2026-02-02'];
		const other =
			field.kind === 'enum' ? field.values.find((value) => value !== before) : undefined;
		if (other !== undefined) return [name, other];
	}
	return undefined;
}

/** What the write certificate refuses: an act statement PostgreSQL rejects, or one that leaves other than the act says. */
export const proveWrites = Effect.fn('fuselage.proveWrites')(function* (
	db: TenantDbShape,
	manifest: EngineManifest
) {
	const errors: CheckDiagnostic[] = [];
	const cat = catalog_of(manifest);
	const rows = yield* generate(db, cat, Object.keys(manifest.policies), new Map());
	const authority = yield* Effect.result(
		compile_authority(
			manifest,
			{
				actor: {
					kind: 'member',
					id: ACTOR,
					email: 'proof@example.invalid',
					phone: null,
					external: false,
					teams: [TEAM],
					team_path: [TEAM],
					admin: true,
					party: null
				},
				policies: [],
				admin: true,
				teamTree: [TEAM]
			},
			'proof:writes'
		)
	);
	// an act queues what its writes trigger: the statement is compiled against the manifest's triggers, as an engine's is
	const booted = yield* Effect.result(boot_triggers(manifest));
	for (const failed of [authority, booted])
		if (Result.isFailure(failed))
			errors.push({
				code: 'proof/sql-write',
				path: 'src',
				message: `No act could be compiled to certify the workspace's writes: ${failed.failure.message}`
			});
	if (Result.isFailure(authority) || Result.isFailure(booted)) return errors;
	type Act = {
		readonly model: string;
		readonly id: string;
		readonly column: string;
		readonly value: Json;
		readonly statements: readonly Sql[];
	};
	const acts: Act[] = [];
	for (const [model, spec] of Object.entries(manifest.models)) {
		const info = cat.models.get(model),
			row = rows.made.get(model)?.[0];
		// a system table keeps no workspace history, and a model keyed by its own fields no revision
		if (spec.table !== undefined || info?.fields.get('id')?.pg !== 'uuid' || row === undefined)
			continue;
		const set = change(spec, row);
		const column = set === undefined ? undefined : info.fields.get(set[0])?.column;
		if (set === undefined || column === undefined) continue;
		const id = keyOf(cat, model, 0);
		const commit: Commit = {
			key: `proof:${model}`,
			digest: `proof:${model}`,
			issuedAt: NOW,
			now: NOW,
			today: NOW.slice(0, 10),
			actor: authority.success.actor,
			writer: writerOf(authority.success),
			writes: [
				{
					model,
					id,
					op: 'update',
					set: { [set[0]]: set[1] },
					revision: Number(row['revision'] ?? 1)
				}
			],
			rate: [],
			runs: [],
			output: null
		};
		const statement = yield* Effect.result(compileCommit(manifest, cat, commit));
		if (Result.isFailure(statement)) {
			errors.push({
				code: 'proof/sql-write',
				path: `src/data/model/${model}/+model.ts`,
				message: `An update of '${model}.${set[0]}' does not compile: ${statement.failure.message}`
			});
			continue;
		}
		acts.push({
			model,
			id,
			column,
			value: set[1],
			// from the rows as loaded, whatever an earlier act wrote (a child's act moves its parent's roll-ups)
			statements: [
				{ text: 'SAVEPOINT act', params: [] },
				statement.success,
				{
					text: `SELECT t.${q(column)}::text AS value, t.revision FROM ${q(model)} t WHERE t.id = $1::uuid`,
					params: [id]
				},
				{
					text: 'SELECT revision FROM fus_history WHERE collection = $1 AND record = $2::uuid ORDER BY revision',
					params: [model, id]
				},
				{ text: 'ROLLBACK TO SAVEPOINT act', params: [] }
			]
		});
	}
	// the tables a host makes for an engine beside a workspace's own (the gate an act passes is one): a migration replay
	// holds only what migrations make
	const engine = engineObjects().flatMap((object) =>
		object.create.map((text): Sql => ({ text, params: [] }))
	);
	const batch = (of: readonly Act[]) =>
		db.transaction({
			statements: [...engine, ...SETUP, ...rows.loads, ...of.flatMap((act) => act.statements)],
			rollback: true
		});
	const ran = yield* Effect.result(batch(acts));
	if (Result.isFailure(ran)) {
		// the act PostgreSQL refuses: found by halving, and named
		let low = 0,
			high = acts.length;
		while (high - low > 1) {
			const middle = (low + high) >> 1;
			if (Result.isFailure(yield* Effect.result(batch(acts.slice(low, middle))))) high = middle;
			else low = middle;
		}
		const failed = acts[low];
		const alone = failed === undefined ? undefined : yield* Effect.result(batch([failed]));
		errors.push({
			code: 'proof/sql-write',
			path: `src/data/model/${failed?.model ?? ''}/+model.ts`,
			message: `An update of '${failed?.model ?? ''}' fails on PostgreSQL: ${alone !== undefined && Result.isFailure(alone) ? alone.failure.message : ran.failure.message}`
		});
		return errors;
	}
	const from = engine.length + SETUP.length + rows.loads.length;
	for (const [i, act] of acts.entries()) {
		const refuse = (what: string) =>
			errors.push({
				code: 'proof/sql-write',
				path: `src/data/model/${act.model}/+model.ts`,
				message: `An update of '${act.model}.${act.column}': ${what}`
			});
		const [answered, after, history] = [1, 2, 3].map(
			(n) => ran.success[from + 5 * i + n]?.rows ?? []
		);
		const answer = decodeAnswer(answered?.[0]);
		if (Result.isFailure(answer)) {
			refuse(`the statement's answer does not decode: ${String(answer.failure)}`);
			continue;
		}
		if (answer.success.outcome?.kind !== 'committed') {
			refuse(`the statement answered ${JSON.stringify(answer.success.outcome)}`);
			continue;
		}
		const image = answer.success.captured.find(
			(row) => row.model === act.model && row.id === act.id && row.cause === 'direct'
		);
		if (image?.old == null || image.new == null || image.op !== 'update') {
			refuse('the statement returned no image of the row before and after');
			continue;
		}
		const { old, new: next } = image;
		if (String(next[act.column]) !== String(act.value))
			refuse(
				`the image after holds ${JSON.stringify(next[act.column] ?? null)}, not ${JSON.stringify(act.value)}`
			);
		// every stored field the act does not set is as it was (what the database works out from others may follow them)
		for (const field of cat.models.get(act.model)?.fields.values() ?? [])
			if (
				field.column !== act.column &&
				!STAMPED.has(field.column) &&
				field.computed !== true &&
				field.derived !== true &&
				JSON.stringify(old[field.column] ?? null) !== JSON.stringify(next[field.column] ?? null)
			)
				refuse(
					`'${field.name}' changed from ${JSON.stringify(old[field.column] ?? null)} to ${JSON.stringify(next[field.column] ?? null)}`
				);
		const before = Number(old['revision']);
		if (Number(next['revision']) !== before + 1 || image.revision !== before + 1)
			refuse(
				`revision ${before} became ${String(next['revision'])} (answered ${image.revision}), not ${before + 1}`
			);
		const row = after?.[0];
		if (String(row?.['value']) !== String(act.value) || Number(row?.['revision']) !== before + 1)
			refuse(
				`the table holds ${JSON.stringify(row?.['value'] ?? null)} at revision ${String(row?.['revision'])}, not ${JSON.stringify(act.value)} at ${before + 1}`
			);
		const kept = (history ?? []).map((line) => Number(line['revision']));
		if (kept.filter((revision) => revision === before + 1).length !== 1)
			refuse(`history holds revisions [${kept.join(', ')}] of the row, not one at ${before + 1}`);
	}
	return errors;
});
