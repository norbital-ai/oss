// Effects and automations send notices through ctx.notify. Recipient expansion and attachment preparation
// belong here; the captured notice writer queues each inbox push and connection delivery with its inserted row.
import { memberTeams } from '../identity/teams.ts';
import { Clock, Effect, Schema } from 'effect';
import { CONVERT_TARGETS, DbError } from '@norbital-ai/host-api';
import { LIMITS, type RowData } from '../contracts.ts';
import type { EngineManifest } from '../manifest.ts';
import { teamGraph } from '../identity/graph.ts';
import { TenantDb, type TenantDbShape } from '../db/tenant-db.ts';
import { sql } from '../db/sql.ts';
import { decodeRows } from '../db/rows.ts';
import { stableId } from '../conversations/store.ts';
import { Captured, capturedFields } from '../db/captured.ts';
import { Live } from '../services.ts';
import { FuselageError } from '../../protocol/errors.ts';
import { NoticeI18n, NoticeLink } from '../../protocol/schema.ts';
import { is_safe_notice_path, is_safe_notice_url, notice_url } from '../../protocol/wire.ts';
import { NoticeTextSchema, normalizeNoticeText, renderNoticeForLocale } from './i18n.ts';
import { NOTICE_DELIVER } from './queue.ts';
import { convertDocument } from '../facilities.ts';
import type { ApprovalRecipients } from '../../protocol/effect-events.ts';
import { conversationOf, definitionOf } from '../integrations/instances.ts';

const Recipient = Schema.Union([
	Schema.Literals(['requester', 'approvers']),
	Schema.Struct({ team: Schema.NonEmptyString }),
	Schema.Struct({ user: Schema.NonEmptyString }),
	Schema.Struct({ policy: Schema.NonEmptyString })
]);
const Source = Schema.Union([
	Schema.Struct({ markdown: Schema.String }),
	Schema.Struct({ html: Schema.String })
]);
const Document = Schema.Struct({
	document: Source,
	to: Schema.Literals(CONVERT_TARGETS),
	name: Schema.String
});
const FileLink = Schema.Struct({ id: Schema.String, name: Schema.String, mime: Schema.String });
const InputNoticeLink = Schema.Union([
	Schema.Struct({
		model: Schema.NonEmptyString,
		id: Schema.NonEmptyString,
		label: Schema.optionalKey(NoticeTextSchema)
	}),
	Schema.Struct({
		path: Schema.NonEmptyString,
		label: Schema.optionalKey(NoticeTextSchema)
	}),
	Schema.Struct({
		url: Schema.NonEmptyString,
		label: Schema.optionalKey(NoticeTextSchema)
	})
]);
const Notice = Schema.Struct({
	title: NoticeTextSchema,
	description: Schema.optionalKey(NoticeTextSchema),
	to: Schema.Array(Recipient),
	via: Schema.optionalKey(Schema.Array(Schema.String)),
	attachments: Schema.optionalKey(Schema.Array(Schema.Union([FileLink, Document]))),
	link: Schema.optionalKey(InputNoticeLink),
	once: Schema.optionalKey(Schema.String)
});
type Notice = typeof Notice.Type;
const decodeNotices = Schema.decodeUnknownEffect(Schema.Array(Notice), { onExcessProperty: 'error' });
type Attachment = NonNullable<Notice['attachments']>[number];
/** A recipient the inbox fan-out matches: `'requester'` and `'approvers'` are expanded first. */
type Addressee = { team: string } | { user: string } | { policy: string };
/** One `noticeInsert` row. */
export type NoticeInsert = {
	id: string;
	to: readonly Addressee[];
	via: readonly string[];
	/** Also email each member recipient through the host's mail port (`via: ['email']`). */
	email: boolean;
	/** Also SMS each member recipient through the host's SMS port (subscribed alerts). */
	sms?: boolean;
	title: string;
	body: string | null;
	link: NoticeLink | null;
	i18n?: NoticeI18n;
	/** The dedupe key: the author's `once`, else the notice's own id, so a retried run inserts nothing twice. */
	once: string;
	attachments: readonly Attachment[];
	/** The member whose action raised the notice: a team or policy recipient never reaches them, a `{ user }` one does. */
	skip?: string;
};
export type NoticeContext = {
	readonly manifest: EngineManifest;
	/** The notices' id prefix, stable per event or call (`<prefix>:<index>`). */
	readonly id: string;
	/** Where a notice without `link` points. */
	readonly link?: NoticeLink | undefined;
	/** An approval event's requester and current approvers; elsewhere `'requester'` and `'approvers'` reach nobody. */
	readonly approval?:
		{ readonly requester: string | null; readonly approvers: typeof ApprovalRecipients.Type } | undefined;
	/** The member whose action raised the notices (`NoticeInsert.skip`); none when the system raised them. */
	readonly skip?: string | undefined;
};

