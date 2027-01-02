// The shell's browser half: the page context (the data client plus `href` and `agent`), the
// shell's own routes, and the visitor fetch that names the page's app and spends one Turnstile token per request that
// needs one.
import { Clock, Effect, Option, Queue, Schema } from 'effect';

import type { Json } from '../decl/values.ts';
import type { InputKind, ValueOf } from '../decl/fields.ts';
import type { ModelName, CustomFieldName, CustomShape, Row as RowOf } from '../decl/names.ts';
import { create_fuselage, page_live_mode, type FuselageConfig } from '../page/fuselage.ts';
import { attachPolicyNarrowing, rebindPolicyNarrowing } from '../page/policy-narrowing.ts';
import { file_ref } from '../page/file-ref.ts';
import { toast, type AgentSelection, type UiContext } from '@norbital-ai/ui';
import { run } from '@norbital-ai/ui/effect';
import { integration_clients, integration_offers } from '../page/integrations.ts';
import type { IntegrationUi } from './integration/setup.ts';
import { resolve_device, type DeviceApi } from '../page/device.ts';
import type { ActOutcome } from '../engine/contracts.ts';
import { FUSELAGE, HEADERS, PATHS, RATE_LIMITED, type PushBody } from '../protocol/wire.ts';
import { cleanNoticeMarkdown, stripInlineMarkup } from '../protocol/notice-format.ts';
import { NoticeRow } from '../protocol/schema.ts';
import { localizeNotice } from './notices.ts';
import {
	AgentModels,
	InstanceMessage,
	InstanceSyncHealth,
	SyncReplayAnswer,
	SyncRetireAnswer,
	SyncDeadLetter,
	EmailChange,
	EmailChangeConfirmed,
	Invitation,
	OlderPage,
	RunDetailAnswer,
	RunLogAnswer,
	RunsReadAnswer,
	RunViewAnswer,
	SettingsAnswer,
	SettingsNowAnswer,
	AgentChoiceAnswer,
	NoticeChoiceAnswer,
	ScopedSkillsAnswer,
	ShellBootAnswer,
	ShellMetaAnswer,
	ShellError,
	ShellWorkspace,
	SignInMethodsAnswer,
	SkillFileAnswer,
	Transcript,
	VerifiedAnswer,
	WorkspaceAlerts,
	WorkspaceAlertsState,
	WorkspaceRenameCheck,
	WorkspaceRenameResult,
	card_answer,
	type ShellApi
} from './api-types.ts';
import {
	AccessSettings,
	MemoryList,
	MemoryOwners,
	MemoryUpkeep,
	QueueAutomationsAnswer,
	Retention,
	RetentionPreview,
	SetAutomationEnabledResult,
	type SaveMemory
} from '../protocol/shell-schemas.ts';
import {
	AuditDetailAnswer,
	AuditLinesAnswer,
	InvitationAnswer,
	InvitedAnswer,
	LogsAnswer
} from '../protocol/workspace-client.ts';
import { browserTransport } from '../protocol/client.ts';
import { take_boot } from '../page/preboot.ts';
import { ProtocolFailed, TransportFailed } from '../decl/errors/browser.ts';
import { ActReply, NotificationLinkCode, WireError } from '../protocol/schema.ts';
import {
	SentFeedback,
	SkillReview,
	StudioInspection,
	StudioView,
	uuidv7
} from '@norbital-ai/host-api';
import { TourPlan, TourPlanStreamEvent, TourPosition } from './tour.ts';
import { based, base, href, SHELL, VISITOR_APP, type ShellBoot } from './nav.ts';
import { WorkspaceThemeData } from '../decl/theme.ts';

const requestFailure = (status: number, workspace?: typeof ShellWorkspace.Type): ShellError =>
	new ShellError({
		...(workspace === undefined ? {} : { workspace }),
		status,
		code: status === 429 ? 'busy' : status >= 500 ? 'unavailable' : 'refused',
		message:
			status === 429
				? RATE_LIMITED
				: status === 503
					? 'The workspace is temporarily unavailable. Wait a moment and try again.'
					: status === 502 || status === 504
						? 'The workspace server did not respond in time. Try again shortly.'
						: status >= 500
							? 'The workspace server could not complete the request. Try again shortly.'
							: status === 403
								? 'You do not have permission to open this workspace.'
								: status === 404
									? 'The requested workspace or page could not be found.'
									: status === 410
										? 'This link has expired. Choose your workspace and sign in again.'
										: 'The server refused the request.'
	});

