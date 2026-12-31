import { Effect, Schema } from 'effect';
import { TenantDb } from '../db/tenant-db.ts';
import { LIMITS } from '../contracts.ts';
import { Transport } from '../ports.ts';
import { Activation, Manifest, type RunHandler } from '../services.ts';
import { type FacilityFailure, Port } from '@norbital-ai/host-api';
import { FuselageError } from '../../protocol/errors.ts';
import { NoticeI18n, NoticeLink } from '../../protocol/schema.ts';
import {
	noticePlainText,
	parseNoticeBlocks,
	parseNoticeInline,
	stripInlineMarkup
} from '../../protocol/notice-format.ts';
import { notice_url } from '../../protocol/wire.ts';
import { renderNoticeForLocale } from '../notifications/i18n.ts';
import { WorkspaceNotices } from '../notifications/workspace.ts';
import { retryOnly } from './queue.ts';

const Input = Schema.Struct({
	ids: Schema.Array(Schema.String),
	settled: Schema.optionalKey(Schema.Struct({ sent: Schema.Int, failed: Schema.Int }))
});
const NoticeRow = Schema.Struct({
	id: Schema.String,
	title: Schema.String,
	body: Schema.NullOr(Schema.String),
	link: Schema.NullOr(NoticeLink),
	i18n: Schema.NullOr(NoticeI18n),
	name: Schema.String,
	email: Schema.NullOr(Schema.String),
	locale: Schema.NullOr(Schema.String)
});
const WorkspaceRow = Schema.Struct({ name: Schema.NullOr(Schema.String) });

/** RFC 2606 reserved domains never route to a real mailbox; skip them so live mail providers do not bounce. */
const PLACEHOLDER_DOMAIN = /(?:^|\.)(?:invalid|example|test|localhost|example\.(?:com|net|org))$/i;

export const isDeliverableEmail = (email: string): boolean => {
	const at = email.lastIndexOf('@');
	if (at <= 0 || at === email.length - 1) return false;
	return !PLACEHOLDER_DOMAIN.test(email.slice(at + 1).trim());
};

const escapeHtml = (value: string) =>
	value
		.replaceAll('&', '&amp;')
		.replaceAll('<', '&lt;')
		.replaceAll('>', '&gt;')
		.replaceAll('"', '&quot;')
		.replaceAll("'", '&#39;');

const cleanLine = (value: string) => value.replaceAll('\r', ' ').replaceAll('\n', ' ').trim();

const renderInlineHtml = (value: string): string =>
	parseNoticeInline(value)
		.map((part) => {
			switch (part.kind) {
				case 'badge':
					return `<span style="display:inline-block;padding:1px 7px;margin:0 4px 2px 0;background:#f4f4f5;border:1px solid #d4d4d8;border-radius:9999px;font-size:12px;font-weight:500;line-height:18px;color:#27272a;vertical-align:middle;white-space:nowrap">${escapeHtml(part.text)}</span>`;
				case 'strong':
					return `<strong style="font-weight:600;color:#18181b">${escapeHtml(part.text)}</strong>`;
				case 'link': {
					const href = escapeHtml(part.href);
					return `<a href="${href}" style="color:#18181b;text-decoration:underline">${escapeHtml(part.text)}</a>`;
				}
				case 'text':
					return escapeHtml(part.text);
			}
		})
		.join('');

