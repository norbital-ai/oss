import { Effect, Option, Schema } from 'effect';
import {
	CreateTicketResponseSchema,
	ImprovementConfig,
	ImprovementDetailResponse,
	ImprovementsBoardResponse,
	MemberTicketDetail,
	MemberTicketsResponseSchema
} from '../../protocol/bulletin.ts';

/** A call that failed or was refused, in words the person can read. */
class BulletinCallFailed extends Schema.TaggedError<BulletinCallFailed>()('BulletinCallFailed', {
	message: Schema.String
}) {}

const Refused = Schema.Struct({ error: Schema.Struct({ message: Schema.String }) });
const unexpected = () =>
	new BulletinCallFailed({
		message: 'The server returned an unexpected response. Reload the page and try again.'
	});

const PendingConfirmSchema = Schema.Struct({
	id: Schema.String,
	state: Schema.Literals(['confirm', 'approved']),
	call: Schema.Struct({
		name: Schema.String,
		input: Schema.Json
	})
});
export type PendingConfirm = typeof PendingConfirmSchema.Type;

const TranscriptAnswerSchema = Schema.Struct({
	answers: Schema.Array(
		Schema.Struct({
			rows: Schema.Array(
				Schema.Struct({
					id: Schema.String,
					state: Schema.optionalKey(Schema.NullOr(Schema.String)),
					call: Schema.optionalKey(
						Schema.NullOr(
							Schema.Struct({
								name: Schema.String,
								input: Schema.Json
							})
						)
					)
				})
			)
		})
	)
});
const decodeTranscriptAnswer = Schema.decodeUnknownEffect(
	Schema.fromJsonString(TranscriptAnswerSchema)
);
const decodePendingConfirm = Schema.decodeUnknownOption(PendingConfirmSchema);
const decodeActOutcome = Schema.decodeUnknownEffect(
	Schema.fromJsonString(Schema.Struct({ outcome: Schema.Struct({ kind: Schema.String }) }))
);

const envelopeDecoder = <A>(schema: Schema.Decoder<A>) =>
	Schema.decodeUnknownEffect(Schema.fromJsonString(Schema.Struct({ value: schema })));