/** Every shell operation returns its value or fails with the route's typed refusal. */
export function shell_api(
	f: typeof fetch = (input, init) => fetch(input, init),
	options: {
		readonly base?: string;
		readonly billing_paused?: () => void;
		/** Refresh the owning snapshot client after a successful native mutation. */
		readonly after_mutation?: () => Effect.Effect<void, { readonly message: string }>;
		/** The language the page shows, sent with each message to Norbius. */
		readonly locale?: () => string;
	} = {}
): ShellApi {
	let contract: string | undefined;
	const instances = integration_clients({ base: based(`${FUSELAGE}/integrations/`), fetch: f });
	// the shell's first boot is the one the document started (`preboot.ts`), when it asks for the same URL
	const transport = browserTransport({
		...options,
		fetch: (input, init) => take_boot(input, init) ?? f(input, init)
	});
	const transportError = (error: ProtocolFailed | TransportFailed) =>
		error instanceof TransportFailed && error.status === 0
			? new ShellError({
					code: 'offline',
					message: 'The workspace could not be reached.',
					status: 0
				})
			: new ShellError({
					code: 'protocol',
					message: 'The server returned an unexpected response. Reload the page and try again.',
					status: error instanceof TransportFailed ? error.status : 200
				});
	const failureSchema = Schema.Struct({
		error: Schema.Struct({
			code: Schema.String,
			message: Schema.String,
			workspace: Schema.optionalKey(ShellWorkspace)
		})
	});
	const wireError = (body: Json, status: number): ShellError => {
		const refused = Schema.decodeUnknownOption(failureSchema)(body);
		if (status === 402 && Option.getOrUndefined(refused)?.error.code === 'paymentRequired')
			options.billing_paused?.();
		return Option.isNone(refused) || (status >= 500 && refused.value.error.code === 'internal')
			? requestFailure(status, Option.getOrUndefined(refused)?.error.workspace)
			: refused.value.error.code === 'rate_limited'
				? new ShellError({
						code: 'rate_limited',
						message: RATE_LIMITED,
						status,
						...(refused.value.error.workspace === undefined
							? {}
							: { workspace: refused.value.error.workspace })
					})
				: new ShellError({ ...refused.value.error, status });
	};
	/** A route's `{ value }` (`null` on a 204), decoded once by its answer's Schema. */
	const call = <A>(
		schema: Schema.Decoder<A>,
		method: 'GET' | 'POST' | 'DELETE',
		path: string,
		body?: Json
	): Effect.Effect<A, ShellError> =>
		transport.request(method, based(path), body).pipe(
			Effect.mapError(transportError),
			Effect.flatMap((response) => {
				if (response.status >= 400) return Effect.fail(wireError(response.body, response.status));
				return (
					response.status === 204
						? Schema.decodeUnknownEffect(schema)(null)
						: Schema.decodeUnknownEffect(Schema.Struct({ value: schema }))(response.body).pipe(
								Effect.map((answer) => answer.value)
							)
				).pipe(
					Effect.mapError(
						() =>
							new ShellError({
								code: 'protocol',
								message:
									'The server returned an unexpected response. Reload the page and try again.',
								status: response.status
							})
					)
				);
			})
		);
	/** A route that answers nothing the caller reads. */
	const done = (method: 'POST', path: string, body?: Json) =>
		call(Schema.Unknown, method, path, body).pipe(Effect.asVoid);
	/** An operation of the workspace's settings, with what is now set. */
	const setting = <A>(schema: Schema.Decoder<A>, op: string, input: Json) =>
		call(schema, 'POST', `${SHELL}/settings`, { op, input });
	const q = (k: string, v: string) => `?${new URLSearchParams({ [k]: v })}`;
	const act = (callable: string, input: Json): Effect.Effect<ActOutcome, ShellError> =>
		Effect.gen(function* () {
			const now = yield* Clock.currentTimeMillis;
			const response = yield* transport
				.request(
					'POST',
					based(PATHS.act),
					{ callable, input, issued_at: new Date(now).toISOString() },
					{
						[HEADERS.key]: uuidv7(),
						...(contract === undefined ? {} : { [HEADERS.contract]: contract })
					}
				)
				.pipe(Effect.mapError(transportError));
			const refusal = Schema.decodeUnknownOption(WireError)(response.body);
			if (Option.isSome(refusal))
				return yield* Effect.fail(wireError(response.body, response.status));
			const reply = yield* Schema.decodeUnknownEffect(ActReply)(response.body).pipe(
				Effect.mapError(
					() =>
						new ShellError({
							code: 'protocol',
							message: 'The server returned an unexpected action response.',
							status: response.status
						})
				)
			);
			// A failed refresh is already delivered to readers; the acknowledged mutation must remain successful.
			if (
				(reply.outcome.kind === 'committed' ||
					reply.outcome.kind === 'pending_approval' ||
					reply.outcome.kind === 'running') &&
				options.after_mutation !== undefined
			)
				yield* options.after_mutation().pipe(
					Effect.tapCause((cause) =>
						Effect.logWarning('Snapshot refresh after mutation failed', cause)
					),
					Effect.ignore
				);
			return reply.outcome;
		});
	/** A memory callable's answer, decoded. */
	const remembered = <A>(schema: Schema.Decoder<A>, callable: string, input: Json) =>
		act(callable, input).pipe(
			Effect.flatMap((outcome) =>
				Schema.decodeUnknownEffect(schema)(outcome.kind === 'committed' ? outcome.output : outcome)
			),
			Effect.mapError((error) =>
				error instanceof ShellError
					? error
					: new ShellError({
							code: 'protocol',
							message: 'The host returned an unreadable memory.',
							status: 0
						})
			)
		);
	/** A platform callable's committed answer, decoded; a refusal is its own error. */
	const answered = <A>(callable: string, input: Json, schema: Schema.Decoder<A>) =>
		act(callable, input).pipe(
			Effect.filterOrFail(
				(outcome) => outcome.kind === 'committed',
				(outcome) =>
					outcome.kind === 'refused'
						? new ShellError({ code: outcome.code, message: outcome.message, status: 200 })
						: undefined
			),
			Effect.flatMap(({ output }) => Schema.decodeUnknownEffect(schema)(output)),
			Effect.mapError((error) =>
				error instanceof ShellError
					? error
					: new ShellError({
							code: 'protocol',
							message: 'The server returned an unexpected response. Reload the page and try again.',
							status: 200
						})
			)
		);
	return {
		tourPlan: (input, onStep) =>
			Effect.gen(function* () {
				let done: typeof TourPlan.Type | undefined;
				let failure: { code: string; message: string; status: number } | undefined;
				const decodeEvent = Schema.decodeUnknownOption(Schema.fromJsonString(TourPlanStreamEvent));
				const response = yield* transport
					.requestSse(`${SHELL}/tour/plan`, input, (raw) => {
						const event = decodeEvent(raw);
						if (Option.isNone(event)) {
							if (raw.trim() !== '') {
								console.warn('[fuselage] Malformed tour plan SSE event:', raw);
								failure ??= {
									code: 'protocol',
									message: 'The server returned an unexpected response.',
									status: 200
								};
							}
							return;
						}
						if (event.value.t === 'step') onStep?.(event.value.step);
						else if (event.value.t === 'done') done = event.value.value;
						else
							failure = {
								code: event.value.code,
								message: event.value.message,
								status: event.value.status ?? 422
							};
					})
					.pipe(Effect.mapError(transportError));
				if (response.status >= 400)
					return yield* Effect.fail(wireError(response.body, response.status));
				if (failure !== undefined) {
					if (failure.status === 402 && failure.code === 'paymentRequired')
						options.billing_paused?.();
					return yield* Effect.fail(new ShellError(failure));
				}
				if (done !== undefined) return done;
				return yield* Effect.fail(
					new ShellError({
						code: 'protocol',
						message: 'The server returned an unexpected response.',
						status: response.status
					})
				);
			}),
		tourMove: (input) => call(TourPosition, 'POST', `${SHELL}/tour/move`, { ...input }),
		boot: (app?: string, kiosk?: string) =>
			call(
				ShellBootAnswer,
				'GET',
				app === undefined && kiosk === undefined
					? SHELL
					: `${SHELL}?${new URLSearchParams({ ...(app === undefined ? {} : { app }), ...(kiosk === undefined ? {} : { kiosk }) })}`
			).pipe(
				Effect.tap((boot) =>
					Effect.sync(() => {
						contract = boot.contract;
					})
				)
			),
		meta: (surfaces = false) =>
			call(ShellMetaAnswer, 'GET', `${SHELL}/meta${surfaces ? '?surfaces' : ''}`),
		methods: () => call(SignInMethodsAnswer, 'GET', PATHS.session.methods),
		send_code: (address: string, via: 'sms' | 'whatsapp' = 'sms') =>
			done('POST', PATHS.session.code, { address, via }),
		verify: (address: string, code: string) =>
			call(VerifiedAnswer, 'POST', PATHS.session.verify, { address, code }),
		sign_out: () => done('POST', PATHS.session.signout),
		invitation: (id: string) =>
			call(Invitation, 'GET', `${PATHS.session.invitation}/${encodeURIComponent(id)}`),
		accept: (id: string) => done('POST', PATHS.session.invitation, { id }),
		email_change: (token: string) =>
			call(EmailChange, 'GET', `${PATHS.session.email_change}/${encodeURIComponent(token)}`),
		confirm_email_change: (token: string) =>
			call(EmailChangeConfirmed, 'POST', PATHS.session.email_change, { token }),
		mark_notices_read: (ids: readonly string[]) =>
			act('sys_notification.mark_read', { ids: [...ids] }),
		mark_all_notices_read: () => act('sys_notification.mark_read', { all: true }),
		runs: (o: { automation?: string; limit?: number } = {}) =>
			call(
				Schema.Array(RunViewAnswer),
				'GET',
				`${SHELL}/runs${
					o.automation === undefined && o.limit === undefined
						? ''
						: `?${new URLSearchParams(
								Object.entries(o)
									.filter((e) => e[1] !== undefined)
									.map(([k, v]) => [k, String(v)])
							)}`
				}`
			),
		run: (id: string) => call(RunDetailAnswer, 'GET', `${SHELL}/runs${q('id', id)}`),
		run_log: (id: string, access: string, after?: string) =>
			call(
				RunLogAnswer,
				'GET',
				`${SHELL}/runs/log?${new URLSearchParams({ id, access, ...(after === undefined ? {} : { after }) })}`
			),
		stop_run: (id: string) => call(RunViewAnswer, 'POST', `${SHELL}/runs/stop`, { id }),
		queue_automations: () => call(QueueAutomationsAnswer, 'GET', `${SHELL}/runs/automations`),
		set_automation_enabled: (automation: string, enabled: boolean) =>
			call(SetAutomationEnabledResult, 'POST', `${SHELL}/runs/automations/enabled`, {
				automation,
				enabled
			}),
		settings: () => call(SettingsAnswer, 'GET', `${SHELL}/settings`),
		retention_preview: () => call(RetentionPreview, 'GET', `${SHELL}/settings/retention-preview`),
		settings_op: (op: string, input: Json) =>
			call(Schema.Json, 'POST', `${SHELL}/settings`, { op, input }),
		alerts: () => call(WorkspaceAlertsState, 'GET', `${SHELL}/alerts`),
		notification_channels: (member) =>
			answered(
				'sys_notification.preferences',
				member === undefined ? {} : { member },
				NoticeChoiceAnswer
			),
		link_channel: (channel) => answered('sys_notification.link', { channel }, NotificationLinkCode),
		/** An integration instance's host verbs (`/__fuselage/integrations/<instance>/…`); the host authorizes "may update this row". */
		integration: instances,
		integration_offers: () =>
			integration_offers({ base: based(`${FUSELAGE}/integrations/`), fetch: f }),
		/** The workspace's logo (`null`, an `https:` URL or a `data:image/…` URL), an administrator's. */
		organization: (logo: string | null) =>
			call(Schema.Struct({ logo: Schema.NullOr(Schema.String) }), 'POST', `${SHELL}/organization`, {
				logo
			}),
		rename_workspace_check: (url: string, handle: string) =>
			call(
				WorkspaceRenameCheck,
				'GET',
				`${url.replace(/\/+$/, '')}/check?${new URLSearchParams({ handle })}`
			),
		rename_workspace: (url: string, handle: string, expected?: string) =>
			call(WorkspaceRenameResult, 'POST', url, {
				handle,
				...(expected === undefined ? {} : { expected })
			}),
		skills: (scope = 'workspace') =>
			call(ScopedSkillsAnswer, 'GET', `${SHELL}/skills?scope=${encodeURIComponent(scope)}`),
		skill_file: ({ scope, tier, name, path }) =>
			call(
				SkillFileAnswer,
				'GET',
				`${SHELL}/skills/file?${new URLSearchParams({ scope, tier, name, path })}`
			),
		review_skills: (source, scope = 'workspace') =>
			call(SkillReview, 'POST', `${SHELL}/skills`, { op: 'review', source, scope }),
		check_skill: (name, scope = 'workspace') =>
			call(SkillReview, 'POST', `${SHELL}/skills`, { op: 'check', name, scope }),
		install_skills: (install, scope = 'workspace') =>
			done('POST', `${SHELL}/skills`, { op: 'install', install, scope }),
		set_skill_active: (name, active, scope = 'workspace') =>
			done('POST', `${SHELL}/skills`, { op: 'set_active', name, active, scope }),
		remove_skill: (name, scope = 'workspace') =>
			done('POST', `${SHELL}/skills`, { op: 'remove', name, scope }),
		save_personal_skill: (name, text) =>
			done('POST', `${SHELL}/skills`, { op: 'custom_save', name, text, scope: 'personal' }),
		set_personal_skill_active: (name, active) =>
			done('POST', `${SHELL}/skills`, { op: 'custom_set_active', name, active, scope: 'personal' }),
		remove_personal_skill: (name) =>
			done('POST', `${SHELL}/skills`, { op: 'custom_remove', name, scope: 'personal' }),
		feedback: (text, attachments, route) =>
			done('POST', `${SHELL}/feedback`, { text, attachments: [...attachments], route }),
		feedback_sent: () => call(Schema.Array(SentFeedback), 'GET', `${SHELL}/feedback`),
		/** An instance's raw messages, both directions, newest first (an administrator's; the instance's Messages tab). */
		instance_messages: (instance: string, before?: string) =>
			call(
				Schema.Array(InstanceMessage),
				'GET',
				`${SHELL}/instance-messages?${new URLSearchParams(
					before === undefined ? { instance } : { instance, before }
				)}`
			),
		instance_sync_health: (instance: string) =>
			call(
				InstanceSyncHealth,
				'GET',
				`${SHELL}/instance-sync-health?${new URLSearchParams({ instance })}`
			),
		replay_instance_sync: (instance: string, ids?: readonly string[]) =>
			call(SyncReplayAnswer, 'POST', `${SHELL}/instance-sync-replay`, {
				instance,
				...(ids === undefined ? {} : { ids: [...ids] })
			}),
		instance_sync_dead_letters: (instance: string) =>
			call(
				Schema.Array(SyncDeadLetter),
				'GET',
				`${SHELL}/instance-sync-dead-letters?${new URLSearchParams({ instance })}`
			),
		retire_instance_sync: (instance: string, id: string | readonly string[]) =>
			call(SyncRetireAnswer, 'POST', `${SHELL}/instance-sync-retire`, { instance, id }),
		logs: { list: (read = {}) => call(LogsAnswer, 'POST', `${SHELL}/logs/query`, read) },
		audit: {
			list: (query = {}) => call(AuditLinesAnswer, 'POST', `${SHELL}/audit/query`, query),
			get: (id) => call(AuditDetailAnswer, 'GET', `${SHELL}/audit/detail${q('id', id)}`)
		},
		workspace_settings: {
			get: () => call(SettingsNowAnswer, 'GET', `${SHELL}/settings/now`),
			set_agent: (change) => setting(AgentChoiceAnswer, 'set_agent', change),
			set_retention: (change) => setting(Retention, 'set_retention', change),
			set_access: (change) => setting(AccessSettings, 'set_access', change),
			set_theme: (change) => setting(Schema.NullOr(WorkspaceThemeData), 'set_theme', change),
			set_alerts: (change) => setting(WorkspaceAlerts, 'set_alerts', change),
			setSignup: (change) => setting(Schema.Struct({ open: Schema.Boolean }), 'setSignup', change),
			set_automation_enabled: (input) =>
				setting(SetAutomationEnabledResult, 'set_automation_enabled', input),
			inviteMany: (input) => setting(InvitedAnswer, 'inviteMany', input),
			revokeInvitation: (input) => setting(InvitationAnswer, 'revokeInvitation', input),
			resendInvitation: (input) => setting(InvitationAnswer, 'resendInvitation', input),
			notifications: (change) =>
				answered('sys_notification.set_preferences', change, NoticeChoiceAnswer)
		},
		studio: () => call(StudioView, 'GET', `${SHELL}/studio`),
		studio_run: (op: import('@norbital-ai/host-api').StudioOp) =>
			call(StudioView, 'POST', `${SHELL}/studio`, { op }),
		studio_inspect: (input) => {
			const query = new URLSearchParams({ range: input.range });
			if (input.view) query.set('view', input.view);
			if (input.build) query.set('build', input.build);
			if (input.run) query.set('run', input.run);
			if (input.level) query.set('level', input.level);
			if (input.text) query.set('text', input.text);
			return call(StudioInspection, 'GET', `${SHELL}/studio/inspect?${query}`);
		},
		/** A permissions preview (member id, `{ team }`, or `{ policy }`), explicit impersonation, or `null` to return. */
		preview: (
			target:
				string | { team: string } | { policy: string } | { user: string; impersonate: true } | null
		) =>
			done(
				'POST',
				`${SHELL}/preview`,
				typeof target === 'object' && target !== null ? target : { user: target }
			),
		/** `access.explain`: the caller's own Authority, or (administrators) a member's, team's, or policy's. */
		explain: (target?: { user: string } | { team: string } | { policy: string }) =>
			call(
				Schema.Json,
				'GET',
				`${SHELL}/explain${target === undefined ? '' : `?${new URLSearchParams(target)}`}`
			),
		push: (body: PushBody) => done('POST', PATHS.push, body),
		agent: {
			start: (title?: string, model?: string) =>
				act('sys_conversation.start', {
					...(title === undefined ? {} : { title }),
					...(model === undefined ? {} : { model })
				}),
			/** The models the member may pick and the one a new conversation runs, and the connected MCP servers they may use (their conversations are the live `conversations` read). */
			models: () => call(AgentModels, 'GET', `${PATHS.agent}/models`),
			/** `mode`: the composer's `/plan` or `/compact`. */
			post: (
				conversation: string,
				text: string,
				now?: boolean,
				attachments: readonly { readonly id: string }[] = [],
				mode?: 'plan' | 'compact',
				schedule?: string,
				question?: string
			) =>
				act('sys_message.post', {
					conversation,
					text,
					...(question === undefined ? {} : { question }),
					...(now === true ? { now } : {}),
					...(attachments.length === 0 ? {} : { attachments: [...attachments] }),
					...(mode === undefined ? {} : { mode }),
					...(schedule === undefined ? {} : { schedule }),
					...(options.locale === undefined ? {} : { locale: options.locale() })
				}),
			/** One panel attachment to `/__fuselage/files/sys_conversation.inputs`: its `FileRef`, or the refusal. */
			upload: (file: File) =>
				transport
					.upload(based(`${PATHS.files}sys_conversation.inputs`), file, {
						[HEADERS.key]: uuidv7(),
						'content-disposition': `attachment; filename*=UTF-8''${encodeURIComponent(file.name)}`
					})
					.pipe(
						Effect.mapError(transportError),
						Effect.flatMap((response) => {
							const refusal = Schema.decodeUnknownOption(WireError)(response.body);
							if (Option.isSome(refusal))
								return Effect.fail(wireError(response.body, response.status));
							return Schema.decodeUnknownEffect(
								Schema.Struct({
									id: Schema.String,
									name: Schema.String,
									mime: Schema.String,
									bytes: Schema.Number
								})
							)(response.body).pipe(
								Effect.map((file) => ({ ...file, id: file_ref(file).id })),
								Effect.mapError(
									() =>
										new ShellError({
											code: 'protocol',
											message: 'The host returned an invalid attachment.',
											status: response.status
										})
								)
							);
						})
					),
			respond_now: (conversation: string) => act('sys_conversation.respond_now', { conversation }),
			confirm: (message, approve, approval) =>
				act('sys_message.confirm', card_answer(message, approve, approval)),
			stop: (conversation: string) => act('sys_conversation.stop', { conversation }),
			set_notify: (conversation: string, notify: boolean) =>
				act('sys_conversation.set_notify', { conversation, notify }),
			set_model: (conversation: string, model: string) =>
				act('sys_conversation.set_model', { conversation, model }),
			revise: (message: string, text: string, attachments?: readonly Json[]) =>
				act('sys_message.revise', {
					message,
					text,
					...(attachments === undefined ? {} : { attachments })
				}),
			restart: (message: string) => act('sys_message.restart', { message }),
			dequeue: (message: string) => act('sys_message.dequeue', { message }),
			reorder: (conversation: string, messages: readonly string[]) =>
				act('sys_message.reorder', { conversation, messages: [...messages] }),
			execute_plan: (conversation: string) => act('sys_message.execute_plan', { conversation }),
			discard_plan: (conversation: string) => act('sys_message.discard_plan', { conversation }),
			archive: (conversation: string) => act('sys_conversation.archive', { conversation }),
			unarchive: (conversation: string) => act('sys_conversation.unarchive', { conversation }),
			delete: (conversation: string) => act('sys_conversation.delete', { conversation }),
			resume: (conversation: string) => act('sys_conversation.resume', { conversation }),
			memory: () => remembered(MemoryList, 'sys_memory.list', {}),
			save_memory: (input: SaveMemory) => act('sys_memory.save', input),
			restore_memory: (id: string, revision: number) => act('sys_memory.restore', { id, revision }),
			forget_memory: (id: string) => act('sys_memory.forget', { id }),
			memory_owners: () => remembered(MemoryOwners, 'sys_memory.owners', {}),
			memory_of: (owner: string | null) => remembered(MemoryList, 'sys_memory.notes', { owner }),
			memory_upkeep: () => remembered(MemoryUpkeep, 'sys_memory.upkeep', {}),
			set_memory_upkeep: (on: boolean) => remembered(MemoryUpkeep, 'sys_memory.set_upkeep', { on }),
			transcript: (conversation: string) =>
				call(Transcript, 'GET', `${PATHS.agent}${q('conversation', conversation)}`),
			/** The `limit` messages just before `seq` `before` (the panel's older page); `more`: another may lie before `first`. */
			older: (conversation: string, before: number, limit: number) =>
				call(
					OlderPage,
					'GET',
					`${PATHS.agent}?${new URLSearchParams({ conversation, before: String(before), limit: String(limit) })}`
				)
		}
	};
}

