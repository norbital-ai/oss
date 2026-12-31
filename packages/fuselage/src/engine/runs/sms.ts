import { Effect, Schema } from 'effect';
import { TenantDb } from '../db/tenant-db.ts';
import { LIMITS } from '../contracts.ts';
import { Transport } from '../ports.ts';
import { Activation, Manifest, type RunHandler } from '../services.ts';
import { type FacilityFailure, Port } from '@norbital-ai/host-api';
import { FuselageError } from '../../protocol/errors.ts';
import { NoticeI18n, NoticeLink } from '../../protocol/schema.ts';
import { notice_url } from '../../protocol/wire.ts';
import { renderNoticeForLocale } from '../notifications/i18n.ts';
import { WorkspaceNotices } from '../notifications/workspace.ts';
import { retryOnly } from './queue.ts';

const Input = Schema.Struct({ ids: Schema.Array(Schema.String) });
const NoticeRow = Schema.Struct({
	id: Schema.String,
	title: Schema.String,
	body: Schema.NullOr(Schema.String),
	link: Schema.NullOr(NoticeLink),
	i18n: Schema.NullOr(NoticeI18n),
	name: Schema.String,
	phone: Schema.NullOr(Schema.String),
	locale: Schema.NullOr(Schema.String)
});
const WorkspaceRow = Schema.Struct({ name: Schema.NullOr(Schema.String) });

const E164 = /^\+[1-9]\d{7,14}$/;
export const isDeliverablePhone = (phone: string): boolean => E164.test(phone.trim());

const cleanLine = (value: string) => value.replace(/\s+/g, ' ').trim();
const clamp = (value: string, max: number) =>
	value.length <= max ? value : `${value.slice(0, max - 1).trimEnd()}…`;

/** Typographic marks outside a text's 7-bit alphabet: one of them sends the whole message as UCS-2, in twice the parts. */
const PLAIN: Readonly<Record<string, string>> = {
	'·': '-',
	'…': '...',
	'–': '-',
	'—': '-',
	'‘': "'",
	'’': "'",
	'“': '"',
	'”': '"'
};
const renderNoticeSms = (
	workspace: string,
	title: string,
	body: string | null,
	link: string
): string => {
	const brand = cleanLine(workspace) || 'Norbital';
	const heading = cleanLine(title);
	const detail = body === null ? '' : cleanLine(body);
	const summary =
		detail === '' || detail === heading ? heading : `${heading}: ${clamp(detail, 140)}`;
	const raw = `[${brand}] ${summary}`;
	// Preserve Chinese/Unicode punctuation when the SMS already requires UCS-2 (e.g. contains Hanzi).
	const base = /[^\x00-\x7f·…–—‘’“”]/.test(raw)
		? raw
		: raw.replace(/[·…–—‘’“”]/g, (mark) => PLAIN[mark] ?? mark);
	return detail.includes(link) ? base : `${base}\n${link}`;
};

/**
 * Texts each inbox notification of a member with SMS switched on, via the host's transactional SMS port; its retry
 * texts only the notices whose send failed transiently. A member without a mobile number a text reaches, or a send the
 * port refuses for good, is told to administrators (`WorkspaceNotices.undelivered`): nothing goes out elsewhere instead.
 */
export const notice_sms = Effect.gen(function* () {
	const db = yield* TenantDb,
		transport = yield* Transport,
		activation = yield* Activation,
		manifest = yield* Manifest,
		notices = yield* WorkspaceNotices;
	const run: RunHandler = (input, attempt) =>
		Effect.gen(function* () {
			const body = yield* Schema.decodeUnknownEffect(Input)(input).pipe(
				Effect.mapError(() =>
					FuselageError.make('invalid_input', 'decode', 'an SMS notice run needs notice ids')
				)
			);
			if (body.ids.length === 0) return { sent: 0, failed: 0 };
			const [rows, workspaces] = yield* Effect.all([
				db.rows(NoticeRow, {
					text: `SELECT n.id, n.title, n.body, n.link, n.recipient->'i18n' AS i18n, coalesce(nullif(u.name, ''), u.id) AS name, u.phone, u.preferences->>'locale' AS locale
FROM sys_notification n
JOIN sys_user u ON u.id = n.member AND u.active
WHERE n.id = ANY(ARRAY(SELECT jsonb_array_elements_text($1::jsonb)))
ORDER BY u.id, n.id`,
					params: [JSON.stringify(body.ids)]
				}),
				db.rows(WorkspaceRow, { text: 'SELECT name FROM sys_workspace LIMIT 1', params: [] })
			]);
			const workspaceName = workspaces[0]?.name ?? '';
			let sent = 0,
				failed = 0,
				transient = 0;
			let retry: FacilityFailure | undefined;
			const owed: string[] = [];
			let undelivered: string | undefined;
			for (const row of rows) {
				const phone = row.phone?.trim() ?? '';
				if (!isDeliverablePhone(phone)) {
					failed++;
					undelivered ??= `'${row.title}' was not texted to ${row.name}: they have no mobile number that can receive texts.`;
					continue;
				}
				const link = notice_url(activation.public_url, row.link);
				const localized = renderNoticeForLocale(
					manifest,
					row.locale,
					{ title: row.title, body: row.body },
					row.i18n
				);
				const text = renderNoticeSms(workspaceName, localized.title, localized.body, link);
				const result = yield* transport
					.send({ _tag: 'Sms', to: phone, text })
					.pipe(Port.call('sms', LIMITS.callMs.http), Effect.result);
				if (result._tag === 'Success') sent++;
				else {
					failed++;
					const error = result.failure;
					if (
						error._tag === 'FacilityFailure' &&
						(error.kind === 'upstream' || error.kind === 'timeout' || error.kind === 'rate_limited')
					) {
						transient++;
						retry ??= error;
						owed.push(row.id);
					} else undelivered ??= `'${row.title}' was not texted to ${row.name}: ${error.message}`;
					yield* Effect.logWarning('Inbox SMS delivery failed', {
						notice: row.id,
						kind: error._tag === 'Unavailable' ? 'unavailable' : error.kind,
						message: error.message,
						...(error._tag === 'FacilityFailure' && error.status !== undefined
							? { status: error.status }
							: {})
					});
				}
			}
			if (undelivered !== undefined) yield* notices.undelivered('SMS', undelivered);
			if (retry !== undefined) {
				yield* retryOnly(db, attempt.id, owed);
				return yield* FuselageError.make(
					retry.kind,
					'facility',
					`Inbox SMS: ${sent} accepted, ${failed - transient} permanent failures, ${transient} transient failures.`,
					{ sent, failed, transient, failure: retry }
				);
			}
			return { sent, failed };
		});
	return run;
});
