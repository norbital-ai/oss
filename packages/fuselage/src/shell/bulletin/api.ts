import { Effect, Option, Schema } from 'effect';
import {
	BulletinMentionsResponse,
	CreateTicketResponseSchema,
	ImprovementConfig,
	ImprovementDetailResponse,
	ImprovementsBoardResponse,
	MemberTicketDetail,
	MemberTicketsResponseSchema
} from '../../protocol/bulletin.ts';
import { HeldCall } from '../../protocol/schema.ts';
import { card_answer, type CardApproval } from '../api-types.ts';

/** A call that failed or was refused, in words the person can read. */
class BulletinCallFailed extends Schema.TaggedError<BulletinCallFailed>()('BulletinCallFailed', {
	message: Schema.String
}) {}

/** Reads what a call answered out of its body. */
type Decode<A> = (body: string) => Effect.Effect<A, Schema.SchemaError>;

const valued = <A>(schema: Schema.Decoder<A>): Decode<A> => {
	const decode = Schema.decodeUnknownEffect(
		Schema.fromJsonString(Schema.Struct({ value: schema }))
	);
	return (body) => decode(body).pipe(Effect.map((answer) => answer.value));
};

const decodeBoard = valued(ImprovementsBoardResponse);
const decodeConfig = valued(ImprovementConfig);
const decodeCard = valued(ImprovementDetailResponse);
const decodeMentions = valued(BulletinMentionsResponse);
/** What an act answers: the card as it leaves it, `null` where it is gone. */
const decodeActed = valued(Schema.NullOr(ImprovementDetailResponse));
const decodeSplit = valued(Schema.Struct({ detail: Schema.NullOr(ImprovementDetailResponse) }));
const decodeMerged = valued(Schema.Struct({ merged: Schema.Boolean }));
const decodeTickets = valued(MemberTicketsResponseSchema);
const decodeTicket = valued(MemberTicketDetail);
const decodeCreated = valued(CreateTicketResponseSchema);
const decodeRefusal = Schema.decodeUnknownOption(
	Schema.fromJsonString(Schema.Struct({ error: Schema.Struct({ message: Schema.String }) }))
);
const decodeOutcome = Schema.decodeUnknownEffect(
	Schema.fromJsonString(Schema.Struct({ outcome: Schema.Struct({ kind: Schema.String }) }))
);

const PendingConfirm = Schema.Struct({
	id: Schema.String,
	state: Schema.Literals(['confirm', 'approved']),
	call: HeldCall
});
export type PendingConfirm = typeof PendingConfirm.Type;

const decodeTranscript = Schema.decodeUnknownEffect(
	Schema.fromJsonString(
		Schema.Struct({ answers: Schema.Array(Schema.Struct({ rows: Schema.Array(Schema.Json) })) })
	)
);
const decodePendingConfirm = Schema.decodeUnknownOption(PendingConfirm);
/** The calls of a transcript that wait for an approval, or run on one. */
const decodePendingConfirms: Decode<readonly PendingConfirm[]> = (body) =>
	decodeTranscript(body).pipe(
		Effect.map(({ answers }) =>
			(answers[0]?.rows ?? []).flatMap((row) => Option.toArray(decodePendingConfirm(row)))
		)
	);

