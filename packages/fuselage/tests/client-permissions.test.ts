// @vitest-environment happy-dom
// A read's row permissions on a page: asked with the read, they arrive after its rows and never move them.
import { afterEach, beforeEach, expect, it } from '@effect/vitest';
import '../../fuselage-cli/src/test/dom.ts';
import { Effect, Layer, ManagedRuntime, Schema } from 'effect';
import { mount_edge } from '@norbital-ai/ui/effect';
import { create_fuselage } from '../src/page/fuselage.ts';
import type { EventSourceLike } from '../src/page/stream.ts';
import type { RecordCapabilities } from '../src/protocol/record-contracts.ts';
import { LiveBody, QBody, type Frame, type WireRead } from '../src/protocol/schema.ts';
import { watched } from './support/reactive.svelte.ts';

let dispose: (() => Promise<void>) | undefined;
beforeEach(() => {
	dispose = mount_edge(ManagedRuntime.make(Layer.empty));
});
afterEach(() => dispose?.());

const permission = (id: string, revision = 1): RecordCapabilities => ({
	model: 'jobs',
	id,
	revision,
	fields: { title: { writable: true, proposal: false, reasons: [] } },
	update: { allowed: true, proposal: false, reasons: [] },
	delete: { allowed: false, proposal: false, reasons: ['no_grant'] },
	moves: {},
	proposal_moves: {}
});
const Jobs = Schema.Struct({
	jobs: Schema.Struct({
		rows: Schema.Array(Schema.Struct({ id: Schema.String, title: Schema.String })),
		next: Schema.Null
	})
});
const jobs = (...titles: string[]) => ({
	jobs: { rows: titles.map((title) => ({ id: `j-${title}`, title })), next: null }
});
const read: WireRead = { m: 'view', a: [{ jobs: {} }], permissions: true };
const until = (ready: () => boolean) =>
	Effect.repeat(Effect.sleep('2 millis'), { until: ready, times: 500 });
/** The page client over a scripted host: what it registered and asked, and its stream. */
const page = (
	live: 'stream' | 'snapshot',
	answers: (body: typeof QBody.Type) => unknown = () => ({})
) =>
	Effect.gen(function* () {
		const registered: LiveBody[] = [],
			asked: (typeof QBody.Type)[] = [];
		const source: EventSourceLike = { onmessage: null, onerror: null, close: () => {} };
		const fuselage = yield* create_fuselage({
			operation_outputs: { automations: {} },
			actor: null,
			policies: [],
			locale: 'en',
			base: 'https://workspace.test',
			live,
			open_stream: () => source,
			fetch: async (url, init) => {
				const request = new Request(url, init),
					body: unknown = await request.json();
				if (request.url.endsWith('/live')) {
					registered.push(Schema.decodeUnknownSync(LiveBody)(body));
					return Response.json({ errors: [] });
				}
				const decoded = Schema.decodeUnknownSync(QBody)(body);
				asked.push(decoded);
				return Response.json(answers(decoded));
			}
		});
		const push = (frame: Frame) =>
			source.onmessage?.(new MessageEvent('message', { data: JSON.stringify(frame) }));
		return { fuselage, registered, asked, push, connected: () => source.onmessage !== null };
	});

it.live(
	'the rows show first; their permissions follow without moving them, and leave with their row',
	() =>
		Effect.scoped(
			Effect.gen(function* () {
				const { fuselage, registered, push, connected } = yield* page('stream');
				const query = fuselage.native_query(read, Jobs);
				const rows = watched(() => query.current?.jobs),
					permissions = watched(() => query.permissions.rows['jobs']),
					failures = watched(() => query.permissions.error?.message);
				yield* until(connected);
				push({ t: 'hello', conn: 'c1', v: 1 });
				yield* until(() => registered.some(({ add }) => (add?.length ?? 0) > 0));
				const [add] = registered.flatMap((body) => body.add ?? []);
				// one registration holds the rows and the permissions
				expect(registered.flatMap((body) => body.add ?? [])).toHaveLength(1);
				expect(add?.read).toEqual(read);
				const view = add?.view ?? '';
				push({ t: 'answer', view, v: 1, value: jobs('a', 'b') });
				yield* until(() => query.current !== undefined);
				expect(query.current).toEqual(jobs('a', 'b'));
				expect(query.permissions.rows['jobs']?.['j-a']).toBeUndefined();
				const shown = rows.seen.length;
				push({ t: 'permissions', view, rows: { jobs: { 'j-a': permission('j-a'), 'j-b': null } } });
				yield* until(() => permissions.seen.at(-1)?.['j-a'] !== undefined);
				expect(query.permissions.rows).toEqual({ jobs: { 'j-a': permission('j-a'), 'j-b': null } });
				// a later pass names the rows it judged: the others keep theirs
				push({ t: 'permissions', view, rows: { jobs: { 'j-a': permission('j-a', 2) } } });
				yield* until(() => permissions.seen.at(-1)?.['j-a']?.revision === 2);
				expect(query.permissions.rows['jobs']).toEqual({
					'j-a': permission('j-a', 2),
					'j-b': null
				});
				expect(rows.seen).toHaveLength(shown);
				// a failure stands beside the last permissions until the next ones
				push({ t: 'unjudged', view, code: 'busy', message: 'The database is busy.' });
				yield* until(() => failures.seen.at(-1) !== undefined);
				expect(query.permissions.error).toMatchObject({
					code: 'busy',
					message: 'This workspace is busy. Please try again shortly.'
				});
				expect(query.permissions.rows['jobs']?.['j-a']?.revision).toBe(2);
				expect(query.error).toBeUndefined();
				push({ t: 'answer', view, v: 2, value: jobs('b') });
				push({ t: 'permissions', view, rows: { jobs: { 'j-b': permission('j-b') } } });
				yield* until(() => permissions.seen.at(-1)?.['j-b'] !== null);
				expect(query.permissions.rows).toEqual({ jobs: { 'j-b': permission('j-b') } });
				expect(query.permissions.error).toBeUndefined();
				for (const { stop } of [rows, permissions, failures]) stop();
			})
		)
);

it.live('a read awaited once asks for its rows alone', () =>
	Effect.scoped(
		Effect.gen(function* () {
			const { fuselage, asked } = yield* page('stream', () => ({ answers: [jobs('a')] }));
			expect(yield* fuselage.native_query(read, Jobs)).toEqual(jobs('a'));
			expect(asked).toEqual([{ reads: [{ m: 'view', a: [{ jobs: {} }] }] }]);
		})
	)
);

it.live('without a stream the rows show before their permissions are asked for', () =>
	Effect.scoped(
		Effect.gen(function* () {
			const { fuselage, asked } = yield* page('snapshot', ({ reads }) => ({
				answers: [jobs('a')],
				...(reads[0]?.permissions === undefined
					? {}
					: { permissions: [{ jobs: { 'j-a': permission('j-a') } }] })
			}));
			const query = fuselage.native_query(read, Jobs);
			const seen = watched(() => [
				query.current !== undefined,
				query.permissions.rows['jobs'] !== undefined
			]);
			yield* until(() => seen.seen.at(-1)?.[1] === true);
			expect(asked.map(({ reads }) => reads[0]?.permissions)).toEqual([undefined, true]);
			expect(seen.seen).toContainEqual([true, false]);
			expect(query.permissions.rows).toEqual({ jobs: { 'j-a': permission('j-a') } });
			seen.stop();
		})
	)
);
