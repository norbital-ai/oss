// SHA-256: Node's native digest where the process has one (a build hashes whole release trees), else plain JavaScript,
// since a browser and a guest isolate have no `node:crypto`. Canonical JSON is what the store hashes.
import { sha256Bytes } from './values-pure.ts';

const utf8 = new TextEncoder();
const bytesOf = (data: Uint8Array | string): Uint8Array =>
	typeof data === 'string' ? utf8.encode(data) : data;

const native = globalThis.process?.getBuiltinModule?.('node:crypto');
export const sha256 = (data: Uint8Array | string): Uint8Array =>
	native === undefined
		? sha256Bytes(bytesOf(data))
		: new Uint8Array(native.createHash('sha256').update(data).digest());

const HEX = Array.from({ length: 256 }, (_, i) => i.toString(16).padStart(2, '0'));
export const to_hex = (bytes: Uint8Array): string => {
	let out = '';
	for (const b of bytes) out += HEX[b];
	return out;
};
/** Computes the synchronous SHA-256 digest of a UTF-8 string or byte buffer as 64 lowercase hexadecimal characters. */
export const sha256_hex = (input: string | Uint8Array): string => to_hex(sha256(input));
/** Canonical JSON: keys sorted, absent members dropped, so equal values hash equal whatever their key order. */
export const canonical = (v: unknown): string =>
	JSON.stringify(v, (_k, x: unknown) => {
		if (x === null || typeof x !== 'object' || Array.isArray(x)) return x;
		const held: Readonly<Record<string, unknown>> = { ...x };
		return Object.fromEntries(
			Object.entries(held)
				.filter(([, value]) => value !== undefined)
				.sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
		);
	});
