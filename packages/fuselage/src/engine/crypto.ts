// Hashing and encodings in the engine's own JavaScript: the cell has no `node:crypto`, and what the
// engine hashes is its own work, metered with it. Random bytes and UUIDs come from `globalThis.crypto`; keys the engine
// must not hold are the host's (`Keys`). SHA-256 is the store's.
import { sha256 } from '@norbital-ai/store';
const utf8 = new TextEncoder();
const bytesOf = (data: Uint8Array | string): Uint8Array =>
	typeof data === 'string' ? utf8.encode(data) : data;

/** RFC 2104 over SHA-256 (64-byte blocks). */
export const hmacSha256 = (key: Uint8Array | string, data: Uint8Array | string): Uint8Array => {
	const k = bytesOf(key),
		pad = new Uint8Array(64);
	pad.set(k.length > 64 ? sha256(k) : k);
	const message = bytesOf(data),
		inner = new Uint8Array(64 + message.length),
		outer = new Uint8Array(64 + 32);
	for (const [i, value] of pad.entries()) {
		inner[i] = value ^ 0x36;
		outer[i] = value ^ 0x5c;
	}
	inner.set(message, 64);
	outer.set(sha256(inner), 64);
	return sha256(outer);
};

/** Constant time over equal lengths; different lengths are unequal (the length is not secret). */
export const timingSafeEqual = (a: Uint8Array, b: Uint8Array): boolean => {
	if (a.length !== b.length) return false;
	let diff = 0;
	const other = new DataView(b.buffer, b.byteOffset, b.byteLength);
	for (const [i, value] of a.entries()) diff |= value ^ other.getUint8(i);
	return diff === 0;
};

export const fromHex = (hex: string): Uint8Array =>
	Uint8Array.from({ length: hex.length >> 1 }, (_, i) => parseInt(hex.slice(i * 2, i * 2 + 2), 16));

const B64 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/',
	B64URL = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_';
const encode = (bytes: Uint8Array, alphabet: string, padded: boolean): string => {
	const parts: string[] = [];
	const input = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
	for (let i = 0; i < bytes.length; i += 3) {
		const n = (input.getUint8(i) << 16) | ((bytes[i + 1] ?? 0) << 8) | (bytes[i + 2] ?? 0),
			left = bytes.length - i;
		parts.push(
			alphabet.charAt(n >> 18) +
				alphabet.charAt((n >> 12) & 63) +
				(left > 1 ? alphabet.charAt((n >> 6) & 63) : padded ? '=' : '') +
				(left > 2 ? alphabet.charAt(n & 63) : padded ? '=' : '')
		);
	}
	return parts.join('');
};
export const toBase64 = (bytes: Uint8Array): string => encode(bytes, B64, true);
export const toBase64url = (bytes: Uint8Array): string => encode(bytes, B64URL, false);
const SEXTET = new Int8Array(128).fill(-1);
for (let i = 0; i < 64; i++) SEXTET[B64.charCodeAt(i)] = SEXTET[B64URL.charCodeAt(i)] = i;
/** Either alphabet, padded or not; other characters are skipped and `=` ends the value, as Node's decoder does. */
export const fromBase64 = (text: string): Uint8Array => {
	const out = new Uint8Array(Math.floor((text.length * 3) / 4));
	let length = 0,
		bits = 0,
		acc = 0;
	for (let i = 0; i < text.length; i++) {
		const code = text.charCodeAt(i);
		if (code === 61) break;
		const v = SEXTET[code] ?? -1;
		if (v < 0) continue;
		acc = (acc << 6) | v;
		bits += 6;
		if (bits >= 8) {
			bits -= 8;
			out[length++] = (acc >> bits) & 0xff;
		}
	}
	return out.subarray(0, length);
};
