// What a person does in the open conversation: they send, edit and order messages, run its plan, start it over from a
// message, and move to another one.
import { download_blob, toast } from '@norbital-ai/ui';
import { watch } from '@norbital-ai/ui/behaviors';
import { Effect, Schema } from 'effect';
import { tick } from 'svelte';
import type { AgentRow } from '../../protocol/wire.ts';
import { RestartChat } from '../api-types.ts';
import { readPreference } from '../preferences.ts';
import { AgentPanelFailed, output_of, PanelActs } from './acts.svelte.ts';
import { BLANK, MessageDraft } from './draft.svelte.ts';
import type { AgentDraft } from './drafts.ts';
import { collectFullTranscript, exportTranscriptMarkdown } from './export.ts';
import { ModelChoice } from './models.svelte.ts';
import { OpenConversation } from './open-conversation.svelte.ts';
import { is_local, message_outbox, type OutboxRow } from './outbox.svelte.ts';
import type { AgentProps } from './props.ts';
import { context_meter } from './usage.ts';
import { orbState } from './view.ts';

const decodeStarted = Schema.decodeUnknownEffect(Schema.Struct({ id: Schema.String }));
const decodeRestart = Schema.decodeUnknownEffect(RestartChat);
const decodeNotify = Schema.decodeUnknownOption(
	Schema.Union([
		Schema.Struct({ subscribed: Schema.Literal(false) }),
		Schema.Struct({ subscribed: Schema.Literal(true), channels: Schema.Array(Schema.String) })
	])
);

/** The message this panel posted last, working while it waits in the queue, or the send it saw fail. */
type LastSend =
	| { readonly status: 'idle' }
	| { readonly status: 'posted'; readonly id: string }
	| { readonly status: 'failed' };
/** The message a new chat is being started from. */
type Restart =
	| { readonly status: 'idle' }
	| { readonly status: 'pending'; readonly row: AgentRow }
	| { readonly status: 'failed'; readonly row: AgentRow; readonly problem: string };
/** What the panel asks before it does. */
export type Asking =
	{ readonly kind: 'stop' | 'plan' } | { readonly kind: 'delete'; readonly id: string };

/** The most selected record ids a message names; the rest are counted. */
const SELECTED = 50;
const selection_words = (selection: AgentDraft['selection']): string => {
	if (selection === null || selection.ids.length === 0) return '';
	const { model, ids } = selection,
		more = ids.length > SELECTED ? `, +${ids.length - SELECTED} more` : '';
	return `(Selection: ${model} [${ids.slice(0, SELECTED).join(', ')}${more}]) `;
};
/** A message's stored files as a send names them; one the server no longer holds has no id. */
const stored_refs = (files: AgentRow['files'] = []) =>
	files.flatMap(({ id, name, mime }) => (id === undefined ? [] : [{ id, name, mime }]));

export class Chat {
	readonly props: AgentProps;
	readonly acts = new PanelActs();
	readonly open: OpenConversation;
	readonly draft: MessageDraft;
	readonly models: ModelChoice;
	readonly #outbox = message_outbox();
	readonly #pendingThemeCalls = new Set<string>();
	#last_send = $state.raw<LastSend>({ status: 'idle' });
	restart = $state.raw<Restart>({ status: 'idle' });
	asking = $state.raw<Asking | null>(null);
	/** A sent message's edit is being stored. */
	revising = $state(false);
	changing_notify = $state(false);
	/** What the plan was last told to do, until the host answers. */
	plan_act = $state<'idle' | 'executing' | 'discarding'>('idle');
	/** The message box, and the file picker beside it. */
	editor = $state<HTMLElement | null>(null);
	picker = $state<HTMLInputElement | null>(null);

	constructor(props: AgentProps) {
		this.props = props;
		const { request, storage_key } = props;
		const asks = request.prompt !== undefined || request.send !== undefined;
		const id =
			request.conversation === undefined
				? asks
					? null
					: readPreference(storage_key)
				: request.conversation;
		this.open = new OpenConversation(props, this.acts, id, {
			arrived: (rows) => {
				this.#outbox.arrived(rows);
				let refreshed = false;
				for (const row of rows) {
					const isThemeCall =
						row.call?.scope === 'settings:set_theme' || row.call?.name === 'settings';
					if (!isThemeCall) continue;
					if (row.state === 'confirm' || row.state === 'approved' || row.state === 'running') {
						this.#pendingThemeCalls.add(row.id);
					} else if (row.state === null && this.#pendingThemeCalls.delete(row.id)) {
						refreshed = true;
					}
				}
				if (refreshed && typeof window !== 'undefined') {
					window.dispatchEvent(new CustomEvent('fuselage:theme-refresh'));
				}
			},
			gone: () => this.switch_to(null)
		});
		this.draft = new MessageDraft(props, this.acts, id);
		this.models = new ModelChoice(props, this.acts, this.open);
		// the shell's `?agent=` moved (back, forward, a link) while the panel is open
		watch(
			() => props.request.conversation,
			(asked) => {
				if (asked !== undefined) this.select(asked);
			},
			{ lazy: true }
		);
		let sent: string | undefined;
		watch(
			() => props.request.send,
			(send) => {
				if (send === undefined || send === sent) return;
				sent = send;
				const { conversation = null, prompt = '' } = props.request;
				if (conversation === null) this.select(null);
				this.draft.edit({ text: prompt });
				this.send();
			}
		);
	}

