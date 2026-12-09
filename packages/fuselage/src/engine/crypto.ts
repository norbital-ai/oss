import { timingSafeEqual } from 'node:crypto';

/** Whether a secret matches, in constant time over equal lengths (the length is no secret). */
export const same_secret = (a: string, b: string): boolean => {
	const left = Buffer.from(a),
		right = Buffer.from(b);
	return left.length === right.length && timingSafeEqual(left, right);
};