/** Notices as an author returns them (one or a list) → `noticeInsert` rows, recipients expanded and checked. */
export const noticeRows = Effect.fn('Fuselage.noticeRows')(function* (
	notices: unknown,
	ctx: NoticeContext
) {
	const list = yield* decodeNotices(Array.isArray(notices) ? notices : [notices]).pipe(
		Effect.mapError((error) =>
			FuselageError.make(
				'invalid_input',
				'guest',
				`a notice is { title, description?, to: [recipient], via?, attachments?, link?, once? }: ${error.message}`,
				error
			)
		)
	);
	if (list.length > LIMITS.changesPerAct)
		return yield* Effect.fail(FuselageError.make('too_large', 'guest', 'too many notices at once'));
	const channelsOf = (notice: Notice) => (notice.via ?? []).filter((channel) => channel !== 'email');
	const channels = [...new Set(list.flatMap(channelsOf))];
	const accounts = channels.length === 0 ? [] : yield* (yield* TenantDb).rows(
		Schema.Struct({ id: Schema.String, integration: Schema.String, owner: Schema.NullOr(Schema.String) }),
		{ text: 'SELECT id,integration,owner FROM sys_integration WHERE id IN (SELECT jsonb_array_elements_text($1::jsonb))',
			params: [JSON.stringify(channels)] }
	);
	const byId = new Map(accounts.map((account) => [account.id, account]));
	const requester = ctx.approval?.requester ?? null;
	const graph = yield* teamGraph(yield* TenantDb);
	const expand = (to: Notice['to'][number]): Addressee[] =>
		to === 'requester'
			? requester === null
				? []
				: [{ user: requester }]
			: to === 'approvers'
				? [
						...(ctx.approval?.approvers.teams ?? []).map((team) => ({ team })),
						...(ctx.approval?.approvers.users ?? []).map((user) => ({ user }))
					]
				: [to];
	const rows: NoticeInsert[] = [];
	for (const [index, notice] of list.entries()) {
		if (notice.to.length === 0)
			return yield* Effect.fail(
				FuselageError.make('invalid_input', 'guest', 'a notice names at least one recipient')
			);
		const to = [...new Map(notice.to.flatMap(expand).map((r) => [JSON.stringify(r), r])).values()];
		const unknown = to.find(
			(r) =>
				('team' in r && !Object.hasOwn(graph.teams, r.team)) ||
				('policy' in r && !Object.hasOwn(ctx.manifest.policies, r.policy))
		);
		if (unknown !== undefined)
			return yield* Effect.fail(
				FuselageError.make(
					'invalid_input',
					'guest',
					`a notice names ${JSON.stringify(unknown)}: no such team or policy in this workspace`
				)
			);
		if (to.length === 0) continue;
		for (const channel of channelsOf(notice)) {
			const account = byId.get(channel);
			const definition = account === undefined ? undefined : definitionOf(ctx.manifest, account.integration);
			if (account === undefined || account.owner !== null || definition === undefined || conversationOf(definition) === undefined)
				return yield* Effect.fail(
					FuselageError.make(
						'invalid_input',
						'guest',
						`A notice channel '${channel}' must be 'email' or name a conversation connection.`
					)
				);
		}
		if (notice.link !== undefined) {
			if ('path' in notice.link && !is_safe_notice_path(notice.link.path))
				return yield* Effect.fail(
					FuselageError.make('invalid_input', 'guest', `A notice link path must start with '/'.`)
				);
			if ('url' in notice.link && !is_safe_notice_url(notice.link.url))
				return yield* Effect.fail(
					FuselageError.make('invalid_input', 'guest', `A notice link url must start with 'http://' or 'https://'.`)
				);
		}
		const id = `${ctx.id}:${index}`;
		const titlePart = normalizeNoticeText(ctx.manifest, notice.title);
		const bodyPart =
			notice.description === undefined ? undefined : normalizeNoticeText(ctx.manifest, notice.description);
		const labelPart =
			notice.link?.label === undefined ? undefined : normalizeNoticeText(ctx.manifest, notice.link.label);
		const resolvedLink: NoticeLink | null =
			notice.link === undefined
				? (ctx.link ?? null)
				: labelPart === undefined
					? 'model' in notice.link
						? { model: notice.link.model, id: notice.link.id }
						: 'path' in notice.link
							? { path: notice.link.path }
							: { url: notice.link.url }
					: 'model' in notice.link
						? { model: notice.link.model, id: notice.link.id, label: labelPart.text }
						: 'path' in notice.link
							? { path: notice.link.path, label: labelPart.text }
							: { url: notice.link.url, label: labelPart.text };
		const i18n: NoticeI18n | undefined =
			titlePart.payload !== undefined || bodyPart?.payload !== undefined || labelPart?.payload !== undefined
				? {
						...(titlePart.payload === undefined ? {} : { title: titlePart.payload }),
						...(bodyPart?.payload === undefined ? {} : { body: bodyPart.payload }),
						...(labelPart?.payload === undefined ? {} : { label: labelPart.payload })
					}
				: undefined;
		rows.push({
			id,
			to,
			via: [...new Set(channelsOf(notice))],
			email: notice.via?.includes('email') === true,
			title: titlePart.text,
			body: bodyPart?.text ?? null,
			link: resolvedLink,
			...(i18n === undefined ? {} : { i18n }),
			once: notice.once ?? id,
			attachments: notice.attachments ?? [],
			...(ctx.skip === undefined ? {} : { skip: ctx.skip })
		});
	}
	return rows;
});

