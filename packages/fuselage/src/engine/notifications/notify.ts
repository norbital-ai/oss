// Effects and automations send notices through ctx.notify. Recipient expansion and attachment preparation
// belong here; the captured notice writer queues each inbox push and each delivery on a channel its member switched on.
import { Effect, Schema } from 'effect';
import { CONVERT_TARGETS } from '@norbital-ai/host-api';
import { LIMITS, type RowData } from '../contracts.ts';
import type { EngineManifest } from '../manifest.ts';
import { teamGraph } from '../identity/graph.ts';
import { TenantDb, type TenantDbShape } from '../db/tenant-db.ts';
import { stableId } from '../conversations/store.ts';
import { Captured, capturedFields } from '../db/captured.ts';
import { Live } from '../services.ts';
import { FuselageError } from '../../protocol/errors.ts';
import { NoticeI18n, NoticeLink } from '../../protocol/schema.ts';
import { is_safe_notice_path, is_safe_notice_url, notice_url } from '../../protocol/wire.ts';
import { NoticeTextSchema, normalizeNoticeText, renderNoticeForLocale } from './i18n.ts';
import { NOTICE_DELIVER } from './queue.ts';
import { convertDocument } from '../facilities.ts';
import { ConnectionState } from '../../decl/runtime/connection.ts';
import type { HandleKind } from '../../decl/runtime/integration.ts';
import { conversationOf, definitionOf } from '../integrations/instances.ts';

