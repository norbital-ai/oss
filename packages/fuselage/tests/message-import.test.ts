import { describe, expect, it } from '@effect/vitest';
import { Effect, Exit, Option, Result, Schema } from 'effect';
import {
	classifier_keeps_out,
	classifier_of,
	files_of,
	handle_key,
	id_of,
	message_import_allows,
	message_import_where,
	parse_import_start,
	sha256_hex,
	type MessageImportCtx
} from '../src/index.ts';
import { ImportStartSchema } from '../src/decl/message-import.ts';
import { Refusal } from '../src/decl/errors/refusal.ts';
import { Verdict } from '../src/decl/access/policy.ts';
import { resolveImportStart } from '../src/engine/integrations/import-start.ts';

const integrationId = Schema.decodeUnknownSync(id_of('sys_integration'));

const refuser: MessageImportCtx = {
	refuse: (message: string) => Effect.fail(new Refusal({ message }))
};

describe('sha256_hex', () => {
	it('matches standard NIST SHA-256 test vectors for strings, UTF-8 multi-block, and Uint8Array', () => {
		// NIST FIPS 180-4 vectors
		expect(sha256_hex('')).toBe('e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855');
		expect(sha256_hex('abc')).toBe(
			'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad'
		);
		expect(sha256_hex('abcdbcdecdefdefgefghfghighijhijkijkljklmklmnlmnomnopnopq')).toBe(
			'248d6a61d20638b8e5c026930c3e6039a33ce45964ff2167f6ecedd419db06c1'
		);
		// Multi-block UTF-8
		const utf8Sample = '日本語と絵文字🚀'.repeat(20);
		const bytes = new TextEncoder().encode(utf8Sample);
		expect(sha256_hex(utf8Sample)).toBe(sha256_hex(bytes));
		expect(sha256_hex(utf8Sample)).toMatch(/^[0-9a-f]{64}$/);
		// Uint8Array subarray with non-zero byteOffset
		const padded = new Uint8Array([0xff, 0x61, 0x62, 0x63, 0xff]);
		expect(sha256_hex(padded.subarray(1, 4))).toBe(
			'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad'
		);
	});
});

describe('ApprovalGate schema validation', () => {
	const approveRaw = (flow: unknown) => Reflect.apply(Verdict.approve, undefined, [flow]);

	it('rejects combining policy with teams/users or top-level with all', () => {
		expect(() => approveRaw({ steps: [{ name: 'Bad', policy: 'fin', teams: ['t1'] }] })).toThrow();
		expect(() => approveRaw({ steps: [{ name: 'Bad', policy: '   ' }] })).toThrow();
		expect(() =>
			approveRaw({ steps: [{ name: 'Bad', teams: ['t1'], no_approver: 'errors.x' }] })
		).toThrow();
		expect(() =>
			approveRaw({ steps: [{ name: 'Bad', policy: 'fin', all: [{ teams: ['t1'] }] }] })
		).toThrow();
	});
});

