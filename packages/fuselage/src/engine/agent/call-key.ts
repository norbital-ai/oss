// Pure zero-runtime-dep call key & result failure helpers (`calls.ts`, `turn-guard.ts`, and `turn-guard.tla.ts`).
import type { Json } from '../../decl/values.ts';
import { isObj } from './json.ts';

/** The call exactly as the model wrote it. */
export const stepKey = (name: string, args: string | undefined): string =>
	`${name}\u0000${args ?? ''}`;

/** Whether a call's result reports a failure. */
export const failedResult = (result: Json): result is { readonly [key: string]: Json } =>
	isObj(result) && result['error'] !== undefined && result['error'] !== null;
