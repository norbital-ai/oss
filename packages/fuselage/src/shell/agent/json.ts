// Reads of what a tool was given and answered, which may be any JSON: a value of another shape reads as the empty one.
import { Option, Predicate, Schema } from 'effect';
import type { Json } from '../../decl/values.ts';

export type JsonObject = { readonly [key: string]: Json };
export const is_object = (value: Json | undefined): value is JsonObject =>
	Predicate.isObject(value);
export const object_of = (value: Json | undefined): JsonObject => (is_object(value) ? value : {});
export const objects_of = (value: Json | undefined): readonly JsonObject[] =>
	Array.isArray(value) ? value.filter(is_object) : [];
export const text_of = (value: Json | undefined): string =>
	typeof value === 'string' ? value : '';

const decode = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Json));
/** Null for text that is no JSON: a clipped argument or result does not parse. */
export const parse_json = (text: string | undefined): Json => Option.getOrNull(decode(text ?? ''));