	get #agent() {
		return this.props.api.agent;
	}
	readonly file_href = (id: string): string => this.props.fuselage.file_url({ id });
	readonly rows = $derived.by((): readonly OutboxRow[] => [
		...this.open.rows,
		...this.#outbox.rows
	]);
	/** Messages posted while a turn runs wait here until its step ends and the next takes them. */
	readonly queued = $derived.by(() =>
		this.rows.filter((row) => row.role === 'user' && row.report === undefined && this.#waits(row))
	);
	readonly meter = $derived.by(() => context_meter(this.rows));
	readonly orb = $derived.by(() => {
		const sent = this.#last_send;
		return orbState({
			status: this.open.status,
			rows: this.rows,
			pending:
				sent.status === 'posted' && this.rows.find((row) => row.id === sent.id)?.state === 'queued',
			failed: sent.status === 'failed'
		});
	});
	/** A draft plan holds plan mode: the engine plans until it runs. */
	readonly drafting = $derived.by(() => this.open.current?.plan?.status === 'draft');
	readonly planning = $derived.by(() => this.draft.value.mode === 'plan' || this.drafting);

	#waits(row: AgentRow): boolean {
		return row.state === 'queued' && !this.#outbox.direct.has(row.id);
	}
	/** Steers the running turn from the transcript. One sent while none ran starts the next, so it reads as any message. */
	steers(row: AgentRow): boolean {
		return row.role === 'user' && !this.open.thread && this.#waits(row);
	}

	readonly fresh = (): void => this.switch_to(null);
	select(id: string | null): void {
		if (id !== this.open.id) this.switch_to(id);
	}
	switch_to(id: string | null): void {
		this.acts.problem = null;
		this.open.switch_to(id);
		this.#outbox.clear();
		this.#last_send = { status: 'idle' };
		this.draft.open(id);
	}

	/** Sends the draft: at the running turn's next step, `now`, or at `schedule` (an instant, or `finish`). */
	send(now = false, schedule?: string): void {
		const { open, draft, acts } = this,
			{ request, t } = this.props,
			message = draft.value,
			compacts = message.mode === 'compact';
		if (this.revising || (draft.empty && !compacts)) return;
		acts.problem = null;
		open.latest();
		const about =
			request.about === undefined
				? ''
				: `(${t('About')} ${request.about.model}/${request.about.id}) `;
		const written = message.text.trim() || (compacts ? '/compact' : ''),
			text = about + selection_words(message.selection) + written,
			stored = stored_refs(message.stored_files);
		if (stored.length !== message.stored_files.length) {
			acts.problem = t('Remove the unavailable attachment before sending.');
			return;
		}
		// on screen before any round trip: the conversation's creation and the post follow behind it
		const local = `local:${crypto.randomUUID()}`,
			mode = compacts ? 'compact' : this.planning ? 'plan' : undefined;
		this.#outbox.add({
			id: local,
			seq: Number.MAX_SAFE_INTEGER,
			after: open.window.rows.at(-1)?.seq ?? 0,
			role: 'user',
			text,
			state: schedule !== undefined ? 'scheduled' : open.status === 'running' ? 'queued' : null,
			...(schedule === undefined || schedule === 'finish' ? {} : { due: schedule }),
			tag: null,
			files: [...stored, ...message.files.map((file) => ({ name: file.name, mime: file.type }))]
		});
		const kept = compacts ? null : message.mode;
		draft.edit({ ...BLANK, mode: kept });
		let target = open.id;
		const failed = (problem: string) => {
			if (!this.#outbox.withdraw(local)) return;
			if (open.id === target) {
				this.#last_send = { status: 'failed' };
				acts.problem = problem;
				if (draft.untouched && draft.value.mode === kept) {
					draft.edit(message);
					this.focus();
					return;
				}
			}
			// A late reply belongs to the original conversation. Never merge files or replace new work.
			draft.set_aside(target, message);
		};
		const model = this.models.picked ?? undefined;
		acts.run(
			Effect.gen({ self: this }, function* () {
				const id = target ?? (yield* this.#start(written, model));
				if (target === null) {
					if (open.id === null) {
						draft.started(id);
						open.started(id);
						this.models.picked = null;
					}
					target = id;
				}
				const uploaded = yield* draft.uploads.stored(message.files);
				const output = yield* output_of(
					this.#agent.post(id, text, now, [...stored, ...uploaded], mode, schedule)
				);
				if (open.id !== target) return;
				const posted = yield* Effect.option(decodeStarted(output));
				const row = posted._tag === 'Some' ? posted.value.id : null;
				this.#last_send = row === null ? { status: 'idle' } : { status: 'posted', id: row };
				// a live patch can arrive before its post answers; so can a cancellation
				if (this.#outbox.acknowledge(local, row, open.window.rows) && row !== null)
					acts.act(this.#agent.dequeue(row));
			}).pipe(Effect.catch((cause) => Effect.sync(() => failed(cause.message))))
		);
	}
	/** Dispatches a short prompt collected by the decoupled voice interface into this real Norbius conversation. */
	dispatch_voice_prompt(
		prompt: string,
		options: { readonly steer?: boolean; readonly after_current?: boolean } = {}
	): Effect.Effect<
		{ readonly conversation: string; readonly message: string | null },
		{ readonly message: string }
	> {
		const { open, draft, acts } = this;
		const { request, t } = this.props;
		const written = prompt.trim();
		if (written === '') return Effect.fail({ message: t('Message cannot be empty.') });
		const schedule =
			options.after_current === true && open.status === 'running' ? 'finish' : undefined;
		const steer = schedule === undefined && options.steer === true;
		acts.problem = null;
		open.latest();
		const about =
			request.about === undefined
				? ''
				: `(${t('About')} ${request.about.model}/${request.about.id}) `;
		const text = about + written;
		const local = `local:${crypto.randomUUID()}`;
		this.#outbox.add({
			id: local,
			seq: Number.MAX_SAFE_INTEGER,
			after: open.window.rows.at(-1)?.seq ?? 0,
			role: 'user',
			text,
			state: schedule !== undefined ? 'scheduled' : open.status === 'running' ? 'queued' : null,
			tag: null,
			files: []
		});
		let target = open.id;
		const model = this.models.picked ?? undefined;
		return Effect.gen({ self: this }, function* () {
			const id = target ?? (yield* this.#start(written, model));
			if (target === null) {
				if (open.id === null) {
					draft.started(id);
					open.started(id);
					this.models.picked = null;
				}
				target = id;
			}
			const output = yield* output_of(this.#agent.post(id, text, steer, [], undefined, schedule));
			const posted = yield* Effect.option(decodeStarted(output));
			const row = posted._tag === 'Some' ? posted.value.id : null;
			if (open.id === target) {
				this.#last_send = row === null ? { status: 'idle' } : { status: 'posted', id: row };
				if (this.#outbox.acknowledge(local, row, open.window.rows) && row !== null)
					acts.act(this.#agent.dequeue(row));
			}
			return { conversation: id, message: row };
		}).pipe(
			Effect.tapError((cause) =>
				Effect.sync(() => {
					this.#outbox.withdraw(local);
					if (open.id === target) {
						this.#last_send = { status: 'failed' };
						acts.problem = cause.message;
					}
				})
			)
		);
	}
	/** A new conversation, named after its first line. */
	#start(
		text: string,
		model: string | undefined
	): Effect.Effect<string, { readonly message: string }> {
		const title = (text.split('\n')[0] ?? '').slice(0, 80) || undefined;
		return output_of(this.#agent.start(title, model)).pipe(
			Effect.flatMap((output) =>
				Effect.mapError(
					decodeStarted(output),
					(cause) => new AgentPanelFailed({ message: this.props.t('The request failed.'), cause })
				)
			),
			Effect.map(({ id }) => id)
		);
	}

	/** Rewrites a sent message; its stored files stay with it. */
	revise(row: AgentRow, text: string): void {
		if (this.revising) return;
		this.revising = true;
		this.acts.problem = null;
		this.acts.act(this.#agent.revise(row.id, text, stored_refs(row.files)), () => {
			this.revising = false;
		});
	}
	/** Takes back a message no turn has read. One still posting hides now, and is dequeued when its post answers. */
	remove(row: OutboxRow): void {
		const local = is_local(row),
			stored = local ? row.stored : row.id;
		if (local) this.#outbox.cancel(row);
		if (stored !== undefined) this.acts.act(this.#agent.dequeue(stored));
	}
	/** Moves one queued message to `to` (0 is next): a reorder, never a new post. */
	move(from: number, to: number): void {
		const { id } = this.open;
		// a message still posting has no stored id yet; it takes its place once the post answers
		if (id === null || to === from || this.queued.some(is_local)) return;
		const ids = this.queued.map((row) => row.id);
		if (ids[from] === undefined || ids[to] === undefined) return;
		ids.splice(to, 0, ...ids.splice(from, 1));
		this.acts.act(this.#agent.reorder(id, ids));
	}
	respond_now(): void {
		if (this.open.id !== null) this.acts.act(this.#agent.respond_now(this.open.id));
	}

	/** Opens the message's chat over again, with the message in the composer. */
	restart_from(row: AgentRow): void {
		if (this.restart.status === 'pending') return;
		const from = this.open.id,
			{ t } = this.props;
		const fail = (message: string) => (cause: unknown) => new AgentPanelFailed({ message, cause });
		this.restart = { status: 'pending', row };
		this.acts.run(
			output_of(this.#agent.restart(row.id)).pipe(
				Effect.filterOrFail(
					(output) => output !== undefined,
					fail(t('The chat could not be restarted.'))
				),
				Effect.flatMap((output) =>
					Effect.mapError(
						decodeRestart(output),
						fail(t('The new chat could not be opened. Find it in your conversations.'))
					)
				),
				Effect.match({
					onFailure: ({ message }) => {
						this.restart = { status: 'failed', row, problem: message };
					},
					onSuccess: ({ conversation, message, mode }) => {
						this.restart = { status: 'idle' };
						if (this.open.id !== from) return;
						this.select(conversation);
						this.draft.edit({
							text: message.text ?? '',
							stored_files: message.files ?? [],
							mode: mode === 'agent' ? null : mode
						});
						void tick().then(() => this.editor?.focus());
					}
				})
			)
		);
	}

	/** Stops a running conversation (what was queued is cancelled) or resumes a stopped one: this one, or a sub-agent's. */
	control(stop: boolean, id = this.open.id, refused?: () => void): void {
		if (id === null) return;
		this.acts.act(stop ? this.#agent.stop(id) : this.#agent.resume(id), (problem) => {
			if (problem !== null) refused?.();
		});
	}
	/** Archive, unarchive or delete one of the member's own; deleting the open one leaves for a new conversation. */
	manage(call: 'archive' | 'unarchive' | 'delete', id: string): void {
		this.acts.act(this.#agent[call](id), (problem) => {
			if (problem === null && call === 'delete' && this.open.id === id) this.fresh();
		});
	}
	/** Executing starts the draft (plan mode ends with it); discarding drops the plan. */
	plan(act: 'executing' | 'discarding'): void {
		const { id } = this.open;
		if (id === null) return;
		this.plan_act = act;
		this.acts.act(
			act === 'executing' ? this.#agent.execute_plan(id) : this.#agent.discard_plan(id),
			(problem) => {
				this.plan_act = 'idle';
				if (problem === null) this.draft.edit({ mode: null });
			}
		);
	}
	/** Stops an automation run the conversation started. */
	stop_run(id: string): void {
		this.acts.run(Effect.asVoid(this.props.api.stop_run(id)));
	}
	/** Asks for, or cancels, one message to the person when the running turn finishes or needs them. */
	toggle_notify(): void {
		const { open } = this,
			{ id } = open,
			{ t } = this.props;
		if (id === null || this.changing_notify) return;
		const next = !open.window.notify;
		this.changing_notify = true;
		this.acts.run(
			output_of(this.#agent.set_notify(id, next)).pipe(
				Effect.match({
					onFailure: ({ message }) => void toast.error(t(message)),
					onSuccess: (output) => {
						if (output === undefined) return;
						const told = decodeNotify(output);
						open.notified(told._tag === 'Some' ? told.value.subscribed : next);
						if (told._tag === 'None') return;
						if (!told.value.subscribed) {
							toast.info(t('Completion notification cancelled.'));
							return;
						}
						// the channels switched on in their Notifications settings; the bell turns none on
						const channels = told.value.channels.map((channel) => t(channel)).join(', ');
						toast.success(
							channels === ''
								? t('We’ll notify you here when Norbius finishes or needs you.')
								: t(
										'We’ll notify you here and on {channels} when Norbius finishes or needs you.'
									).replace('{channels}', channels)
						);
					}
				}),
				Effect.ensuring(
					Effect.sync(() => {
						this.changing_notify = false;
					})
				)
			)
		);
	}
	/** The whole conversation as a Markdown file, its messages before the loaded ones included. */
	export(): void {
		const { id, before, current } = this.open;
		this.acts.run(
			Effect.map(collectFullTranscript(id, this.rows, before, this.#agent.older), (rows) =>
				download_blob(exportTranscriptMarkdown(rows, current?.title), {
					name: 'conversation.md',
					mime: 'text/markdown'
				})
			)
		);
	}
	focus(): void {
		this.editor?.focus({ preventScroll: true });
	}
}