/**
 * Turnstile tokens are single-use: a request that needs one waits for the next token, spends it and
 * asks the widget for another. `put` is the widget's callback; `reset` re-arms the widget.
 */
export const challenge_queue = (reset: () => void = () => {}) =>
	Effect.gen(function* () {
		const tokens = yield* Queue.unbounded<string>();
		return {
			put: (token: string) => {
				Queue.offerUnsafe(tokens, token);
			},
			take: Queue.take(tokens).pipe(Effect.tap(() => Effect.sync(() => reset()))),
			setReset: (fn: () => void) => {
				reset = fn;
			}
		};
	});
export type ChallengeQueue = Effect.Success<ReturnType<typeof challenge_queue>>;
declare global {
	interface Window {
		/** Cloudflare's Turnstile API, once its script has loaded. */
		turnstile?: {
			render(el: HTMLElement, o: { sitekey: string; callback(token: string): void }): string;
			reset(id: string): void;
		};
	}
}

/** A kiosk page's fetch: every `/__fuselage` request names the kiosk, whose assigned policies it runs as. */
export function kiosk_fetch(
	kiosk: () => string | null,
	f: typeof fetch = (i, o) => fetch(i, o)
): typeof fetch {
	return async (input, init = {}) => {
		const k = kiosk();
		const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
		const path = new URL(url, 'http://x').pathname.slice(base().length);
		if (k === null || !path.startsWith(`${FUSELAGE}/`)) return f(input, init);
		const headers = new Headers(init.headers);
		headers.set(HEADERS.kiosk, k);
		return f(input, { ...init, headers });
	};
}

