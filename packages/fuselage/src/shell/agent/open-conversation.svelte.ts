import { watch } from '@norbital-ai/ui/behaviors';
import { observe } from '@norbital-ai/ui/effect';
import { equal_json } from '@norbital-ai/store/kind';
import { Effect } from 'effect';
import { getContext, tick } from 'svelte';
import type { AgentConversation, AgentRow } from '../../protocol/wire.ts';
import {
	ConversationsReadAnswer,
	TranscriptReadAnswer,
	type TranscriptAccess
} from '../api-types.ts';
import { writePreference } from '../preferences.ts';
import { SOUNDS, type Sounds } from '../sounds.ts';
import { AgentPanelFailed, type PanelActs } from './acts.svelte.ts';
import { attention } from './chime.ts';
import type { AgentProps } from './props.ts';

/** The transcript loads lazily: a live window of its latest messages, then earlier ones a page at a time. */
const WINDOW = 60,
	PAGE = 50;

type Files = NonNullable<AgentRow['files']>;
/** What the live read last answered. */
type Window = {
	readonly rows: readonly AgentRow[];
	/** The first row's seq; null when the whole conversation is here. */
	readonly from: number | null;
	readonly access: TranscriptAccess;
	readonly status: AgentConversation['status'];
	readonly notify: boolean;
	/** The conversation's files (`sys_conversation.inputs` / `outputs`): what came in, and what its work made. */
	readonly inputs: Files;
	readonly outputs: Files;
};
const UNREAD: Window = {
	rows: [],
	from: null,
	access: 'writable',
	status: 'idle',
	notify: false,
	inputs: [],
	outputs: []
};
/** The pages before the window; `before` is the seq the next one ends at, null when none is left, undefined until one is read. */
type Earlier = {
	readonly status: 'idle' | 'loading';
	readonly rows: readonly AgentRow[];
	readonly before?: number | null;
};
const NO_EARLIER: Earlier = { status: 'idle', rows: [] };

/** A patch decodes every row anew: one that reads as before keeps its object, so only a changed row is drawn again. */
const keep_rows = (held: readonly AgentRow[], next: readonly AgentRow[]): readonly AgentRow[] => {
	const by_id = new Map(held.map((row) => [row.id, row]));
	return next.map((row) => {
		const same = by_id.get(row.id);
		return same !== undefined && equal_json(same, row) ? same : row;
	});
};
const keep_files = (
	held: Files,
	next: (typeof TranscriptReadAnswer.Type)['inputs'] = []
): Files => {
	const files = next.map((file) => ({
		...file,
		name: file.name ?? 'file',
		mime: file.mime ?? ''
	}));
	return equal_json(held, files) ? held : files;
};

/** The conversation the panel shows, and the ones its reader may switch to. */
export class OpenConversation {
	readonly #props: AgentProps;
	readonly #acts: PanelActs;
	/** Null: a new one, which has its id once its first message is sent. */
	id = $state<string | null>(null);
	window = $state.raw<Window>(UNREAD);
	#earlier = $state.raw<Earlier>(NO_EARLIER);
	/** The transcript's scroll port (its origin is the bottom), and whether the reader follows its tail. */
	port = $state<HTMLElement | null>(null);
	pinned = $state(true);
	/** The walkthroughs already launched or passed; null until the transcript answers, for those it opens with are history. */
	#walkthroughs: Set<string> | null = null;

