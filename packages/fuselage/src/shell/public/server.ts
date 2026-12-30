import { DateTime, Effect, Option, Result, Schema } from 'effect';
import type { PermittedQuery } from '../../page/page-fuselage.ts';
import { attachPolicyNarrowing } from '../../page/policy-narrowing.ts';
import { page_reads, readValue, row_text } from '../../page/read-value.ts';
import { view_client } from '../../page/view-client.ts';
import { read_wire } from '../../protocol/read-answer.ts';
import type { Running } from '../../decl/ctx.ts';
import { type ProtocolFailed, ReadFailed } from '../../decl/errors.ts';
import { message_text } from '../../decl/errors/refusal.ts';
import { public_read_key, type PublicBoot } from '../../protocol/public-page.ts';
import type { WireRead } from '../../protocol/wire.ts';
import type { Json } from '../../decl/values.ts';
import type { PublicClient } from './client.ts';
import { public_context, public_ui } from './context.ts';
import { writer } from '../../decl/runtime/writer.ts';

const unavailable = (): never => {
	throw new Error('Start interactive page effects on mount.');
};

type PublicRead = WireRead & { readonly m: 'query' | 'view' | 'aggregate' | 'history' };
type Lookup = (read: PublicRead) => Json | undefined;

const pageRead = <A>(
	lookup: Lookup,
	method: PublicRead['m'],
	args: readonly Json[],
	schema: () => Schema.Decoder<A>
): PermittedQuery<A> => {
	const read = { m: method, a: args.map(read_wire) };
	let prepared: Schema.Decoder<A> | undefined;
	const decoder = () => prepared ?? (prepared = schema());
	const state = {
		read,
		then: <T = A, B = never>(
			success?: ((value: A) => T | PromiseLike<T>) | null,
			failure?: ((reason: unknown) => B | PromiseLike<B>) | null
		) =>
			Promise.reject<A>(new Error('Use query state during server rendering.')).then(
				success,
				failure
			),
		get current() {
			const value = lookup(read);
			return value === undefined ? undefined : Result.getOrUndefined(readValue(decoder, value));
		},
		get loading() {
			return lookup(read) === undefined;
		},
		get error() {
			const value = lookup(read);
			return value === undefined
				? undefined
				: Option.getOrUndefined(Result.getFailure(readValue(decoder, value)));
		}
	};
	const effect = Object.assign(
		Effect.suspend(() => Effect.never),
		{ read, then: state.then }
	);
	const query: PermittedQuery<A> = Object.assign(effect, {
		// a server render judges nothing: the rows' permissions arrive once the page is live
		permissions: { rows: {}, error: undefined },
		current: undefined,
		error: undefined,
		loading: true
	});
	return Object.defineProperties(query, Object.getOwnPropertyDescriptors(state));
};

const publicServerContext = (boot: PublicBoot, now: string, lookup: Lookup) => {
	const base = {
		...public_context(boot),
		...page_reads(boot.read_catalog, (method, args, schema) =>
			pageRead(lookup, method, args, schema)
		),
		refresh: unavailable,
		clock: () => ({
			now,
			today: DateTime.formatIsoDate(DateTime.makeZonedUnsafe(now, { timeZone: boot.workspace.tz }))
		}),
		file_bytes: unavailable,
		preview_pdf: unavailable,
		delete_verdict: unavailable,
		...writer<Running, ProtocolFailed>(unavailable),
		run: unavailable,
		sync_control: unavailable,
		describe: unavailable,
		options: unavailable,
		upload: unavailable,
		approvals: { decide: unavailable, get: unavailable, list: unavailable },
		restore: { preview: unavailable, run: unavailable },
		session: { send_code: unavailable, verify: unavailable },
		actor: boot.actor,
		policies: boot.policies,
		locale: boot.workspace.locale,
		t: (key: string, vars?: Readonly<Record<string, string | number>>) =>
			message_text(boot.messages, key, vars),
		text: row_text(boot.workspace.locale)
	};
	const narrowedPage: Omit<PublicClient, 'ui'> = attachPolicyNarrowing(base, {
		policies: boot.policies,
		effectiveAdmin: false,
		catalog: boot.catalog,
		readCatalog: boot.read_catalog,
		automations: boot.automations
	});
	const views = view_client(
		{
			...narrowedPage,
			native_act: unavailable,
			native_query: <A>(read: WireRead, schema: Schema.Decoder<A>) => {
				if (
					read.m !== 'query' &&
					read.m !== 'view' &&
					read.m !== 'aggregate' &&
					read.m !== 'history'
				)
					throw new ReadFailed({
						code: 'protocol',
						message: 'This read is unavailable on a public page.'
					});
				return pageRead(lookup, read.m, read.a, () => schema);
			}
		},
		boot.read_catalog,
		boot.catalog
	);
	const ctx: PublicClient = Object.assign(narrowedPage, {
		ui: public_ui(boot, narrowedPage, views)
	});
	return ctx;
};

/** Re-render after each batch of newly used reads. The guest bridge admits and meters every read. */
export const renderPublicPage = Effect.fnUntraced(function* <E>(
	boot: PublicBoot,
	now: string,
	read: (request: PublicRead) => Effect.Effect<unknown, E>,
	render: (ctx: PublicClient) => { body: string; head: string }
) {
	const reads = new Map<string, Json>();
	for (;;) {
		const pending = new Map<string, PublicRead>();
		const context = publicServerContext(boot, now, (request) => {
			const key = public_read_key(request);
			const value = reads.get(key);
			if (value === undefined) pending.set(key, request);
			return value;
		});
		const { body, head } = render(context);
		if (pending.size === 0) return { body, head, reads: Object.fromEntries(reads) };
		yield* Effect.forEach(
			pending,
			([key, request]) =>
				read(request).pipe(
					Effect.flatMap((value) =>
						Effect.try({
							try: () => read_wire(value),
							catch: (error) =>
								error instanceof ReadFailed
									? error
									: new ReadFailed({
											code: 'protocol',
											message: 'The public page returned an invalid read value.'
										})
						})
					),
					Effect.map((encoded) => reads.set(key, encoded))
				),
			{ concurrency: 'unbounded', discard: true }
		);
	}
});
