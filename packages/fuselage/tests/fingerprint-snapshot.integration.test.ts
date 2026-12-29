// A commit asserts a callback's read unchanged without reading it again when no transaction committed since the read,
// and digests it again as soon as one did: a moved read still conflicts.
import { expect, it } from '@effect/vitest';
import { Effect, Schema } from 'effect';
import type { Json } from '../src/decl/values.ts';
import { fingerprintChecks, fingerprinting } from '../src/engine/write/sql.ts';
import { NOW } from './write-fixture.ts';
import { manifest, open } from './write-p2.fixture.ts';

/** Every node of an `EXPLAIN (FORMAT JSON)` plan. */
const nodes = (plan: Json): readonly { readonly [key: string]: Json }[] =>
	Array.isArray(plan)
		? plan.flatMap(nodes)
		: typeof plan === 'object' && plan !== null
			? [
					...('Node Type' in plan ? [plan] : []),
					...Object.values(plan).flatMap((value) =>
						typeof value === 'object' && value !== null ? nodes(value) : []
					)
				]
			: [];

it.effect(
	'a commit takes a read digest again only once a transaction committed since the read',
	() =>
		Effect.gen(function* () {
			const { db } = yield* open(manifest);
			yield* db.write({ text: 'CREATE TABLE fp_source (n int NOT NULL)', params: [] });
			yield* db.write({ text: 'CREATE TABLE fp_other (n int NOT NULL)', params: [] });
			yield* db.write({
				text: 'INSERT INTO fp_source SELECT generate_series(1, 5000)',
				params: []
			});
			/** The commit's check of a read of the source taken now. */
			const read = Effect.gen(function* () {
				const recorded = fingerprinting(db);
				const [answer] = yield* recorded.db.read([
					{ text: 'SELECT n FROM fp_source ORDER BY n', params: [] }
				]);
				expect(answer?.rows).toHaveLength(5000);
				const [fingerprint] = recorded.fingerprints();
				expect(fingerprint?.snapshot).toMatch(/^\d+:\d+:/);
				const [check] = fingerprintChecks(
					{ key: 'fingerprint-snapshot', issuedAt: NOW },
					fingerprint === undefined ? [] : [fingerprint]
				);
				if (check === undefined) throw new Error('the read took no fingerprint');
				return check;
			});
			const check = yield* read;
			/** How many times the check scanned the source: 0 when it trusted the read. */
			const scans = db
				.value(Schema.Json, {
					text: `EXPLAIN (ANALYZE, FORMAT JSON) ${check.text}`,
					params: check.params
				})
				.pipe(
					Effect.map((plan) =>
						nodes(plan)
							.filter(
								(node) => node['Node Type'] === 'Seq Scan' && node['Relation Name'] === 'fp_source'
							)
							.map((node) => node['Actual Loops'])
					)
				);
			// nothing committed since the read: the check reads nothing of the source
			expect(yield* scans).toEqual([0]);
			yield* db.write(check);
			// another table's commit: the source is read again, and unchanged
			yield* db.write({ text: 'INSERT INTO fp_other VALUES (1)', params: [] });
			expect(yield* scans).toEqual([1]);
			yield* db.write(check);
			// the check's own transaction moved the source first: it reads it again, and refuses
			const fresh = yield* read;
			expect(
				yield* Effect.flip(
					db.transaction({
						statements: [{ text: 'UPDATE fp_source SET n = -1 WHERE n = 2', params: [] }, fresh]
					})
				)
			).toMatchObject({ sqlstate: 'BA001', message: expect.stringMatching(/^fingerprint/) });
			yield* db.write(fresh);
			// the source moved: the check refuses
			yield* db.write({ text: 'UPDATE fp_source SET n = 0 WHERE n = 1', params: [] });
			expect(yield* Effect.flip(db.write(check))).toMatchObject({
				sqlstate: 'BA001',
				message: expect.stringMatching(/^fingerprint/)
			});
		})
);
