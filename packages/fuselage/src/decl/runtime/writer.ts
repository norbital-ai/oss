// `ctx.create`, `ctx.update`, `ctx.delete`, `ctx.import`, `ctx.erase` and `ctx.transaction` where they run: a guest, a page and the test
// kit alike. All of them cross as one map of writes by callable (`{ 'orders.update': rows }`), a lone write as a map of one.
import * as Effect from 'effect/Effect';
import * as Predicate from 'effect/Predicate';
import type { Write, WriteOptions, Writer } from '../ctx.ts';
import type { Json } from '../values.ts';
import { by_model } from './by-model.ts';

type Acts = Readonly<Record<string, Json>>;
/** One write as it was made. */
export type WriteCall = {
	readonly callable: string;
	readonly input: Json;
	readonly options?: WriteOptions | undefined;
};
/** Sends a map of writes and answers its outcome, `output` by callable. `site`: the function the author called. */
type Send = (
	acts: Acts,
	options: WriteOptions | undefined,
	site: Function
) => Effect.Effect<unknown, unknown>;

/** The outcome with its `output` as the write, or the transaction, answers it. */
const receipt = (
	sent: Effect.Effect<unknown, unknown>,
	output: (of: Readonly<Record<string, unknown>>) => unknown
) =>
	Effect.map(sent, (outcome) =>
		Predicate.isObject(outcome) &&
		outcome['kind'] === 'committed' &&
		Predicate.isObject(outcome['output'])
			? { ...outcome, output: output(outcome['output']) }
			: outcome
	);

/** The map that several writes cross as: one entry for each callable, where it was first given. */
export const together = (calls: readonly WriteCall[]): Acts => {
	const acts = new Map<string, Json>();
	for (const { callable, input, options } of calls) {
		if (options?.key !== undefined)
			throw new Error(
				`${callable} has a key of its own in ctx.transaction([…]): give the key to the transaction.`
			);
		const before = acts.get(callable);
		if (before === undefined) acts.set(callable, input);
		else if (Array.isArray(before) && Array.isArray(input))
			acts.set(callable, [...before, ...input]);
		else throw new Error(`ctx.transaction([…]) takes one ${callable}: put all its rows in it.`);
	}
	return Object.fromEntries(acts);
};

/** The writes `writer` made, each as it was called. */
const made = new WeakMap<object, WriteCall>();
const calls_of = (writes: readonly object[]) =>
	writes.map((write) => {
		const call = made.get(write);
		if (call === undefined)
			throw new Error(
				'ctx.transaction([…]) takes writes that were not run: ctx.create.<model>([…]), without yield* or await.'
			);
		return call;
	});
/** Writes not run, as the map a form's one Save sends them in. */
export const acts_of = (writes: readonly object[]): Acts => together(calls_of(writes));

export const writer = <Also = never, Failed = never>(send: Send): Writer<Also, Failed> => {
	const verb = (name: string) =>
		by_model((model) => {
			const callable = `${model}.${name}`;
			const write = (input: Json, options?: WriteOptions) => {
				const one = receipt(
					send({ [callable]: input }, options, write),
					(output) => output[callable]
				);
				made.set(one, { callable, input, options });
				return one;
			};
			return write;
		});
	const transaction = (
		writes: readonly Write<unknown, unknown, unknown>[],
		options?: WriteOptions
	) =>
		Effect.suspend(() => {
			const calls = calls_of(writes);
			return receipt(send(together(calls), options, transaction), (output) =>
				calls.map(({ callable }) => output[callable])
			);
		});
	return Object.assign(Object.create(null), {
		create: verb('create'),
		update: verb('update'),
		delete: verb('delete'),
		import: verb('import'),
		erase: verb('erase'),
		transaction
	});
};
