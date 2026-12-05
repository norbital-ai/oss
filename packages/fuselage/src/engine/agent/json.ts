// Narrowing guards for JSON objects and arrays across the agent runtime.
import * as EffectArray from 'effect/Array';
import { Predicate } from 'effect';
import type { Json } from '../../decl/values.ts';

export const isObj = (v: unknown): v is { readonly [k: string]: Json } =>
	Predicate.isObject(v) && !Array.isArray(v);
export const isList = (v: unknown): v is readonly Json[] => EffectArray.isArray<typeof v>(v);