describe('ImportStartSchema & message import helpers', () => {
	it('parses valid import_start variants and rejects unzoned or malformed values', () => {
		expect(parse_import_start(null)).toEqual(Result.succeed(null));
		expect(parse_import_start(undefined)).toEqual(Result.succeed(null));
		expect(parse_import_start({ kind: 'all' })).toEqual(Result.succeed({ kind: 'all' }));
		const since = { kind: 'since', at: '2026-01-01T00:00:00Z', zone: 'UTC', origin: 'date' };
		expect(parse_import_start(since)).toEqual(Result.succeed(since));
		const native = {
			kind: 'native',
			selected_at: '2026-01-01T08:00:00+08:00',
			provider: 'mail',
			values: { cursor: '42' }
		};
		expect(parse_import_start(native)).toEqual(Result.succeed(native));
		expect(
			Result.isFailure(parse_import_start({ kind: 'native', selectedAt: '2026-01-01T08:00:00Z' }))
		).toBe(true);
		expect(Result.isFailure(parse_import_start({ ...since, at: '2026-01-01T00:00:00' }))).toBe(
			true
		);
		expect(Result.isFailure(parse_import_start({ ...since, at: '2026-99-99T00:00:00Z' }))).toBe(
			true
		);
		expect(Result.isFailure(parse_import_start('invalid'))).toBe(true);
		expect(Schema.is(ImportStartSchema)({ kind: 'all' })).toBe(true);
	});

	it.effect(
		'message_import_allows evaluates all, since, native, and refuses malformed boundaries',
		() =>
			Effect.gen(function* () {
				const id = integrationId('int_1');
				const msg = { source_at: '2026-06-10T10:00:00Z', created_at: '2026-06-10T10:05:00Z' };
				const since = (at: string) => ({ kind: 'since', at, zone: 'UTC', origin: 'date' });
				// the native boundary exactly as the host stores it when an operator picks a provider position
				const native = (now: string) =>
					resolveImportStart(
						{ kind: 'native', provider: 'mail', values: { cursor: '42' } },
						Date.parse(now)
					);

				expect(yield* message_import_allows({ id, import_start: null }, msg, refuser)).toBe(true);
				expect(
					yield* message_import_allows({ id, import_start: { kind: 'all' } }, msg, refuser)
				).toBe(true);
				expect(
					yield* message_import_allows(
						{ id, import_start: since('2026-06-10T10:00:00Z') },
						msg,
						refuser
					)
				).toBe(true);
				expect(
					yield* message_import_allows(
						{ id, import_start: since('2026-06-10T10:00:01Z') },
						msg,
						refuser
					)
				).toBe(false);
				expect(
					yield* message_import_allows(
						{ id, import_start: since('2026-06-01T00:00:00Z') },
						{ source_at: null, created_at: msg.created_at },
						refuser
					)
				).toBe(false);
				expect(
					yield* message_import_allows(
						{ id, import_start: yield* native('2026-06-10T18:05:00+08:00') },
						msg,
						refuser
					)
				).toBe(true);
				expect(
					yield* message_import_allows(
						{ id, import_start: yield* native('2026-06-10T18:05:01+08:00') },
						msg,
						refuser
					)
				).toBe(false);

				const bad = yield* Effect.exit(
					message_import_allows({ id, import_start: since('bad') }, msg, refuser)
				);
				expect(Exit.isFailure(bad)).toBe(true);
			})
	);

	it.effect('message_import_where builds canonical UTC sys_message filters across accounts', () =>
		Effect.gen(function* () {
			expect(yield* message_import_where([], refuser)).toEqual({ integration: { in: [] } });
			const a = integrationId('int_a');
			const b = integrationId('int_b');
			const c = integrationId('int_c');
			const where = yield* message_import_where(
				[
					{ id: a, import_start: null },
					{
						id: b,
						import_start: {
							kind: 'since',
							at: '2026-06-10T08:00:00+08:00',
							zone: 'Asia/Singapore',
							origin: 'date'
						}
					},
					{
						id: c,
						import_start: yield* resolveImportStart(
							{ kind: 'native', provider: 'mail', values: { cursor: '42' } },
							Date.parse('2026-06-11T00:00:00Z')
						)
					}
				],
				refuser
			);
			expect(where).toEqual({
				or: [
					{ integration: { eq: a } },
					{ integration: { eq: b }, source_at: { gte: '2026-06-10T00:00:00.000Z' } },
					{ integration: { eq: c }, created_at: { gte: '2026-06-11T00:00:00.000Z' } }
				]
			});
		})
	);
});