const decodeRefusedJson = Schema.decodeUnknownOption(Schema.fromJsonString(Refused));
const decodeImprovementsBoard = envelopeDecoder(ImprovementsBoardResponse);
const decodeImprovementDetail = envelopeDecoder(ImprovementDetailResponse);
const decodeImprovementConfig = envelopeDecoder(ImprovementConfig);
const decodeNullableImprovementDetail = envelopeDecoder(Schema.NullOr(ImprovementDetailResponse));
const decodeSplitReport = envelopeDecoder(
	Schema.Struct({
		created_id: Schema.String,
		detail: Schema.NullOr(ImprovementDetailResponse)
	})
);
const decodeMergeThreads = envelopeDecoder(
	Schema.Struct({ merged: Schema.Boolean, target_id: Schema.String })
);
const decodeMemberTickets = envelopeDecoder(MemberTicketsResponseSchema);
const decodeMemberTicketDetail = envelopeDecoder(MemberTicketDetail);
const decodeCreateTicket = envelopeDecoder(CreateTicketResponseSchema);
export const bulletin_api = (
	base: string,
	hosted: boolean,
	f: typeof fetch = (input, init) => fetch(input, init)
) => {
	const ext = `${base}/__fuselage/shell/${hosted ? 'studio/ext' : 'bulletin'}`;
	const call = <A>(
		decode: (input: string) => Effect.Effect<{ readonly value: A }, Schema.SchemaError>,
		url: string,
		init: RequestInit = {}
	) =>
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
								message: Option.match(decodeRefusedJson(body), {
									onNone: () => 'The server refused the request.',
									onSome: (refused) => refused.error.message
								})
							})
						)
					: decode(body).pipe(
							Effect.map(({ value }) => value),
							Effect.mapError(unexpected)
						)
			)
		);
	const postJson = <A>(
		decode: (input: string) => Effect.Effect<{ readonly value: A }, Schema.SchemaError>,
		url: string,
		body: unknown,
		method = 'POST'
	) =>
		call(decode, url, {
			method,
			headers: { 'content-type': 'application/json' },
			body: JSON.stringify(body)
		});
	return {
		improvements: () => call(decodeImprovementsBoard, `${ext}/improvements`),
		improvement: (id: string) =>
			call(decodeImprovementDetail, `${ext}/improvements/${encodeURIComponent(id)}`),
		setImprovementConfig: (patch: Partial<ImprovementConfig>) =>
			postJson(decodeImprovementConfig, `${ext}/improvements/config`, patch, 'PATCH'),
		renameImprovement: (id: string, title: string) =>
			postJson(
				decodeNullableImprovementDetail,
				`${ext}/improvements/${encodeURIComponent(id)}`,
				{ title },
				'PATCH'
			),
		steerImprovement: (id: string, text: string) =>
			postJson(
				decodeNullableImprovementDetail,
				`${ext}/improvements/${encodeURIComponent(id)}/steer`,
				{ text }
			),
		replyImprovement: (id: string, text: string) =>
			postJson(
				decodeNullableImprovementDetail,
				`${ext}/improvements/${encodeURIComponent(id)}/reply`,
				{ text }
			),
		commentImprovement: (id: string, text: string) =>
			postJson(
				decodeNullableImprovementDetail,
				`${ext}/improvements/${encodeURIComponent(id)}/comment`,
				{ text }
			),
		assignImprovement: (id: string) =>
			postJson(
				decodeNullableImprovementDetail,
				`${ext}/improvements/${encodeURIComponent(id)}/assign`,
				{}
			),
		doneImprovement: (id: string, text?: string) =>
			postJson(
				decodeNullableImprovementDetail,
				`${ext}/improvements/${encodeURIComponent(id)}/done`,
				text === undefined ? {} : { text }
			),
		pauseImprovement: (id: string) =>
			postJson(
				decodeNullableImprovementDetail,
				`${ext}/improvements/${encodeURIComponent(id)}/pause`,
				{}
			),
		dismissImprovement: (id: string) =>
			postJson(
				decodeNullableImprovementDetail,
				`${ext}/improvements/${encodeURIComponent(id)}/dismiss`,
				{}
			),
		reopenImprovement: (id: string) =>
			postJson(
				decodeNullableImprovementDetail,
				`${ext}/improvements/${encodeURIComponent(id)}/reopen`,
				{}
			),
		splitReport: (id: string, report_id: string) =>
			postJson(decodeSplitReport, `${ext}/improvements/${encodeURIComponent(id)}/split`, {
				report_id
			}),
		mergeThreads: (id: string, target_id: string) =>
			postJson(decodeMergeThreads, `${ext}/improvements/${encodeURIComponent(id)}/merge`, {
				target_id
			}),
		tickets: () => call(decodeMemberTickets, `${ext}/tickets`),
		ticket: (id: string) =>
			call(decodeMemberTicketDetail, `${ext}/tickets/${encodeURIComponent(id)}`),
		createTicket: (input: { readonly text: string; readonly route?: string | null }) =>
			postJson(decodeCreateTicket, `${ext}/tickets`, input),
		replyTicket: (id: string, text: string) =>
			postJson(decodeMemberTicketDetail, `${ext}/tickets/${encodeURIComponent(id)}/reply`, {
				text
			}),
		readPendingConfirms: (conversation: string) =>
			postJson(
				(raw) =>
					decodeTranscriptAnswer(raw).pipe(
						Effect.map((decoded) => {
							const rows = decoded.answers[0]?.rows ?? [];
							const out: PendingConfirm[] = [];
							for (const row of rows) {
								if (row.state !== 'confirm' && row.state !== 'approved') continue;
								if (row.call === undefined || row.call === null) continue;
								const parsed = decodePendingConfirm({
									id: row.id,
									state: row.state,
									call: row.call
								});
								if (Option.isSome(parsed)) out.push(parsed.value);
							}
							const value: readonly PendingConfirm[] = out;
							return { value };
						})
					),
				`${base}/__fuselage/q`,
				{ reads: [{ m: 'transcript', a: [conversation, { tail: 40 }] }] }
			),
		confirmMessage: (message: string, approve: boolean) =>
			postJson(
				(raw) => decodeActOutcome(raw).pipe(Effect.map((value) => ({ value }))),
				`${base}/__fuselage/act`,
				{ callable: 'sys_message.confirm', input: { message, approve } }
			)
	};
};
export type BulletinApi = ReturnType<typeof bulletin_api>;

export type PendingConfirmsState =
	| { readonly status: 'idle' }
	| { readonly status: 'ready'; readonly items: readonly PendingConfirm[] }
	| { readonly status: 'error'; readonly message: string };

export type ThreadSheetState =
	| { readonly status: 'closed' }
	| { readonly status: 'loading'; readonly id: string }
	| { readonly status: 'ready'; readonly id: string; readonly detail: ImprovementDetailResponse }
	| { readonly status: 'error'; readonly id: string; readonly message: string };

/** An age as a short phrase (`just now`, `5m`, `3h`, `2d`); an unreadable instant answers `''`. */
export function ageText(
	since: string | null,
	now: number,
	t: (key: string) => string = (key) => key
): string {
	const at = since === null ? NaN : Date.parse(since);
	if (!Number.isFinite(at)) return '';
	const minutes = Math.floor(Math.max(0, now - at) / 60_000);
	return minutes < 1
		? t('just now')
		: minutes < 60
			? t('{n}m').replace('{n}', String(minutes))
			: minutes < 1440
				? t('{n}h').replace('{n}', String(Math.floor(minutes / 60)))
				: t('{n}d').replace('{n}', String(Math.floor(minutes / 1440)));
}