/** A visitor page's fetch: every `/__fuselage` request names the app; an upload and a final act carry a fresh token. */
export function visitor_fetch(
	app: string,
	challenge: ChallengeQueue | null,
	f: typeof fetch = (i, o) => fetch(i, o)
): typeof fetch {
	return async (input, init = {}) => {
		const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
		const path = new URL(url, 'http://x').pathname.slice(base().length);
		if (!path.startsWith(`${FUSELAGE}/`)) return f(input, init);
		const headers = new Headers(init.headers);
		headers.set(VISITOR_APP, app);
		const method = (init.method ?? 'GET').toUpperCase();
		if (
			challenge !== null &&
			((method === 'POST' && (path === PATHS.act || path === PATHS.session.code)) ||
				(method === 'PUT' && path.startsWith(PATHS.files)))
		)
			headers.set(HEADERS.challenge, await run(challenge.take));
		return f(input, { ...init, headers });
	};
}

/** `conversation`: the one to open (`null` a new one; absent: the one this tab last had), as `?agent=` names it. */
export type AgentRequest = {
	prompt?: string;
	/** Sends `prompt` as soon as the panel has it, once for each value: a button asking on the person's behalf. */
	send?: string;
	about?: { model: string; id: string };
	/** Selected record context handed off from a view (`Ask Norbius`). */
	readonly selection?: AgentSelection;
	conversation?: string | null;
};
/** The agent panel's open state; the shell renders the panel, the agent area its conversation. */
export function agent_panel() {
	let state: AgentRequest | null = null;
	const readers = new Set<(s: AgentRequest | null) => void>();
	const set = (s: AgentRequest | null) => {
		state = s;
		for (const r of readers) r(s);
	};
	return {
		open: (request: AgentRequest = {}) => set(request),
		close: () => set(null),
		subscribe(run: (s: AgentRequest | null) => void) {
			readers.add(run);
			run(state);
			return () => {
				readers.delete(run);
			};
		}
	};
}

