// The engine's failures: construction never throws, a message that is not text or is blank becomes the phase sentence, the tags
// are Errors named for themselves, and `CODE` alone decides what a run retries.
import { describe, expect, it } from '@effect/vitest';
import { Schema } from 'effect';
import { DbError, Fenced } from '@norbital-ai/host-api';
import {
	Conflict,
	IdentityRefusal,
	Interrupted,
	is_transient,
	ManifestInvalid,
	SerializationReplay
} from '../src/engine/errors.ts';
import { FuselageError, CODE, CODES, PHASES } from '../src/protocol/errors.ts';

describe('engine errors', () => {
	it('normalisation: a message that is not text, or is blank, becomes the phase sentence; text is kept as given', () => {
		const nasty = {
			toString() {
				throw new Error('boom');
			}
		};
		const cases: readonly (readonly [unknown, string])[] = [
			['', 'The commit failed.'],
			['   ', 'The commit failed.'],
			[42, 'The commit failed.'],
			[nasty, 'The commit failed.'],
			[undefined, 'The commit failed.'],
			[null, 'The commit failed.'],
			[new Error('inner'), 'The commit failed.'],
			['no leave left', 'no leave left'],
			[' padded ', ' padded ']
		];
		for (const [message, text] of cases)
			expect(FuselageError.make('internal', 'commit', message).message).toBe(text);
		expect(PHASES.map((phase) => FuselageError.make('internal', phase, '').message)).toEqual([
			'The input could not be decoded.',
			'The request was not admitted.',
			'Workspace code failed.',
			'Deriving the write failed.',
			'The commit failed.',
			'A facility call failed.',
			'Delivery failed.'
		]);
	});

	it('make never throws and keeps its cause', () => {
		const inner = FuselageError.make('guest_error', 'guest', 'inner', new Error('root'));
		const e = FuselageError.make('refused', 'commit', '', inner);
		expect(e.cause).toBe(inner);
		expect(inner.cause).toMatchObject({ message: 'root' });
		expect(FuselageError.make('not_found', 'admission', 'gone').cause).toBeUndefined();
	});

	it('is an Error named FuselageError, tagged, carrying its code and phase', () => {
		const e = FuselageError.make('not_found', 'admission', 'gone');
		expect(e).toBeInstanceOf(Error);
		expect(e).toBeInstanceOf(FuselageError);
		expect(e.name).toBe('FuselageError');
		expect(e._tag).toBe('FuselageError');
		expect(String(e)).toBe('FuselageError: gone');
		expect(e).toMatchObject({ code: 'not_found', phase: 'admission', message: 'gone' });
		expect(
			new FuselageError({ code: 'not_found', phase: 'admission', message: 'gone' })
		).toMatchObject({
			code: 'not_found',
			message: 'gone'
		});
	});

	it('round-trips through its Schema', () => {
		const e = FuselageError.make('not_found', 'admission', 'gone');
		const encoded = Schema.encodeSync(FuselageError)(e);
		expect(encoded).toEqual({
			_tag: 'FuselageError',
			code: 'not_found',
			phase: 'admission',
			message: 'gone'
		});
		const back = Schema.decodeUnknownSync(FuselageError)(encoded);
		expect(back).toBeInstanceOf(FuselageError);
		expect(back).toMatchObject({ code: 'not_found', phase: 'admission', message: 'gone' });
		expect(() =>
			Schema.decodeUnknownSync(FuselageError)({
				_tag: 'FuselageError',
				code: 'nope',
				phase: 'admission',
				message: 'x'
			})
		).toThrow();
	});

	it('DbError keeps its SQLSTATE, message and constraint', () => {
		const e = DbError.make('23505', 'duplicate key', 'customers_email_unique');
		expect(e).toBeInstanceOf(Error);
		expect(e).toMatchObject({
			_tag: 'DbError',
			name: 'DbError',
			sqlstate: '23505',
			message: 'duplicate key',
			constraint: 'customers_email_unique'
		});
		expect(DbError.make('22003', 'out of range').constraint).toBeUndefined();
	});

	it('every code has its CODE row', () => {
		for (const code of CODES) expect(CODE[code].status).toBeGreaterThanOrEqual(400);
		expect(Object.keys(CODE).sort()).toEqual([...CODES].sort());
	});

	it('transient table: a run retries upstream, timeout, rate_limited and conflict, nothing else', () => {
		expect(
			CODES.filter((code) => is_transient(FuselageError.make(code, 'facility', code)))
		).toEqual(['conflict', 'rate_limited', 'timeout', 'upstream']);
		expect(
			[
				'40001',
				'40P01',
				'57014',
				'08006',
				'08001',
				'55P03',
				'53300',
				'57P01',
				'57P02',
				'57P03',
				'57P05'
			].map((s) => is_transient(DbError.make(s, s)))
		).toEqual([true, true, true, true, true, true, true, true, true, true, true]);
		for (const sqlstate of [
			'23505',
			'23503',
			'42601',
			'42P01',
			'53100',
			'53200',
			'53400',
			'57P04',
			'08invalid'
		])
			expect(is_transient(DbError.make(sqlstate, sqlstate))).toBe(false);
		expect(is_transient(new Conflict({ records: [] }))).toBe(true);
		expect(is_transient(new SerializationReplay())).toBe(true);
		expect(is_transient(new Fenced({ instance: 'i', message: 'another link took i' }))).toBe(false);
		expect(is_transient(new Interrupted())).toBe(false);
		expect(is_transient(new IdentityRefusal({ code: 'timeout', message: 'slow' }))).toBe(true);
		expect(is_transient(new IdentityRefusal({ code: 'forbidden', message: 'no' }))).toBe(false);
		expect(is_transient(new ManifestInvalid({ issues: ['workspace: missing'] }))).toBe(false);
		for (const kind of ['upstream', 'timeout', 'rate_limited'] as const) {
			expect(is_transient(FuselageError.make('guest_error', 'guest', 'failed', { kind }))).toBe(
				true
			);
		}
		for (const cause of [{ kind: 'invalid' }, { kind: 'unsupported' }, { kind: 'unknown' }, null]) {
			expect(is_transient(FuselageError.make('guest_error', 'guest', 'failed', cause))).toBe(false);
		}
		expect(is_transient(FuselageError.make('internal', 'guest', 'bug', { kind: 'timeout' }))).toBe(
			false
		);
	});
});
