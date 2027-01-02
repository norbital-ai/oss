// Reads of what a tool was given and answered, which may be any JSON: a value of another shape reads as the empty one.
import { json_of_text } from '@norbital-ai/host-api';
import { isJsonObject } from '@norbital-ai/store';
import { Option } from 'effect';
import type { Json } from '../../decl/values.ts';

export type JsonObject = { readonly [key: string]: Json };
export const object_of = (value: Json | undefined): JsonObject =>
	isJsonObject(value) ? value : {};
export const objects_of = (value: Json | undefined): readonly JsonObject[] =>
	Array.isArray(value) ? value.filter(isJsonObject) : [];
export const text_of = (value: Json | undefined): string =>
	typeof value === 'string' ? value : '';

/** Null for text that is no JSON: a clipped argument or result does not parse. */
export const parse_json = (text: string | undefined): Json =>
	Option.getOrNull(json_of_text(text ?? ''));