type Row = { readonly [field: string]: Json };
type RowFor<C> = C extends ModelName ? RowOf<C> : Row;
/** what `+representation.svelte` receives, `{ view: RecordView<'<model>'> }` (ui's views pass the same shape). */
export type RecordView<C extends string = string> =
	| { model: C; mode: 'update'; record: RowFor<C> }
	| { model: C; mode: 'create'; values: Partial<RowFor<C>> };
type CustomValue<F> = F extends CustomFieldName
	? ValueOf<CustomShape<F>>
	: import('@norbital-ai/store/kind').Value;
type ViewCommon<F> = {
	name: F;
	value: CustomValue<F> | null;
	row?: { readonly [field: string]: import('@norbital-ai/store/kind').Value };
	kind?: F extends CustomFieldName ? CustomShape<F> : InputKind;
	id?: string;
	address?: { value: string | null; on_change?(next: string | null): void };
};
/**
 * what `+renderer.svelte` receives, `{ view: CustomFieldView<'<f>'> }`, a workspace's and a built-in's
 * (`money`, `file`, `point`, `phone`) alike. `row` is the record's other field values (the form's draft in edit mode),
 * absent when a page embeds the renderer; `kind` the field's literal (a custom reference's shape); `dense` asks for one
 * compact line (a table cell, a card); `address` is a `point` field's address sibling.
 */
