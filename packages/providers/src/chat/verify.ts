// The signature every webhook platform has some form of: an HMAC of the raw body, compared in constant time.
import { createHmac } from 'node:crypto';
import { same } from '../util.ts';
import { Unverified } from './adapter.ts';

export const hmac = (secret: string | Buffer, body: string, encoding: 'hex' | 'base64') =>
	createHmac('sha256', secret).update(body).digest(encoding);
/** Refuses a delivery whose signature is not `want`. */
export const signed = (given: string | null, want: string) => {
	if (given === null || !same(given, want)) throw new Unverified('bad signature');
};
