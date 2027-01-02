// Pure zero-runtime-dep call key & result failure helpers (`calls.ts`, `turn-guard.kernel.ts`, and its `*.verify.tla.ts` specs).
import { isJsonObject } from '@norbital-ai/store/values-pure';
import type { Json } from '../../decl/values.ts';

/** The call exactly as the model wrote it. */
export const stepKey = (name: string, args: string | undefined): string =>
	`${name}\u0000${args ?? ''}`;

/** Whether a call's result reports a failure. */
export const failedResult = (result: Json): result is { readonly [key: string]: Json } =>
	isJsonObject(result) && result['error'] !== undefined && result['error'] !== null;