describe('classifier_of', () => {
	it.effect(
		'reads a stored setting with its words; one that is absent or cannot be read is on',
		() =>
			Effect.gen(function* () {
				const stored = { enabled: true, guidance: 'Orders', let_in: ['quote'], keep_out: ['sale'] };
				expect(yield* classifier_of(stored)).toEqual(stored);
				expect(yield* classifier_of({ enabled: false })).toEqual({ enabled: false });
				for (const value of [null, undefined, 42, 'off', {}, { enabled: 'yes' }])
					expect(yield* classifier_of(value)).toEqual({ enabled: true });
			})
	);
});

describe('classifier_keeps_out', () => {
	const words = { enabled: true, let_in: ['quote'], keep_out: ['sale'] },
		said = (text: string, minute: number, addressed: boolean | null = null) => ({
			text,
			sent_at: null,
			created_at: `2026-06-10T08:${String(minute).padStart(2, '0')}:00.000Z`,
			addressed
		}),
		out = (
			message: ReturnType<typeof said>,
			earlier: ReturnType<typeof said>[] = [],
			email = false
		) => classifier_keeps_out(words, message, { earlier, email });
	it('lets in what follows a message that got through, for half an hour in a chat and always in a mail thread', () => {
		const quote = said('A quote, please', 0);
		expect(out(said('For 40 chairs', 0))).toBe(true);
		expect(out(quote)).toBe(false);
		expect(out(said('For 40 chairs', 30), [quote])).toBe(false);
		expect(out(said('For 40 chairs', 31), [quote])).toBe(true);
		expect(out(said('By Friday', 50), [quote, said('For 40 chairs', 25)])).toBe(false);
		expect(out(said('For 40 chairs', 59), [quote], true)).toBe(false);
	});
	it('keeps in what Fuselage let in, and lets nothing in after a message the words keep out', () => {
		expect(out(said('Big sale', 0, true))).toBe(false);
		expect(out(said('Morning', 1), [said('Hello', 0, true)])).toBe(false);
		expect(out(said('Morning', 1), [said('Big sale on every quote', 0)])).toBe(true);
	});
});

describe('handle_key & files_of', () => {
	it('normalizes handles across email, WhatsApp, Telegram, Slack, Discord and rejects group JIDs', () => {
		expect(handle_key('  Avery <AVERY@Example.test>  ')).toBe('avery@example.test');
		expect(handle_key('whatsapp:+65 8123 4501')).toBe('6581234501');
		expect(handle_key('6581234501@s.whatsapp.net')).toBe('6581234501');
		expect(handle_key('6581234501:14@s.whatsapp.net')).toBe('6581234501');
		expect(handle_key('telegram:@Avery')).toBe('@avery');
		expect(handle_key('telegram:avery')).toBe('@avery');
		expect(handle_key('@Avery')).toBe('@avery');
		expect(handle_key('slack:U012AB')).toBe('slack:u012ab');
		expect(handle_key('discord:@1234')).toBe('discord:1234');
		expect(handle_key('120363012345@g.us')).toBeNull();
		expect(handle_key('12345@lid')).toBeNull();
		expect(handle_key('   ')).toBeNull();
		expect(handle_key('12345')).toBeNull();
	});

	it('extracts valid stored attachments within max_bytes and drops malformed/oversized entries', () => {
		const raw = [
			{ id: 'f1', name: 'quote.pdf', mime: 'application/pdf', bytes: 1024, extra: true },
			{ id: 'f2', name: 'huge.bin', mime: 'application/octet-stream', bytes: 25 * 1024 * 1024 },
			{ id: '', name: 'empty-id.txt', mime: 'text/plain', bytes: 10 },
			{ id: 'f3', name: 'missing-bytes.txt', mime: 'text/plain' },
			null,
			'not-an-object'
		];
		expect(files_of(raw)).toEqual([{ id: 'f1', name: 'quote.pdf', mime: 'application/pdf' }]);
		expect(files_of(raw, { max_bytes: 512 })).toEqual([]);
		expect(files_of(null)).toEqual([]);
		expect(files_of({})).toEqual([]);
	});
});