/** A document attachment converted into a file the notification delivery owns; a stored file stays as it is. */
const attached = (attachment: Attachment) =>
	'document' in attachment
		? convertDocument(attachment.document, {
				to: attachment.to,
				name: attachment.name,
				for: NOTICE_DELIVER
			}).pipe(
				Effect.map((file): Attachment => ({ id: file.id, name: file.name, mime: file.mime })),
				Effect.mapError((error) =>
					FuselageError.make(
						error._tag === 'Unavailable' ? 'unavailable' : error.kind,
						'facility',
						error._tag === 'Unavailable' ? error.reason : error.message
					)
				)
			)
		: Effect.succeed(attachment);

/** Converts queued document attachments at inbox or channel delivery; retries reuse persisted file references. */
export const prepareNoticeFiles = Effect.fn('Fuselage.prepareNoticeFiles')(function* (
	ids: readonly string[]
) {
	if (ids.length === 0) return;
	const db = yield* TenantDb,
		live = yield* Live;
	const rows = yield* db.rows(
		Schema.Struct({
			id: Schema.String,
			attachments: Schema.Array(Schema.Union([FileLink, Document]))
		}),
		{
			text: `SELECT id, coalesce(attachments, '[]'::jsonb) AS attachments FROM sys_notification WHERE id IN (SELECT jsonb_array_elements_text($1::jsonb))`,
			params: [JSON.stringify(ids)]
		}
	);
	const converted = yield* Effect.forEach(
		rows.filter((row) => row.attachments.some((attachment) => 'document' in attachment)),
		(row) =>
			Effect.map(Effect.forEach(row.attachments, attached), (attachments) => ({
				id: row.id,
				attachments,
				before: row.attachments
			}))
	);
	if (converted.length === 0) return;
	// every converted notice in one statement, each only while it still holds the attachments read
	const captured = yield* db.returning(Captured, {
		text: `UPDATE sys_notification n SET attachments = v.attachments FROM jsonb_to_recordset($1::jsonb) AS v(id text, attachments jsonb, before jsonb)
	WHERE n.id = v.id AND n.attachments = v.before RETURNING ${capturedFields("'sys_notification'")}`,
		params: [JSON.stringify(converted)]
	});
	live.publish(captured);
});


const StoredAddressee = Schema.Union([
	Schema.Struct({ team: Schema.NonEmptyString }),
	Schema.Struct({ user: Schema.NonEmptyString }),
	Schema.Struct({ policy: Schema.NonEmptyString })
]);
const StoredRecipient = Schema.Struct({
	channel: Schema.String,
	recipients: Schema.Array(StoredAddressee),
	/** The member whose action raised the notice, whom its team and policy recipients do not include (`noticeInsert`). */
	skip: Schema.optionalKey(Schema.String),
	i18n: Schema.optionalKey(NoticeI18n)
});
const StoredAttachments = Schema.Array(Schema.Union([FileLink, Document]));

/**
 * The messages channel notices send (`notifications.deliver`): one per recipient member with a handle on the channel's
 * conversation, each under a stable id, so `ctx.notify` answers them before delivery and a retried delivery queues none
 * twice. `ids` are channel notice rows (`member IS NULL`); an inbox row is skipped.
 */