const renderBodyHtml = (body: string): string =>
	parseNoticeBlocks(body)
		.map((block, index) => {
			const top = index === 0 ? '0' : '12px';
			switch (block.kind) {
				case 'heading':
					return `<p style="margin:${index === 0 ? '0' : '16px'} 0 6px;font-size:13px;font-weight:600;line-height:18px;color:#18181b">${renderInlineHtml(block.text)}</p>`;
				case 'paragraph':
					return `<p style="margin:${top} 0 8px;font-size:14px;line-height:21px;color:#3f3f46">${block.lines.map(renderInlineHtml).join('<br>')}</p>`;
				case 'list':
					return `<ul style="margin:${top} 0 10px;padding:0 0 0 18px;font-size:14px;line-height:21px;color:#3f3f46">${block.items
						.map((item) => `<li style="margin:0 0 4px">${renderInlineHtml(item)}</li>`)
						.join('')}</ul>`;
				case 'table': {
					const head = block.headers
						.map((header, col) => {
							const align = block.alignments[col] ?? 'left';
							return `<th align="${align}" style="padding:7px 10px;background:#f4f4f5;border-top:1px solid #e4e4e7;border-bottom:1px solid #e4e4e7;font-size:12px;font-weight:600;line-height:16px;color:#52525b;text-align:${align};white-space:nowrap">${renderInlineHtml(header)}</th>`;
						})
						.join('');
					const rows = block.rows
						.map(
							(row) =>
								`<tr>${row
									.map((cell, col) => {
										const align = block.alignments[col] ?? 'left';
										return `<td align="${align}" style="padding:8px 10px;border-bottom:1px solid #f4f4f5;font-size:13px;line-height:19px;color:#27272a;text-align:${align};vertical-align:top${align === 'right' ? ';font-variant-numeric:tabular-nums;white-space:nowrap' : ''}">${renderInlineHtml(cell)}</td>`;
									})
									.join('')}</tr>`
						)
						.join('');
					return `<table role="table" width="100%" cellpadding="0" cellspacing="0" border="0" style="width:100%;border-collapse:collapse;margin:${top} 0 12px"><thead><tr>${head}</tr></thead><tbody>${rows}</tbody></table>`;
				}
			}
		})
		.join('');

export const renderNoticeMail = (
	workspace: string,
	title: string,
	body: string | null,
	link: string,
	ctaLabel?: string,
	locale?: string | null
) => {
	const isZh = locale?.toLowerCase().startsWith('zh') === true;
	const fallbackCta = isZh ? '在工作区中打开' : 'Open in workspace';
	const brand = cleanLine(workspace) || 'Norbital';
	const rawHeading = cleanLine(title);
	const plainHeading = cleanLine(stripInlineMarkup(rawHeading));
	const cta = ctaLabel ? cleanLine(ctaLabel) || fallbackCta : fallbackCta;
	const subject = `[${brand}] ${plainHeading}`;
	const plainBody = body ? noticePlainText(body) : null;
	const text = [
		plainHeading,
		...(plainBody ? [plainBody] : []),
		...(body?.includes(link) ? [] : [`${cta}: ${link}`])
	].join('\n\n');
	const escapedBrand = escapeHtml(brand);
	const renderedTitle = renderInlineHtml(rawHeading);
	const renderedBody = body ? renderBodyHtml(body) : null;
	const escapedLink = escapeHtml(link);
	const escapedCta = escapeHtml(cta);
	const html = `<!DOCTYPE html>
<html lang="${isZh ? 'zh' : 'en'}"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="color-scheme" content="light"><meta name="supported-color-schemes" content="light"><title>${escapeHtml(plainHeading)}</title></head>
<body style="margin:0;padding:0;background:#f4f4f5;color:#18181b">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="width:100%;background:#f4f4f5"><tr><td style="padding:12px">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="width:100%;background:#ffffff;border:1px solid #e4e4e7;border-radius:8px">
<tr><td style="padding:20px 24px 0;font-family:-apple-system,'Segoe UI',Helvetica,Arial,sans-serif;font-size:15px;font-weight:700;color:#18181b">${escapedBrand}</td></tr>
<tr><td style="padding:12px 24px 8px;font-family:-apple-system,'Segoe UI',Helvetica,Arial,sans-serif;font-size:17px;font-weight:600;line-height:24px;color:#18181b">${renderedTitle}</td></tr>
${renderedBody === null ? '' : `<tr><td style="padding:4px 24px 12px;font-family:-apple-system,'Segoe UI',Helvetica,Arial,sans-serif;font-size:14px;line-height:21px;color:#3f3f46">${renderedBody}</td></tr>`}
<tr><td style="padding:8px 24px 20px"><a href="${escapedLink}" style="display:inline-block;padding:10px 18px;background:#18181b;color:#ffffff;text-decoration:none;border-radius:6px;font-family:-apple-system,'Segoe UI',Helvetica,Arial,sans-serif;font-size:14px;font-weight:500">${escapedCta}</a></td></tr>
</table></td></tr></table></body></html>`;
	return { subject, text, html };
};