export const bulletin_api = (
	base: string,
	hosted: boolean,
	f: typeof fetch = (input, init) => fetch(input, init)
) => {
	const ext = `${base}/__fuselage/shell/${hosted ? 'studio/ext' : 'bulletin'}`;
	const card = (id: string) => `${ext}/improvements/${encodeURIComponent(id)}`;
	const ticket = (id: string) => `${ext}/tickets/${encodeURIComponent(id)}`;

	const call = <A>(decode: Decode<A>, url: string, init: RequestInit = {}) =>
		Effect.tryPromise({
			try: async (signal) => {
				const response = await f(url, { ...init, signal, credentials: 'same-origin' });
				return { status: response.status, body: await response.text() };
			},
			catch: () => new BulletinCallFailed({ message: 'The workspace could not be reached.' })
		}).pipe(
			Effect.flatMap(({ status, body }) =>
				status >= 400
					? Effect.fail(
							new BulletinCallFailed({
								message: Option.match(decodeRefusal(body), {
									onNone: () => 'The server refused the request.',
									onSome: ({ error }) => error.message
								})
							})
						)
					: decode(body).pipe(
							Effect.mapError(
								() =>
									new BulletinCallFailed({
										message:
											'The server returned an unexpected response. Reload the page and try again.'
									})
							)
						)
			)
		);
	const send = <A>(decode: Decode<A>, url: string, body: unknown, method = 'POST') =>
		call(decode, url, {
			method,
			headers: { 'content-type': 'application/json' },
			body: JSON.stringify(body)
		});
	const act = (id: string, verb: string, body: unknown = {}) =>
		send(decodeActed, `${card(id)}/${verb}`, body);

	return {
		improvements: () => call(decodeBoard, `${ext}/improvements`),
		improvement: (id: string) => call(decodeCard, card(id)),
		improvementMentions: () => call(decodeMentions, `${ext}/improvements/mentions`),
		setImprovementConfig: (patch: Partial<ImprovementConfig>) =>
			send(decodeConfig, `${ext}/improvements/config`, patch, 'PATCH'),
		renameImprovement: (id: string, title: string) =>
			send(decodeActed, card(id), { title }, 'PATCH'),
		steerImprovement: (id: string, text: string) => act(id, 'steer', { text }),
		commentImprovement: (id: string, text: string, mentions: readonly string[] = []) =>
			act(id, 'comment', mentions.length > 0 ? { text, mentions } : { text }),
		subscribeImprovement: (id: string, subscribed: boolean) => act(id, 'subscribe', { subscribed }),
		linkImprovement: (
			id: string,
			target_id: string,
			options: { readonly kind?: 'reference' | 'solved_by'; readonly close?: boolean } = {}
		) => act(id, 'link', { target_id, ...options }),
		assignImprovement: (id: string) => act(id, 'assign'),
		doneImprovement: (id: string) => act(id, 'done'),
		pauseImprovement: (id: string) => act(id, 'pause'),
		dismissImprovement: (id: string) => act(id, 'dismiss'),
		reopenImprovement: (id: string) => act(id, 'reopen'),
		/** Answers the card the report left. */
		splitReport: (id: string, report_id: string) =>
			send(decodeSplit, `${card(id)}/split`, { report_id }).pipe(
				Effect.map(({ detail }) => detail)
			),
		mergeThreads: (id: string, target_id: string) =>
			send(decodeMerged, `${card(id)}/merge`, { target_id }),
		tickets: () => call(decodeTickets, `${ext}/tickets`),
		ticket: (id: string) => call(decodeTicket, ticket(id)),
		ticketMentions: () => call(decodeMentions, `${ext}/tickets/mentions`),
		createTicket: (input: { readonly text: string }) =>
			send(decodeCreated, `${ext}/tickets`, input),
		commentTicket: (id: string, text: string, mentions: readonly string[] = []) =>
			send(
				decodeTicket,
				`${ticket(id)}/comment`,
				mentions.length > 0 ? { text, mentions } : { text }
			),
		subscribeTicket: (id: string, subscribed: boolean) =>
			send(decodeTicket, `${ticket(id)}/subscribe`, { subscribed }),
		readPendingConfirms: (conversation: string) =>
			send(decodePendingConfirms, `${base}/__fuselage/q`, {
				reads: [{ m: 'transcript', a: [conversation, { tail: 40 }] }]
			}),
		confirmMessage: (message: string, approve: boolean, approval?: CardApproval) =>
			send(decodeOutcome, `${base}/__fuselage/act`, {
				callable: 'sys_message.confirm',
				input: card_answer(message, approve, approval)
			})
	};
};
export type BulletinApi = ReturnType<typeof bulletin_api>;
