// JSON as the agent runtime narrows it and hands it to SQL.
import * as EffectArray from 'effect/Array';
import { Predicate } from 'effect';
import type { Json } from '../../decl/values.ts';

export const isObj = (v: unknown): v is { readonly [k: string]: Json } =>
	Predicate.isObject(v) && !Array.isArray(v);
export const isList = (v: unknown): v is readonly Json[] => EffectArray.isArray<typeof v>(v);
/** A jsonb parameter of a plain statement (`sql`); a `Chain`'s `p` writes its own. */
export const j = (v: unknown): Json =>
	v === undefined || v === null ? null : JSON.stringify(v);

type Given<T> = {
	[K in keyof T as undefined extends T[K] ? never : K]: T[K];
} & {
	[K in keyof T as undefined extends T[K] ? K : never]?: Exclude<T[K], undefined>;
};
/** The fields that have a value: a wire's optional key is left out, never sent as undefined. */
export function given<T extends object>(fields: T): Given<T>;
export function given(fields: object): object {
	return Object.fromEntries(Object.entries(fields).filter(([, value]) => value !== undefined));
}