const Recipient = Schema.Union([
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
	attachments: Schema.optionalKey(Schema.Array(Schema.Union([FileLink, Document]))),
	link: Schema.optionalKey(InputNoticeLink),
	once: Schema.optionalKey(Schema.String)
});
type Notice = typeof Notice.Type;
const decodeNotices = Schema.decodeUnknownEffect(Schema.Array(Notice), {
	onExcessProperty: 'error'
});
type Attachment = NonNullable<Notice['attachments']>[number];
/** A recipient the inbox fan-out matches. */
type Addressee = { team: string } | { user: string } | { policy: string };
/** One `noticeInsert` row. */
export type NoticeInsert = {
	id: string;
	to: readonly Addressee[];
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
	/** The notices' id prefix, stable per call (`<prefix>:<index>`). */
	readonly id: string;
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
				`a notice is { title, description?, to: [recipient], attachments?, link?, once? }: ${error.message}`,
				error
			)
		)
	);
	if (list.length > LIMITS.changesPerAct)
		return yield* Effect.fail(FuselageError.make('too_large', 'guest', 'too many notices at once'));
	const graph = yield* teamGraph(yield* TenantDb);
	const rows: NoticeInsert[] = [];
	for (const [index, notice] of list.entries()) {
		if (notice.to.length === 0)
			return yield* Effect.fail(
				FuselageError.make('invalid_input', 'guest', 'a notice names at least one recipient')
			);
		const to = [...new Map(notice.to.map((r) => [JSON.stringify(r), r])).values()];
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
		if (notice.link !== undefined) {
			if ('path' in notice.link && !is_safe_notice_path(notice.link.path))
				return yield* Effect.fail(
					FuselageError.make('invalid_input', 'guest', `A notice link path must start with '/'.`)
				);
			if ('url' in notice.link && !is_safe_notice_url(notice.link.url))
				return yield* Effect.fail(
					FuselageError.make(
						'invalid_input',
						'guest',
						`A notice link url must start with 'http://' or 'https://'.`
					)
				);
		}
		const id = `${ctx.id}:${index}`;
		const titlePart = normalizeNoticeText(ctx.manifest, notice.title);
		const bodyPart =
			notice.description === undefined
				? undefined
				: normalizeNoticeText(ctx.manifest, notice.description);
		const labelPart =
			notice.link?.label === undefined
				? undefined
				: normalizeNoticeText(ctx.manifest, notice.link.label);
		const resolvedLink: NoticeLink | null =
			notice.link === undefined
				? null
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
			titlePart.payload !== undefined ||
			bodyPart?.payload !== undefined ||
			labelPart?.payload !== undefined
				? {
						...(titlePart.payload === undefined ? {} : { title: titlePart.payload }),
						...(bodyPart?.payload === undefined ? {} : { body: bodyPart.payload }),
						...(labelPart?.payload === undefined ? {} : { label: labelPart.payload })
					}
				: undefined;
		rows.push({
			id,
			to,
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

/** Converts queued document attachments at push or connection delivery; retries reuse persisted file references. */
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

const StoredAttachments = Schema.Array(Schema.Union([FileLink, Document]));
const Delivery = Schema.Struct({
	id: Schema.String,
	member: Schema.String,
	name: Schema.String,
	title: Schema.String,
	body: Schema.NullOr(Schema.String),
	link: Schema.NullOr(NoticeLink),
	i18n: Schema.NullOr(NoticeI18n),
	attachments: StoredAttachments,
	connection: Schema.String,
	connection_name: Schema.String,
	integration: Schema.String,
	notifies: Schema.Boolean,
	state: ConnectionState,
	email: Schema.NullOr(Schema.String),
	phone: Schema.NullOr(Schema.String),
	telegram: Schema.NullOr(Schema.String),
	slack: Schema.NullOr(Schema.String),
	discord: Schema.NullOr(Schema.String),
	linked: Schema.NullOr(Schema.String),
	locale: Schema.NullOr(Schema.String)
});
/** A notice that cannot go out on a connection switched on for its member, and why. */
export type Unreachable = {
	readonly connection: string;
	readonly name: string;
	readonly reason: string;
};
/** Why it cannot, in the words the connection's log and the administrators' alert show. */
const WHY = {
	unused: 'this connection is not used for notifications',
	paused: 'this connection is paused',
	unpaired: 'this connection is not paired',
	no_address: 'they have no address on this connection'
} as const;

/**
 * A member's address on a conversation connection: the account they linked there by code (`fus_channel_link`), else
 * their handle of the conversation's kind on their account (a phone as its digits), at the driver's `address`.
 */
export const addressOn = (
	conv: { readonly handle: HandleKind | null; readonly address?: string | undefined },
	member: { readonly [handle in HandleKind]: string | null } & { readonly linked: string | null }
): string | null => {
	const own = conv.handle === null ? null : member[conv.handle],
		raw =
			member.linked ?? (own === null ? '' : conv.handle === 'phone' ? own.replace(/\D/g, '') : own);
	return raw === '' ? null : (conv.address ?? '{}').replace('{}', raw);
};

/**
 * The messages inbox notices send on the connections switched on for their members (`notifications.deliver`), each
 * under a stable id, so a retried delivery queues none twice. A connection that no longer carries notifications, is
 * paused or not paired, or on which the member has no address, sends nothing and is told as `unreachable`: nothing goes
 * out elsewhere instead. One in error, or whose link is coming back, keeps its messages queued until it is connected.
 */
export const notice_sends = Effect.fn('Fuselage.noticeSends')(function* (
	m: EngineManifest,
	db: TenantDbShape,
	ids: readonly string[],
	publicUrl?: string
) {
	const rows = yield* db.rows(Delivery, {
		text: `SELECT n.id, n.member, coalesce(nullif(u.name, ''), u.email, u.id) AS name, n.title, n.body, n.link, n.recipient->'i18n' AS i18n,
	coalesce(n.attachments, '[]'::jsonb) AS attachments, i.id AS connection, i.name AS connection_name, i.integration, i.notifies, i.state,
	u.email, u.phone, u.telegram, u.slack, u.discord, l.handle AS linked, u.preferences->>'locale' AS locale
FROM sys_notification n
JOIN sys_user u ON u.id = n.member AND u.active
JOIN fus_notification_preferences p ON p.member = n.member AND p.connection IS NOT NULL
JOIN sys_integration i ON i.id = p.connection
LEFT JOIN fus_channel_link l ON l.member = n.member AND l.integration = i.id
WHERE n.id IN (SELECT jsonb_array_elements_text($1::jsonb))
ORDER BY n.id, i.id`,
		params: [JSON.stringify(ids)]
	});
	const sends: { readonly slot: string; readonly message: RowData; readonly id: string }[] = [];
	const unreachable: Unreachable[] = [];
	for (const n of rows) {
		const def = definitionOf(m, n.integration);
		const conv = def === undefined ? undefined : conversationOf(def);
		const missed = (why: keyof typeof WHY) => {
			unreachable.push({
				connection: n.connection,
				name: n.connection_name,
				reason: `'${n.title}' was not sent to ${n.name}: ${WHY[why]}.`
			});
		};
		if (conv === undefined || !n.notifies) {
			missed('unused');
			continue;
		}
		// both wait for a person, who may take weeks: queued, the notice would go out long after it mattered
		if (n.state === 'paused' || n.state === 'unpaired') {
			missed(n.state);
			continue;
		}
		const handle = addressOn(conv, n);
		if (handle === null) {
			missed('no_address');
			continue;
		}
		const resolvedUrl =
			n.link === null
				? null
				: 'url' in n.link && is_safe_notice_url(n.link.url)
					? n.link.url
					: publicUrl !== undefined && publicUrl !== ''
						? notice_url(publicUrl, n.link)
						: null;
		const localized = renderNoticeForLocale(
			m,
			n.locale,
			{ title: n.title, body: n.body, label: n.link?.label },
			n.i18n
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
				: { to: handle, text: chatText, attachments: n.attachments };
		sends.push({ slot: n.connection, message, id: stableId('notice', n.id, n.connection) });
	}
	return { sends, unreachable };
});