	readonly #transcript = observe(() =>
		this.id === null
			? null
			: this.#props.fuselage.observe(
					{ read: { m: 'transcript', a: [this.id, { tail: WINDOW }] } },
					TranscriptReadAnswer
				)
	);
	readonly #active = observe(() =>
		this.#props.fuselage.observe({ read: { m: 'conversations', a: [] } }, ConversationsReadAnswer)
	);
	readonly #archived = observe(() =>
		this.#props.fuselage.observe(
			{ read: { m: 'conversations', a: [{ archived: true }] } },
			ConversationsReadAnswer
		)
	);
	/** The member's own conversations and the envoy threads they may read. */
	readonly list = $derived([
		...(this.#active.current?.rows ?? []),
		...(this.#archived.current?.rows ?? [])
	]);
	/** Another member's conversation, which only an administrator may read. */
	readonly #inspected = observe(() =>
		this.#props.admin === true && this.id !== null && !this.list.some((one) => one.id === this.id)
			? this.#props.fuselage.observe(
					{ read: { m: 'conversations', a: [{ scope: 'workspace', id: this.id }] } },
					ConversationsReadAnswer
				)
			: null
	);
	readonly current = $derived(
		this.list.find((one) => one.id === this.id) ?? this.#inspected.current?.rows[0]
	);
	readonly status = $derived(this.current?.status ?? this.window.status);
	readonly rows = $derived([...this.#earlier.rows, ...this.window.rows]);
	/** The seq the earlier messages end at; null when all of them are here. */
	readonly before = $derived(
		this.window.from === null || this.#earlier.before === undefined
			? this.window.from
			: this.#earlier.before
	);

	/** `arrived` hears every answer's rows as they are shown; `gone` that the conversation is no longer there. */
	constructor(
		props: AgentProps,
		acts: PanelActs,
		id: string | null,
		on: { arrived: (rows: readonly AgentRow[]) => void; gone: () => void }
	) {
		this.#props = props;
		this.#acts = acts;
		this.id = id;
		watch(
			() => this.id,
			(id) => {
				props.on_conversation?.(id);
				// only forgotten here: a writable conversation is remembered once its transcript confirms the write access
				if (id === null) writePreference(props.storage_key, null);
			}
		);
		const chime = getContext<Sounds | undefined>(SOUNDS);
		const heard = attention();
		watch([() => this.id, () => this.#transcript.current], ([id, answer]) => {
			const kind = heard(answer === undefined ? null : id, answer?.rows ?? []);
			if (kind !== null) chime?.play(kind);
		});
		watch([() => this.#transcript.current, () => this.#transcript.error], ([answer, failure]) => {
			if (failure?._tag === 'ReadFailed' && failure.code === 'not_found') return on.gone();
			if (answer === undefined || this.id === null) return;
			this.window = {
				rows: keep_rows(this.window.rows, answer.rows),
				from: answer.from ?? null,
				access: answer.access,
				status: answer.status ?? 'idle',
				notify: answer.notify === true,
				inputs: keep_files(this.window.inputs, answer.inputs),
				outputs: keep_files(this.window.outputs, answer.outputs)
			};
			on.arrived(this.window.rows);
			if (this.writable) writePreference(props.storage_key, this.id);
			this.#launch_walkthrough();
		});
	}

	get writable(): boolean {
		return this.window.access === 'writable';
	}
	/** An envoy's channel conversation. */
	get thread(): boolean {
		return this.window.access === 'thread';
	}
	get automation(): boolean {
		return this.window.access === 'automation';
	}
	get failed(): boolean {
		return this.#transcript.error !== undefined;
	}
	/** The transcript has answered. */
	get read(): boolean {
		return this.#transcript.current !== undefined;
	}
	get loading_earlier(): boolean {
		return this.#earlier.status === 'loading';
	}

	switch_to(id: string | null): void {
		this.id = id;
		this.window = UNREAD;
		this.#earlier = NO_EARLIER;
		this.#walkthroughs = null;
		this.latest();
	}
	/** The new conversation exists now: all it holds happens before its reader's eyes. */
	started(id: string): void {
		this.id = id;
		this.#walkthroughs = new Set();
	}
	notified(notify: boolean): void {
		this.window = { ...this.window, notify };
	}
	retry(): Effect.Effect<void> {
		return this.#transcript.refetch();
	}
	latest(): void {
		this.pinned = true;
		this.port?.scrollTo({ top: 0, behavior: 'instant' });
	}
	/** Joins the page of messages before the loaded ones, with the reader's place kept. */
	load_earlier(): void {
		const { id, before, port } = this;
		if (this.loading_earlier || id === null || before === null) return;
		const loading: Earlier = { ...this.#earlier, status: 'loading' };
		this.#earlier = loading;
		this.#acts.run(
			Effect.gen({ self: this }, function* () {
				const answer = yield* Effect.result(this.#props.api.agent.older(id, before, PAGE));
				// another conversation opened meanwhile
				if (this.#earlier !== loading) return;
				if (answer._tag === 'Failure' || port === null) {
					this.#earlier = { ...loading, status: 'idle' };
					return;
				}
				const top = port.scrollTop,
					page = answer.success;
				const joined: Earlier = {
					status: 'idle',
					rows: [...page.rows, ...loading.rows],
					before: page.more ? page.first : null
				};
				this.#earlier = joined;
				yield* Effect.tryPromise({
					try: () => tick(),
					catch: (cause) =>
						new AgentPanelFailed({
							message: this.#props.t('The transcript could not be rendered.'),
							cause
						})
				});
				if (this.#earlier === joined && this.port === port) port.scrollTop = top;
			})
		);
	}

	/** A walkthrough Norbius started since the transcript opened: the last one launches. */
	#launch_walkthrough(): void {
		const steps = this.window.rows.filter((row) => row.tool?.walkthrough !== undefined);
		if (this.#walkthroughs === null) {
			this.#walkthroughs = new Set(steps.map((row) => row.id));
			return;
		}
		const { on_walkthrough = null } = this.#props;
		if (!this.writable || on_walkthrough === null) return;
		const passed = this.#walkthroughs;
		const started = steps.filter(
			({ id, tool }) => tool?.running !== true && tool?.failed !== true && !passed.has(id)
		);
		for (const { id } of started) passed.add(id);
		const goal = started.at(-1)?.tool?.walkthrough;
		if (goal !== undefined) on_walkthrough(goal);
	}
}
