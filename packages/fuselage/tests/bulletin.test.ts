// The workspace's own Bulletin over the rows its statements write: what one member's ticket shows another.
import { expect, it } from '@effect/vitest';
import { Effect, Schema } from 'effect';
import type { Rows, Sql } from '@norbital-ai/host-api';
import type { Json } from '../src/decl/values.ts';
import { workspaceBulletin } from '../src/engine/bulletin.ts';
import { TenantDb } from '../src/engine/db/tenant-db.ts';

const list = Schema.decodeUnknownSync(Schema.Array(Schema.Json));
const linked = Schema.decodeUnknownSync(
	Schema.Struct({ links: Schema.Array(Schema.Struct({ id: Schema.String })) })
);

/** A Bulletin over `fus_bulletin` in memory: a ticket is what its insert gave it and what later updates set. */
const board = () => {
	const rows: Record<string, Json>[] = [];
	const answers = (rows: readonly Record<string, Json>[]): Rows => ({
		rows: rows.map((row) => ({ ...row })),
		affected: rows.length
	});
	const answer = ({ text, params }: Sql): Rows => {
		if (text.startsWith('INSERT INTO fus_bulletin')) {
			const [id, member, reporter, kind, title, body, route, files, at] = params.slice(0, 9);
			const [participants, events, links] = params.slice(10);
			const row = {
				id,
				member,
				reporter,
				kind,
				title,
				body,
				route,
				files,
				participants,
				events,
				links
			};
			rows.push({
				...Schema.decodeUnknownSync(Schema.Record(Schema.String, Schema.Json))(row),
				number: rows.length + 1,
				status: 'open',
				conversation: null,
				run: null,
				created_at: at ?? null,
				updated_at: at ?? null
			});
			return answers(rows.slice(-1));
		}
		if (!text.includes(' fus_bulletin ')) return answers([]);
		const named = text.includes('WHERE id = $1') ? rows.filter(({ id }) => id === params[0]) : rows;
		if (text.startsWith('UPDATE'))
			for (const row of named)
				for (const [, column = '', kept, at] of text.matchAll(/(\w+) = (events \|\| )?\$(\d+)/g)) {
					const value = params[Number(at) - 1] ?? null;
					row[column] = kept === undefined ? value : [...list(row[column]), ...list(value)];
				}
		return answers(named);
	};
	let ids = 0;
	return {
		row: (id: string) => rows.find((row) => row['id'] === id),
		bulletin: workspaceBulletin(
			TenantDb.typed({
				read: (statements) => Effect.succeed(statements.map(answer)),
				write: (statement) => Effect.sync(() => answer(statement)),
				transaction: ({ statements }) => Effect.sync(() => statements.map(answer))
			}),
			Effect.sync(() => `id-${++ids}`),
			{
				tell: () => Effect.void,
				failed: () => Effect.void,
				paced: () => Effect.void,
				spending: Effect.void,
				undelivered: () => Effect.void
			}
		)
	};
};

it.effect(
	'a ticket stays between its member and the administrators, whoever reports the same',
	() =>
		Effect.gen(function* () {
			const { bulletin, row } = board();
			const secretText = 'Confidential payroll discrepancy on executive bonus schedule';
			const alice = yield* bulletin.create('alice', 'alice@example.com', 'feedback', {
				text: secretText,
				route: '/app/hr/payroll',
				files: []
			});
			// Bob submits the exact same text on the same route: MUST NOT merge into Alice's private ticket!
			const bobDup = yield* bulletin.create('bob', 'bob@example.com', 'feedback', {
				text: secretText,
				route: '/app/hr/payroll',
				files: []
			});
			expect(bobDup.id).not.toBe(alice.id);
			expect(row(alice.id)?.['participants']).toEqual({
				alice: { role: 'reporter', subscribed: true }
			});
			expect(bobDup.detail.links).toEqual([]);

			// Bob submits a ticket with overlapping keywords: MUST NOT auto-link Alice's private ticket!
			const bobRel = yield* bulletin.create('bob', 'bob@example.com', 'feedback', {
				text: 'Executive bonus schedule payroll discrepancy review needed',
				route: '/app/hr/payroll',
				files: []
			});
			expect(bobRel.detail.links.some((l) => l.id === alice.id)).toBe(false);
			expect(row(alice.id)?.['events']).toEqual([]);

			// Even when an admin creates a reference link between Alice's and Bob's tickets,
			// Alice's personal view hides Bob's private ticket, while the admin view still sees it.
			yield* bulletin.handle(
				'admin',
				'admin@example.com',
				true,
				'POST',
				`improvements/${alice.id}/link`,
				{ target_id: bobDup.id, kind: 'reference', close: false },
				undefined
			);
			const aliceView = linked(
				yield* bulletin.handle(
					'alice',
					'alice@example.com',
					false,
					'GET',
					`tickets/${alice.id}`,
					{},
					undefined
				)
			);
			expect(aliceView.links.some((l) => l.id === bobDup.id)).toBe(false);

			const adminView = linked(
				yield* bulletin.handle(
					'admin',
					'admin@example.com',
					true,
					'GET',
					`improvements/${alice.id}`,
					{},
					undefined
				)
			);
			expect(adminView.links.some((l) => l.id === bobDup.id)).toBe(true);
		})
);