export const notice_sends = Effect.fn('Fuselage.noticeSends')(function* (
	m: EngineManifest,
	db: TenantDbShape,
	ids: readonly string[],
	publicUrl?: string
) {
	const graph = yield* teamGraph(db),
		signupPolicies = m.workspace.signup?.policies ?? [];
	const [notes, users] = yield* db.read([
		sql(
			`SELECT n.id,n.recipient,n.title,n.body,n.link,coalesce(n.attachments,'[]'::jsonb) AS attachments,i.integration,i.owner
			FROM sys_notification n LEFT JOIN sys_integration i ON i.id=n.recipient->>'channel'
			WHERE n.member IS NULL AND n.id IN (SELECT jsonb_array_elements_text($1::jsonb))`,
			JSON.stringify(ids)
		),
		sql(
			`SELECT u.id, u.email, u.phone, u.telegram, u.slack, u.discord, u.preferences->>'locale' AS locale, ${memberTeams(m.workspace, '$1')} AS teams, u.signup FROM sys_user u WHERE u.active AND u.kind IN ('staff', 'external')`,
			...(m.workspace.memberships === undefined ? [] : [new Date(yield* Clock.currentTimeMillis).toISOString()])
		)
	]);
	if (notes === undefined || users === undefined)
		return yield* Effect.fail(DbError.make('XX000', 'The database did not answer the notification delivery reads.'));
	const notices = yield* decodeRows(Schema.Struct({
		id: Schema.String, recipient: StoredRecipient, title: Schema.String,
		body: Schema.NullOr(Schema.String), link: Schema.NullOr(NoticeLink), attachments: StoredAttachments,
		integration: Schema.NullOr(Schema.String), owner: Schema.NullOr(Schema.String)
	}), notes);
	const recipients = yield* decodeRows(Schema.Struct({
		id: Schema.String, email: Schema.NullOr(Schema.String), phone: Schema.NullOr(Schema.String),
		telegram: Schema.NullOr(Schema.String), slack: Schema.NullOr(Schema.String), discord: Schema.NullOr(Schema.String),
		locale: Schema.NullOr(Schema.String),
		teams: Schema.Array(Schema.String), signup: Schema.Boolean
	}), users);
	const sends: { readonly slot: string; readonly message: RowData; readonly id: string }[] = [];
	let skipped = 0;
	for (const n of notices) {
		const slot = n.recipient.channel,
			list = n.recipient.recipients;
		const def = n.integration === null ? undefined : definitionOf(m, n.integration);
		const conv = def === undefined ? undefined : conversationOf(def);
		if (n.owner !== null || def === undefined || conv === undefined) {
			skipped++;
			continue;
		}
		const members = recipients.filter((u) =>
			list.some((r) =>
				'user' in r
					? r.user === u.id
					: u.id !== n.recipient.skip &&
						('team' in r
							? u.teams.includes(r.team)
							: u.teams.some((team) => (graph.teams[team]?.policies ?? []).includes(r.policy)) ||
								(u.signup && signupPolicies.includes(r.policy)))
			)
		);
		const resolvedUrl =
			n.link === null
				? null
				: 'url' in n.link && is_safe_notice_url(n.link.url)
					? n.link.url
					: publicUrl !== undefined && publicUrl !== ''
						? notice_url(publicUrl, n.link)
						: null;
		for (const u of members) {
			// the member's handle of the conversation's kind (a phone as its digits), at the driver's `address`
			const own = conv.handle === null ? null : u[conv.handle],
				raw = typeof own !== 'string' ? '' : conv.handle === 'phone' ? own.replace(/\D/g, '') : own;
			const handle = raw === '' ? null : (conv.address ?? '{}').replace('{}', raw);
			if (typeof handle !== 'string' || handle === '') {
				skipped++;
				continue;
			}
			const localized = renderNoticeForLocale(
				m,
				u.locale,
				{ title: n.title, body: n.body, label: n.link?.label },
				n.recipient.i18n
			);
			const title = localized.title,
				bodyText = localized.body !== null && localized.body !== '' ? localized.body : title;
			const linkLine =
				resolvedUrl === null || bodyText.includes(resolvedUrl)
					? null
					: localized.label
						? `${localized.label}: ${resolvedUrl}`
						: resolvedUrl;
			const text = linkLine === null ? bodyText : `${bodyText}\n\n${linkLine}`;
			const chatText =
				bodyText === title
					? linkLine === null
						? title
						: `${title}\n\n${linkLine}`
					: linkLine === null
						? `${title}\n${bodyText}`
						: `${title}\n${bodyText}\n\n${linkLine}`;
			const message: RowData =
				conv.kind === 'email'
					? { to: [handle], subject: title, text, attachments: n.attachments }
					: {
							to: handle,
							text: chatText,
							attachments: n.attachments
						};
			sends.push({ slot, message, id: stableId('notice', n.id, u.id) });
		}
	}
	return { sends, skipped };
});