export type CustomFieldView<F extends string = string> =
	| (ViewCommon<F> & { mode: 'show'; dense?: true })
	| (ViewCommon<F> & {
			mode: 'edit';
			disabled: boolean;
			error?: string;
			/** The typed next value, or `null` to clear it; never a JSON round-trip. */
			on_change(next: CustomValue<F> | null): void;
	  });

/** The page context: the data client plus `href` and `agent`; a visitor page's client names its app on every request. */
export function shell_fuselage(
	boot: ShellBoot,
	options: {
		/** The viewer's locale; the boot's workspace locale when none is chosen. */
		locale?: string;
		messages?: FuselageConfig['messages'];
		integration_uis?: { readonly [integration: string]: IntegrationUi };
		challenge?: ChallengeQueue;
		agent?: ReturnType<typeof agent_panel>;
		fetch?: typeof fetch;
		open_stream?: FuselageConfig['open_stream'];
		models?: () => readonly string[];
		device?: DeviceApi;
		/** A kiosk page's client names its kiosk on every request (header) and stream (query). */
		kiosk?: () => string | null;
		billing_paused?: () => void;
		/** Called when `ctx.match` detects mid-session policy revocation so the shell can reboot and recover cleanly. */
		on_policy_revoked?: () => void;
		/** What the client's first registration waits for (`FuselageConfig.first_batch`). */
		first_batch?: Effect.Effect<void>;
	} = {}
) {
	return Effect.gen(function* () {
		const visitor = boot.visitor;
		const scoped =
			options.kiosk === undefined ? options.fetch : kiosk_fetch(options.kiosk, options.fetch);
		// a member page's stream is shared with the browser's other tabs (create_fuselage's default); a kiosk or visitor page,
		// whose stream answers another audience, opens its own (a kiosk boots again when it changes)
		const own = (u: string) =>
			options.open_stream?.(u) ?? new EventSource(u, { withCredentials: true });
		const kiosk = options.kiosk?.() ?? null;
		const open_stream =
			kiosk !== null
				? (url: string) =>
						own(`${url}${url.includes('?') ? '&' : '?'}kiosk=${encodeURIComponent(kiosk)}`)
				: visitor !== null
					? own
					: options.open_stream;
		const f =
			visitor === null
				? scoped
				: visitor_fetch(
						visitor.app,
						visitor.site_key === undefined ? null : (options.challenge ?? null),
						scoped
					);
		let translateNotice = (key: string) => key;
		const client = yield* create_fuselage({
			on_notice: (notice) => {
				const decoded = Schema.decodeUnknownOption(NoticeRow)(notice);
				if (Option.isNone(decoded)) {
					console.warn('[fuselage] Malformed notice:', notice);
					return;
				}
				const { title, body } = localizeNotice(decoded.value, translateNotice),
					description = body === null ? '' : cleanNoticeMarkdown(body);
				toast.info(stripInlineMarkup(title), description === '' ? undefined : { description });
			},
			base: base(),
			actor: boot.actor,
			policies: boot.policies,
			locale: options.locale ?? boot.workspace.locale,
			tz: boot.workspace.tz,
			catalog: boot.catalog,
			read_catalog: boot.read_catalog,
			operation_outputs: boot.operation_outputs,
			describe:
				boot.visitor === null &&
				kiosk === null &&
				boot.actor?.kind === 'member' &&
				!boot.actor.external &&
				boot.ai_unconfigured !== true,
			...(options.messages === undefined ? {} : { messages: options.messages }),
			...(f === undefined ? {} : { fetch: f }),
			...(open_stream === undefined ? {} : { open_stream }),
			...(options.billing_paused === undefined
				? {}
				: { on_billing_paused: options.billing_paused }),
			...(options.first_batch === undefined ? {} : { first_batch: options.first_batch }),
			// the author hears what slows their pages, in development, staging and Studio's preview; production says nothing
			...(boot.workspace.environment === undefined && boot.workspace.live === undefined
				? {}
				: { on_warning: (message: string) => console.warn(`[fuselage] ${message}`) }),
			contract: boot.contract
		});
		translateNotice = client.t;
		const agent = options.agent ?? agent_panel();
		const api = shell_api(options.fetch, {
			...(options.billing_paused === undefined ? {} : { billing_paused: options.billing_paused }),
			after_mutation: () => (page_live_mode() === 'snapshot' ? client.refresh() : Effect.void)
		});
		const instances = integration_clients({
			base: based(`${FUSELAGE}/integrations/`),
			...(f === undefined ? {} : { fetch: f })
		});
		const assembled = Object.assign(client, {
			/**
			 * The device this page runs on (`DeviceApi`): the shell's installed one, else the browser's. Pages only; declare an
			 * app's `requires` to hold its pages until the member grants a permission.
			 */
			device: resolve_device(options.device),
			/** An integration instance's host verbs: its status, pairing, test and status stream (`IntegrationSetup` draws them). */
			integration: instances,
			/** Provider choices for the shared IntegrationCard, using this workspace's authenticated transport. */
			integration_offers: () =>
				integration_offers({
					base: based(`${FUSELAGE}/integrations/`),
					...(f === undefined ? {} : { fetch: f })
				}),
			/** What a definition draws of its own (`IntegrationUi`): its pairing, its settings, its tabs. */
			integration_ui: (name: string) => options.integration_uis?.[name],
			/** An instance's sync health (last read, lag, pending and stopped writes), for whoever may manage it. */
			integration_sync_health: (instance: string) => api.instance_sync_health(instance),
			/** The workspace's log, audit trail and settings (`WorkspaceClient`). */
			logs: api.logs,
			audit: api.audit,
			settings: api.workspace_settings,
			/** Personal integration definitions this caller may connect in `/personal/connection` or `<Connections scope="personal" />`. */
			personal_connections: boot.personal_connections ?? [],
			/** The path of an app page, optionally opening a record: `fuselage.href(app, page?, record?)`. */
			href: (...a: Parameters<typeof href>) => based(href(...a)),
			/** The page's organization: the workspace name and its brand logo (the host's first icon), or `null`. */
			org: { name: boot.workspace.name, logo: boot.workspace.logo ?? null },
			tz: boot.workspace.tz,
			catalog: boot.catalog,
			automations: boot.automations,
			// the live `runs` read: a `sys_run` change re-answers it, as the caller may see it; the host applies `where`
			runs: {
				list: (read: Json = {}) => client.native_query({ m: 'runs', a: [read] }, RunsReadAnswer),
				stop: (id: string) => api.stop_run(id)
			},
			/** The agent panel: `open` it (optionally with a request), and the model classes the host offers. */
			agent: {
				open: (request: AgentRequest = {}) => {
					if (boot.surfaces.agent) agent.open(request);
				},
				models: () => options.models?.() ?? []
			}
		});
		return attachPolicyNarrowing(assembled, {
			policies: boot.policies,
			effectiveAdmin: boot.admin && kiosk === null,
			catalog: boot.catalog,
			readCatalog: boot.read_catalog,
			automations: boot.automations,
			...(options.on_policy_revoked === undefined ? {} : { onRevoked: options.on_policy_revoked })
		});
	});
}
export type ShellFuselage = Effect.Success<ReturnType<typeof shell_fuselage>>;
/** What a mounted page receives: the shell client without its native transport members, and the `ui` its views take. */
export type ShellPageContext = Omit<
	ShellFuselage,
	'native_query' | 'native_act' | 'observe' | 'closed' | 'sync'
> &
	UiContext;
export const page_context = (fuselage: ShellFuselage, ui: UiContext['ui']): ShellPageContext => {
	const {
		native_query: _native,
		native_act: _native_act,
		observe: _observe,
		closed: _closed,
		sync: _sync,
		...authored
	} = fuselage;
	return rebindPolicyNarrowing(fuselage, { ...authored, ui });
};