/**
 * Emails each inbox notification of a member with email switched on, via the host's transactional mail port; its retry
 * emails only the notices whose send failed transiently. A member without an address mail reaches, or a send the port
 * refuses for good, is told to administrators (`WorkspaceNotices.undelivered`): nothing goes out elsewhere instead.
 */
export const notice_mail = Effect.gen(function* () {
	const db = yield* TenantDb,
		transport = yield* Transport,
		activation = yield* Activation,
		manifest = yield* Manifest,
		notices = yield* WorkspaceNotices;
	const run: RunHandler = (input, attempt) =>
		Effect.gen(function* () {
			const body = yield* Schema.decodeUnknownEffect(Input)(input).pipe(
				Effect.mapError(() =>
					FuselageError.make('invalid_input', 'decode', 'a mail notice run needs notice ids')
				)
			);
			if (body.ids.length === 0) return body.settled ?? { sent: 0, failed: 0 };
			const [rows, workspaces] = yield* Effect.all([
				db.rows(NoticeRow, {
					text: `SELECT n.id, n.title, n.body, n.link, n.recipient->'i18n' AS i18n, coalesce(nullif(u.name, ''), u.id) AS name, u.email, u.preferences->>'locale' AS locale
FROM sys_notification n
JOIN sys_user u ON u.id = n.member AND u.active
WHERE n.id = ANY(ARRAY(SELECT jsonb_array_elements_text($1::jsonb)))
ORDER BY u.id, n.id`,
					params: [JSON.stringify(body.ids)]
				}),
				db.rows(WorkspaceRow, { text: 'SELECT name FROM sys_workspace LIMIT 1', params: [] })
			]);
			const workspaceName = workspaces[0]?.name ?? '';
			let sent = body.settled?.sent ?? 0,
				failed = body.settled?.failed ?? 0,
				transient = 0;
			let retry: FacilityFailure | undefined;
			const owed: string[] = [];
			let undelivered: string | undefined;
			for (const row of rows) {
				if (row.email === null || !isDeliverableEmail(row.email)) {
					failed++;
					undelivered ??= `'${row.title}' was not emailed to ${row.name}: they have no email address that can receive mail.`;
					continue;
				}
				const link = notice_url(activation.public_url, row.link);
				const localized = renderNoticeForLocale(
					manifest,
					row.locale,
					{ title: row.title, body: row.body, label: row.link?.label },
					row.i18n
				);
				const rendered = renderNoticeMail(
					workspaceName,
					localized.title,
					localized.body,
					link,
					localized.label,
					row.locale ?? manifest.workspace.locale
				);
				const result = yield* transport
					.send({
						_tag: 'Mail',
						to: row.email,
						subject: rendered.subject,
						text: rendered.text,
						html: rendered.html,
						link
					})
					.pipe(Port.call('email', LIMITS.callMs.http), Effect.result);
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
					} else undelivered ??= `'${row.title}' was not emailed to ${row.name}: ${error.message}`;
					yield* Effect.logWarning('Inbox email delivery failed', {
						notice: row.id,
						kind: error._tag === 'Unavailable' ? 'unavailable' : error.kind,
						message: error.message,
						...(error._tag === 'FacilityFailure' && error.status !== undefined
							? { status: error.status }
							: {})
					});
				}
			}
			if (undelivered !== undefined) yield* notices.undelivered('Email', undelivered);
			if (retry !== undefined) {
				yield* retryOnly(db, attempt.id, owed, { sent, failed: failed - transient });
				return yield* FuselageError.make(
					retry.kind,
					'facility',
					`Inbox email: ${sent} accepted, ${failed - transient} permanent failures, ${transient} transient failures.`,
					{ sent, failed, transient, failure: retry }
				);
			}
			return { sent, failed };
		});
	return run;
});
