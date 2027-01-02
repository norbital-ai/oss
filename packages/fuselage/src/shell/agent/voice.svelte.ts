import { watch } from '@norbital-ai/ui/behaviors';
import { Effect, Predicate, Schema } from 'effect';
import { getContext } from 'svelte';
import type { AgentConversation } from '../../protocol/wire.ts';
import type { ShellApi } from '../api-types.ts';
import { SOUNDS, type Sounds } from '../sounds.ts';
import { output_of } from './acts.svelte.ts';
import type { Chat } from './chat.svelte.ts';
import {
	bytes_to_base64,
	is_voice_audio_supported,
	open_voice_audio,
	pcm16_to_wav_base64,
	type VoiceAudioHandle
} from './voice-audio.ts';
import {
	DEFAULT_VOICE_MODEL,
	snoop_session_transcript,
	STOPPED,
	summarize_norbius_state,
	VOICE_MODELS,
	VOICE_TOOLS,
	voice_system_prompt,
	type SnoopedTranscript
} from './voice-format.ts';
import {
	HOLD_MS,
	NO_TASKS,
	READ_MS,
	stepDesk,
	type Desk,
	type News,
	type NorbiusSnapshot,
	type TaskEvent,
	type TaskTodo
} from './voice-tasks.kernel.ts';
import {
	is_thinking_filler,
	match_wake_phrase,
	start_wake_listener,
	type WakeListenerHandle
} from './voice-wake.ts';
import {
	answerTime,
	GREETING_MS,
	isOf,
	isPaused,
	noteTime,
	NOTHING_SAID,
	sends,
	stepCall,
	stepOutbox,
	type Call,
	type CallEvent,
	type CallTodo,
	type Outbox,
	type OutboxEvent,
	type VoiceModelId,
	type VoiceModelMode,
	type VoiceTurnMode
} from './voice.kernel.ts';

const VOICE_ENDPOINT = '/__colony/voice/live';
const decodeId = Schema.decodeUnknownEffect(Schema.Struct({ id: Schema.String }));
const HELD_BACK = 'Workspace credit limit reached or access is paused for billing.';
/**
 * What the host's code for refusing a call, or its reason for ending one, says to the person: a key of the shell's catalogue.
 * The host's own message is English, and may be for whoever runs it.
 */
const TOLD: Readonly<Record<string, string>> = {
	access: 'Workspace access changed; live voice closed.',
	creditLimit: HELD_BACK,
	forbidden: 'Live voice is only for staff of this workspace.',
	idle: 'Live voice closed after being idle.',
	limit: 'Live voice session reached its 15-minute limit.',
	maintenance: 'This workspace is being updated. It is back in a moment.',
	notLive: 'Live voice works only in the live workspace.',
	notMember: 'You are no longer a member of this workspace.',
	paymentRequired: HELD_BACK,
	previewing: 'Stop previewing to use live voice.',
	reloading: 'Live voice paused while the server reloaded. Tap Retry to reconnect.',
	replaced: 'Live voice moved to another tab.',
	unauthenticated: 'You are signed out. Sign in and try again.',
	unconfigured: 'Voice calls are not set up for this workspace.',
	unknownModel: 'This voice model is not available. Choose another and try again.',
	workspaceSuspended: 'This workspace has been suspended.'
};

export type VoiceAttention =
	| {
			readonly kind: 'confirm';
			readonly session_id: string;
			readonly title: string;
			readonly action: string;
			readonly summary: string;
	  }
	| {
			readonly kind: 'question';
			readonly session_id: string;
			readonly title: string;
			readonly summary: string;
	  };

export type TrackedSessionView = Readonly<{
	id: string;
	title: string;
	prompt: string;
	state: NorbiusSnapshot['state'];
	detail: string;
	started_at: number;
}>;

export type VoicePhase =
	| { readonly kind: 'idle'; readonly model: VoiceModelId; readonly turn_mode: VoiceTurnMode }
	| { readonly kind: 'connecting'; readonly model: VoiceModelId; readonly turn_mode: VoiceTurnMode }
	| {
			readonly kind: 'live';
			readonly session: string;
			readonly model: VoiceModelId;
			readonly mode: VoiceModelMode;
			readonly turn_mode: VoiceTurnMode;
			readonly ready: boolean;
			readonly turn: 'listening' | 'user_speaking' | 'speaking';
			readonly muted: boolean;
			readonly standby: boolean;
			readonly wake_state: 'off' | 'listening' | 'unavailable';
			readonly holding_to_talk: boolean;
			readonly level: number;
			readonly out_level: number;
			readonly user_caption: string;
			readonly agent_caption: string;
			readonly cost_usd: number;
			readonly tracked: readonly TrackedSessionView[];
			readonly worker: NorbiusSnapshot['state'];
			readonly worker_detail: string;
			readonly worker_started_at: number | null;
			readonly attention: VoiceAttention | null;
	  }
	| {
			readonly kind: 'error';
			readonly model: VoiceModelId;
			readonly turn_mode: VoiceTurnMode;
			readonly message: string;
	  };

type LivePhase = Extract<VoicePhase, { readonly kind: 'live' }>;
/** What a live call shows beside where it stands. */
type Shown = Pick<
	LivePhase,
	| 'level'
	| 'out_level'
	| 'user_caption'
	| 'agent_caption'
	| 'cost_usd'
	| 'tracked'
	| 'worker'
	| 'worker_detail'
	| 'worker_started_at'
	| 'attention'
>;
const NEW_LINE: Shown = {
	level: 0,
	out_level: 0,
	user_caption: '',
	agent_caption: '',
	cost_usd: 0,
	tracked: [],
	worker: 'idle',
	worker_detail: '',
	worker_started_at: null,
	attention: null
};
const phase_of = (call: Call, shown: Shown): VoicePhase => {
	const { model, turn_mode } = call;
	if (call.kind === 'error') return { kind: 'error', model, turn_mode, message: call.message };
	if (call.kind !== 'live') return { kind: call.kind, model, turn_mode };
	const { session, mode, ready, turn, mic } = call;
	const muted = mic !== 'open' && mic !== 'held';
	const standby = isPaused(mic);
	return {
		...shown,
		kind: 'live',
		session,
		model,
		mode,
		turn_mode,
		ready,
		turn,
		muted,
		standby,
		// Universal audio-burst wake detection works in every browser with an active mic.
		wake_state: standby ? 'listening' : 'off',
		holding_to_talk: mic === 'held',
		level: muted ? 0 : shown.level
	};
};

/** What the page shows of a task and tells of it; where it stands is the desk's (`voice-tasks.kernel.ts`). */
type TrackedSession = {
	readonly id: string;
	title: string;
	readonly prompt: string;
	readonly afterSeq: number;
	readonly sent: 'queued' | 'steered' | 'dispatched';
	state: NorbiusSnapshot['state'];
	detail: string;
	readonly startedAt: number;
};
/** What the voice model is told of a task: `instruction` is how to say it. */
const update_of = (
	entry: TrackedSession,
	news: News
): {
	readonly status: string;
	readonly session_id: string;
	readonly title: string;
	readonly action?: string;
	readonly summary: string;
	readonly instruction?: string;
} => {
	const at = { session_id: entry.id, title: entry.title };
	const { summary } = news;
	switch (news.state) {
		case 'needs_confirmation':
			return {
				status: 'needs_confirmation',
				...at,
				action: news.action,
				summary,
				instruction:
					'Tell the user naturally (no bullet points) what Norbius staged in this session and ask them to tap Approve or Decline on the confirmation card.'
			};
		case 'needs_answer':
			return {
				status: 'needs_answer',
				...at,
				summary,
				instruction:
					'Ask the user Norbius’s question naturally; once they answer, send it back to that session with delegate_task.'
			};
		case 'replied':
			return { status: 'completed', ...at, summary };
		case 'stopped':
			return { status: 'stopped', ...at, summary };
	}
};

/** What tells the voice model of finished work: a note, or the answer to the tool call that waits for it. */
type Telling =
	| { readonly kind: 'note'; readonly text: string }
	| { readonly kind: 'tool_output'; readonly call_id: string; readonly output: string };

type DownFrame = {
	readonly event: string;
	readonly data: unknown;
};

const parse_args = (raw: string): Record<string, unknown> => {
	try {
		const parsed: unknown = JSON.parse(raw);
		return Predicate.isObject(parsed) ? parsed : {};
	} catch {
		return {};
	}
};

const concat_bytes = (chunks: readonly Uint8Array[]): Uint8Array => {
	if (chunks.length === 1 && chunks[0] !== undefined) return chunks[0];
	let total = 0;
	for (const chunk of chunks) total += chunk.byteLength;
	const merged = new Uint8Array(total);
	let offset = 0;
	for (const chunk of chunks) {
		merged.set(chunk, offset);
		offset += chunk.byteLength;
	}
	return merged;
};

export type VoiceHost = Readonly<{
	readonly api: ShellApi;
	/** The language the person selected (`selectedLanguage`), if any: a call answers in it and listens for it. */
	readonly language: () => string | undefined;
	/** The workspace's declared internationalization languages (`workspace.languages`), if any. */
	readonly languages?: () => readonly string[] | undefined;
	readonly t: (key: string) => string;
	readonly about: () => { readonly model: string; readonly id: string } | undefined;
	readonly conversations: () => readonly AgentConversation[];
	readonly default_conversation_id: () => string | null;
	readonly open_conversation: (id: string) => void;
	readonly open_voice_stage: () => void;
}>;

/** Builds a fallback `VoiceHost` from an isolated `Chat` panel when no shell host is supplied. */
export const voice_host_from_chat = (chat: Chat): VoiceHost => ({
	api: chat.props.api,
	language: () => chat.props.language,
	languages: () => chat.props.languages,
	t: (key) => chat.props.t(key),
	about: () => chat.props.request.about,
	conversations: () => chat.open.list,
	default_conversation_id: () => chat.open.id,
	open_conversation: (id) => chat.select(id),
	open_voice_stage: () => {}
});

/**
 * Decoupled live voice controller for Norbius.
 * Owned by the workspace shell so active or paused voice calls survive closing the Norbius side sheet,
 * while seamlessly attaching to the open `Chat` panel whenever it is mounted.
 */
export class VoiceSession {
	readonly #host: VoiceHost;
	readonly #sounds: Sounds | undefined;
	readonly supported = is_voice_audio_supported();
	#call: Call = { kind: 'idle', nth: 0, model: DEFAULT_VOICE_MODEL, turn_mode: 'auto' };
	phase = $state.raw<VoicePhase>(phase_of(this.#call, NEW_LINE));
	/** `'voice'`: standalone Norbius voice stage; `'chat'`: conversation transcript view. */
	view = $state<'voice' | 'chat'>('voice');
	#chat = $state.raw<Chat | null>(null);

	#desk: Desk = NO_TASKS;
	#audio: VoiceAudioHandle | null = null;
	#closing: Promise<void> = Promise.resolve();
	#wake: WakeListenerHandle | null = null;
	#greeting: ReturnType<typeof setTimeout> | undefined;
	#reads: ReturnType<typeof setInterval> | undefined;
	/** The timer of each tool call that waits for its task. */
	readonly #holds = new Map<string, ReturnType<typeof setTimeout>>();
	#abort: AbortController | null = null;
	/** Which press of the key that is held to talk this is. */
	#press = 0;
	#outbox: Outbox = NOTHING_SAID;
	/** The news that waits to be told, oldest first. */
	#untold: Telling[] = [];
	readonly #tracked = new Map<string, TrackedSession>();

	constructor(host: VoiceHost) {
		this.#host = host;
		this.#sounds = getContext<Sounds | undefined>(SOUNDS);
		watch(
			[
				() => this.#host.conversations(),
				() => this.#chat?.open.status,
				() => this.#chat?.open.rows,
				() => this.#chat?.open.id,
				() => this.#chat?.open.list
			],
			() => {
				this.#sync_sessions();
			}
		);
	}

	/** Attaches an open `AgentPanel`'s `Chat` state and returns a disposer that detaches without ending voice. */
	attach_chat(chat: Chat): () => void {
		this.#chat = chat;
		this.#sync_sessions();
		return () => {
			if (this.#chat === chat) {
				this.#chat = null;
				this.#tend({ kind: 'screen' });
			}
		};
	}

	get active(): boolean {
		return this.phase.kind === 'connecting' || this.phase.kind === 'live';
	}

	get in_voice_view(): boolean {
		return this.phase.kind !== 'idle' && this.view === 'voice';
	}

	/** Takes `event` into the call, shows where that leaves it (`first`: what a line shows as it opens), and does what follows. */
	#take(event: CallEvent, first: Shown = NEW_LINE): void {
		const { call, todo } = stepCall(this.#call, event);
		if (call !== this.#call) {
			this.#call = call;
			this.phase = phase_of(call, this.phase.kind === 'live' ? this.phase : first);
		}
		for (const next of todo) this.#do(next);
	}

	#do(next: CallTodo): void {
		switch (next.do) {
			case 'capture':
				this.#audio?.set_capture_mode(next.as);
				return;
			case 'play':
				this.#audio?.play_pcm24k(next.pcm);
				return;
			case 'finish_utterance':
				this.#audio?.finish_utterance();
				return;
			case 'clear_playback':
				this.#audio?.clear_playback();
				return;
			case 'chime':
				this.#sounds?.play('complete');
				return;
			case 'listen_for_name': {
				// Optional browser SpeechRecognition turbo path; errors never disable universal burst wake.
				const lang = this.#host.language();
				this.#wake = start_wake_listener({
					...(lang === undefined ? {} : { lang }),
					on_state: () => {},
					on_wake: (trailing) =>
						this.#take({ kind: 'heard', of: next.of, pause: next.pause, trailing })
				});
				return;
			}
			case 'stop_listening':
				this.#wake?.stop();
				this.#wake = null;
				return;
			case 'check_burst':
				void this.#check_burst(next);
				return;
			case 'start_greeting':
				this.#greeting = setTimeout(
					() => this.#take({ kind: 'greeting_due', of: next.of }),
					GREETING_MS
				);
				return;
			case 'clear_greeting':
				clearTimeout(this.#greeting);
				return;
			case 'greet':
				void this.#post_command(next.session, {
					kind: 'note',
					text: '[User called "Hey Norbius" to wake you from pause. Reply warmly in 2 to 4 natural words like "I’m here." or "Yeah, go ahead."]',
					respond: true
				});
				return;
			case 'note':
				void this.#post_command(next.session, { kind: 'note', text: next.text, respond: true });
				return;
			case 'flush_news':
				this.#tell_news();
				return;
			case 'set_up':
				this.#send_setup(next.session, next.mode, next.turn_mode);
				return;
			case 'end_turn':
				this.#say({ kind: 'commit' });
				return;
			case 'clear_input':
				this.#say({ kind: 'clear_input' });
				return;
			case 'post':
				void this.#post_command(next.session, { kind: next.command });
				return;
			case 'forget_work':
				this.#tend({ kind: 'forget' });
				this.#tracked.clear();
				this.#outbox = NOTHING_SAID;
				this.#untold = [];
				return;
			case 'close_line': {
				this.#abort?.abort();
				this.#abort = null;
				const audio = this.#audio;
				this.#audio = null;
				if (audio !== null) this.#closing = audio.close();
				return;
			}
			case 'restart':
				void this.stop().then(() => this.start(next.model, next.turn_mode));
		}
	}

	#conversation_list(): readonly AgentConversation[] {
		return this.#chat?.open.list ?? this.#host.conversations();
	}

	#open_id(): string | null {
		return this.#chat?.open.id ?? this.#host.default_conversation_id();
	}

	set_view(next: 'voice' | 'chat'): void {
		this.view = next;
	}

	/** Reopens the Norbius panel straight into the full Live Voice stage (used by the floating FAB). */
	open_stage(): void {
		this.view = 'voice';
		this.#host.open_voice_stage();
	}

	/** Samples normalized [-1, 1] real-time audio waveform into `target` for organic speech rendering. */
	sample_wave(source: 'in' | 'out', target: Float32Array): number {
		return this.#audio?.sample_wave(source, target) ?? 0;
	}

	focus_session(sessionId: string): void {
		this.view = 'chat';
		this.#chat?.select(sessionId);
		this.#host.open_conversation(sessionId);
	}

	select_model(model: VoiceModelId): void {
		this.#take({ kind: 'choose_model', model });
	}

	select_turn_mode(turn_mode: VoiceTurnMode): void {
		this.#take({ kind: 'choose_turns', turn_mode });
	}

	async start(
		model: VoiceModelId = this.phase.model,
		turn_mode: VoiceTurnMode = this.phase.turn_mode
	): Promise<void> {
		if (!this.supported) {
			this.#take({
				kind: 'unsupported',
				model,
				turn_mode,
				message: this.#host.t('Live voice is not supported in this browser.')
			});
			return;
		}
		const of = this.#call.nth + 1;
		this.#take({ kind: 'start', model, turn_mode });
		if (!isOf(this.#call, of)) return;
		this.view = 'voice';

		let audio: VoiceAudioHandle;
		try {
			audio = await open_voice_audio({
				on_pcm24k: (pcm) => {
					if (isOf(this.#call, of) && sends(this.#call))
						this.#say({ kind: 'audio', pcm, mic: this.#call.mic });
				},
				on_standby_burst: (bytes) => this.#take({ kind: 'burst', of, pcm: bytes }),
				on_level: (level) => {
					if (!isOf(this.#call, of) || this.phase.kind !== 'live') return;
					this.phase = { ...this.phase, level };
				},
				on_output_level: (out_level) => {
					if (!isOf(this.#call, of) || this.phase.kind !== 'live') return;
					this.phase = { ...this.phase, out_level };
				}
			});
		} catch (cause) {
			const message =
				cause instanceof DOMException && cause.name === 'NotAllowedError'
					? this.#host.t('Allow microphone access in Settings and try again.')
					: this.#host.t('Could not start microphone audio. Check your microphone and try again.');
			this.#take({ kind: 'ended', of, message });
			return;
		}
		if (!isOf(this.#call, of)) {
			await audio.close();
			return;
		}
		this.#audio = audio;
		const abort = new AbortController();
		this.#abort = abort;

		try {
			const response = await fetch(`${VOICE_ENDPOINT}?model=${encodeURIComponent(model)}`, {
				method: 'GET',
				headers: { accept: 'application/x-ndjson' },
				signal: abort.signal
			});
			if (!response.ok || response.body === null) {
				let code: unknown;
				try {
					const payload: unknown = await response.json();
					if (Predicate.isObject(payload) && Predicate.isObject(payload.error))
						code = payload.error.code;
				} catch {
					// fuselage-check:allow empty-catch -- non-JSON error response falls back to default message
				}
				this.#take({
					kind: 'ended',
					of,
					message: this.#told(code, 'Could not connect to live voice.')
				});
				return;
			}

			const reader = response.body.getReader();
			const decoder = new TextDecoder();
			let carry = '';
			while (isOf(this.#call, of)) {
				const { done, value } = await reader.read();
				if (done) break;
				carry += decoder.decode(value, { stream: true });
				let cut = carry.indexOf('\n');
				while (cut >= 0) {
					const line = carry.slice(0, cut).trim();
					carry = carry.slice(cut + 1);
					if (line !== '') this.#handle_frame(of, line);
					cut = carry.indexOf('\n');
				}
			}
			this.#take({
				kind: 'ended',
				of,
				message: this.#host.t('Live voice disconnected. Tap Retry to reconnect.')
			});
		} catch (cause) {
			// a call that was hung up breaks its own line
			if (!isOf(this.#call, of)) return;
			console.warn('[fuselage] Live voice line broke:', cause);
			this.#take({
				kind: 'ended',
				of,
				message: this.#host.t('Live voice connection was interrupted.')
			});
		}
	}

	async stop(): Promise<void> {
		this.#take({ kind: 'hang_up' });
		await this.#closing;
	}

	toggle_mute(): void {
		this.#take({ kind: 'mute' });
	}

	enter_standby(): void {
		this.#take({ kind: 'pause' });
	}

	resume_from_standby(): void {
		this.#take({ kind: 'resume' });
	}

	hold_talk_start(): void {
		this.#press += 1;
		this.#take({ kind: 'hold' });
	}

	/** Lets go once the microphone has handed over the end of the sentence, unless they press again before it has. */
	hold_talk_end(): void {
		const press = this.#press;
		void this.#audio?.rest().then(() => {
			if (press === this.#press) this.#take({ kind: 'release' });
		});
	}

	interrupt(): void {
		this.#take({ kind: 'interrupt' });
	}

	async #check_burst(burst: Extract<CallTodo, { readonly do: 'check_burst' }>): Promise<void> {
		let trailing: string | null = null;
		try {
			const response = await fetch(VOICE_ENDPOINT, {
				method: 'POST',
				headers: { 'content-type': 'application/json' },
				body: JSON.stringify({
					session: burst.session,
					command: { kind: 'check_wake', wav: pcm16_to_wav_base64(burst.pcm) }
				})
			});
			if (response.ok) {
				const payload: unknown = await response.json();
				const hit = match_wake_phrase(
					Predicate.isObject(payload) && typeof payload.transcript === 'string'
						? payload.transcript
						: ''
				);
				if (hit.matched) trailing = hit.trailing;
			}
		} catch {
			// fuselage-check:allow empty-catch -- transient wake-check failure stays quietly in standby
		}
		this.#take({ kind: 'heard', of: burst.of, pause: burst.pause, trailing });
	}

	#visible_sessions() {
		const openId = this.#open_id();
		return this.#conversation_list()
			.filter((conv) => conv.archived !== true && conv.parent == null)
			.slice(0, 12)
			.map((conv) => ({
				id: conv.id,
				title: conv.title?.trim() || 'Untitled session',
				status: conv.status,
				active: conv.id === openId,
				read_only: conv.envoy !== null || conv.run !== undefined,
				updated_at: conv.at
			}));
	}

	#send_setup(session: string, mode: VoiceModelMode, turn_mode: VoiceTurnMode): void {
		const about = this.#host.about();
		const language = this.#host.language();
		const languages = this.#host.languages?.();
		const sessions = this.#visible_sessions();
		const instructions = voice_system_prompt({
			mode,
			sessions,
			...(about === undefined ? {} : { about }),
			...(language === undefined ? {} : { language }),
			...(languages === undefined ? {} : { languages })
		});
		void this.#post_command(session, {
			kind: 'setup',
			instructions,
			turn_mode,
			tools: VOICE_TOOLS
		});
	}

	/** Takes `event` to the tasks this call gave, with the session on the screen, and does what follows. */
	#tend(event: TaskEvent): void {
		const { desk, todo } = stepDesk(this.#desk, event, this.#chat?.open.id ?? null);
		this.#desk = desk;
		for (const next of todo) this.#do_task(next);
	}

	#do_task(next: TaskTodo): void {
		switch (next.do) {
			case 'start_hold':
				this.#holds.set(
					next.call,
					setTimeout(() => {
						this.#holds.delete(next.call);
						this.#tend({
							kind: 'hold_over',
							call: next.call,
							answer: answerTime(this.#call)
						});
					}, HOLD_MS)
				);
				return;
			case 'clear_hold':
				clearTimeout(this.#holds.get(next.call));
				this.#holds.delete(next.call);
				return;
			case 'start_reads':
				this.#reads = setInterval(() => this.#tend({ kind: 'read_due' }), READ_MS);
				return;
			case 'stop_reads':
				clearInterval(this.#reads);
				return;
			case 'chime':
				this.#sounds?.play(next.as);
				return;
		}
		const entry = this.#tracked.get(next.id);
		if (entry === undefined) return;
		switch (next.do) {
			case 'read':
				void this.#read_session_snapshot(entry.id, entry.afterSeq).then((snap) =>
					this.#tend({
						kind: 'shown',
						id: entry.id,
						by: next.nth,
						snap,
						note: noteTime(this.#call),
						answer: answerTime(this.#call)
					})
				);
				return;
			case 'show':
				entry.state = next.snap.state;
				entry.detail = next.snap.summary;
				this.#refresh_phase_worker();
				return;
			case 'answer_given':
				this.#tell({
					kind: 'tool_output',
					call_id: next.call,
					output: JSON.stringify({
						status: entry.sent,
						session_id: entry.id,
						title: entry.title,
						active_sessions: this.#tracked.size,
						note: 'Norbius is handling this in the background. Give a quick natural acknowledgment in prose and stay free to chat, steer, or start other tasks.'
					})
				});
				return;
			case 'answer_still':
				this.#tell({
					kind: 'tool_output',
					call_id: next.call,
					output: JSON.stringify({
						status: 'still_working',
						session_id: entry.id,
						title: entry.title,
						summary: entry.detail,
						note: 'Norbius is still running in the background. Let the user know naturally and offer to check it in a moment.'
					})
				});
				return;
			case 'answer_stopped':
				this.#tell({
					kind: 'tool_output',
					call_id: next.call,
					output: JSON.stringify(
						update_of(entry, { state: 'stopped', summary: STOPPED, row_id: null })
					)
				});
				return;
			case 'answer':
				this.#untold.push({
					kind: 'tool_output',
					call_id: next.call,
					output: JSON.stringify(update_of(entry, next.news))
				});
				break;
			case 'note': {
				const { status, summary, instruction } = update_of(entry, next.news);
				const note = `[Front desk update — session "${entry.title}" (${status})]: ${summary}${instruction === undefined ? '' : ` ${instruction}`} Report this back in 1 to 2 natural conversational sentences with no bullet points or lists.`;
				this.#untold.push({ kind: 'note', text: note });
			}
		}
		if (next.when === 'now') this.#tell_news();
	}

	/** Tells the voice model all the news that waits: its notes as one, so that it speaks of them in one go. */
	#tell_news(): void {
		const untold = this.#untold.splice(0);
		const notes = untold.flatMap((one) => (one.kind === 'note' ? [one.text] : []));
		if (notes.length > 0) this.#tell({ kind: 'note', text: notes.join('\n'), respond: true });
		for (const one of untold) if (one.kind === 'tool_output') this.#tell(one);
	}

	#tracked_views(): readonly TrackedSessionView[] {
		return [...this.#tracked.values()]
			.sort((a, b) => b.startedAt - a.startedAt)
			.slice(0, 4)
			.map((entry) => ({
				id: entry.id,
				title: entry.title,
				prompt: entry.prompt,
				state: entry.state,
				detail: entry.detail,
				started_at: entry.startedAt
			}));
	}

	async #post_command(session: string, command: Record<string, unknown>): Promise<boolean> {
		try {
			const response = await fetch(VOICE_ENDPOINT, {
				method: 'POST',
				headers: { 'content-type': 'application/json' },
				body: JSON.stringify({ session, command })
			});
			return response.ok;
		} catch {
			return false;
		}
	}

	/** Posts to the line of the live call. */
	#tell(command: Record<string, unknown>): void {
		if (this.#call.kind === 'live') void this.#post_command(this.#call.session, command);
	}

	/** Takes `event` to what goes down the line in order, and sends what is next. */
	#say(event: OutboxEvent): void {
		if (this.#call.kind !== 'live') return;
		const { nth: of, session } = this.#call;
		const { outbox, send } = stepOutbox(this.#outbox, event);
		this.#outbox = outbox;
		if (send === null) return;
		const command =
			send.kind === 'audio'
				? { kind: send.kind, pcm24k: bytes_to_base64(concat_bytes(send.pcm)) }
				: send;
		void this.#post_command(session, command).then(() => {
			if (isOf(this.#call, of)) this.#say({ kind: 'sent' });
		});
	}

	/** What `code` says to the person in their language, `otherwise` for one the shell does not know. */
	#told(code: unknown, otherwise: string): string {
		return this.#host.t((typeof code === 'string' ? TOLD[code] : undefined) ?? otherwise);
	}

	#handle_frame(of: number, line: string): void {
		if (!isOf(this.#call, of)) return;
		let frame: DownFrame;
		try {
			const parsed: unknown = JSON.parse(line);
			if (!Predicate.isObject(parsed) || typeof parsed.event !== 'string') return;
			frame = { event: parsed.event, data: parsed.data };
		} catch {
			return;
		}

		switch (frame.event) {
			case 'ready': {
				const data = frame.data;
				if (!Predicate.isObject(data) || typeof data.session !== 'string') return;
				const matched =
					typeof data.model === 'string'
						? VOICE_MODELS.find((entry) => entry.id === data.model)?.id
						: undefined;
				const model = matched ?? this.phase.model;
				const mode: VoiceModelMode = data.mode === 'duplex' ? 'duplex' : 'async';
				const snapshot =
					this.#chat !== null
						? summarize_norbius_state(this.#chat.open.status, this.#chat.open.rows)
						: ({ state: 'idle', summary: 'Norbius is idle and ready.', row_id: null } as const);
				this.#take(
					{ kind: 'ready', of, session: data.session, model, mode },
					{
						...NEW_LINE,
						worker: snapshot.state,
						worker_detail: snapshot.summary,
						worker_started_at: snapshot.state === 'working' ? Date.now() : null
					}
				);
				return;
			}
			case 'audio':
				if (typeof frame.data === 'string') this.#take({ kind: 'audio', of, pcm: frame.data });
				return;
			case 'session_ready':
			case 'audio_done':
			case 'speech_started':
			case 'speech_stopped':
			case 'response_done':
				this.#take({ kind: frame.event, of });
				return;
			case 'transcript': {
				if (this.phase.kind !== 'live' || !Predicate.isObject(frame.data)) return;
				const delta = typeof frame.data.delta === 'string' ? frame.data.delta : '';
				const done = frame.data.done === true;
				if (done) {
					if (delta.trim() !== '') this.phase = { ...this.phase, agent_caption: delta.trim() };
					return;
				}
				this.phase = {
					...this.phase,
					agent_caption: (this.phase.agent_caption + delta).slice(-280)
				};
				return;
			}
			case 'user_transcript': {
				if (this.phase.kind !== 'live' || !Predicate.isObject(frame.data)) return;
				if (typeof frame.data.text === 'string') {
					this.phase = {
						...this.phase,
						user_caption: frame.data.text.slice(-240),
						agent_caption: ''
					};
				}
				return;
			}
			case 'tool_call': {
				if (this.phase.kind !== 'live' || !Predicate.isObject(frame.data)) return;
				const call_id = typeof frame.data.call_id === 'string' ? frame.data.call_id : '';
				const name = typeof frame.data.name === 'string' ? frame.data.name : '';
				const args = typeof frame.data.arguments === 'string' ? frame.data.arguments : '{}';
				if (call_id !== '' && name !== '') void this.#handle_tool_call(of, call_id, name, args);
				return;
			}
			case 'cost': {
				if (this.phase.kind !== 'live' || !Predicate.isObject(frame.data)) return;
				if (typeof frame.data.dollars === 'number' && Number.isFinite(frame.data.dollars)) {
					this.phase = { ...this.phase, cost_usd: frame.data.dollars };
				}
				return;
			}
			case 'error':
				this.#take({
					kind: 'ended',
					of,
					message: this.#host.t('Live voice encountered an error.')
				});
				return;
			case 'ended':
				this.#take({
					kind: 'ended',
					of,
					message: this.#told(frame.data, 'Live voice disconnected. Tap Retry to reconnect.')
				});
				return;
		}
	}

	async #snoop_session(
		sessionId: string,
		options: { readonly after_seq?: number; readonly max_steps?: number } = {}
	): Promise<SnoopedTranscript> {
		const chat = this.#chat;
		if (chat !== null && sessionId === chat.open.id) {
			return snoop_session_transcript(chat.open.status, chat.open.rows, options);
		}
		const result = await Effect.runPromise(
			Effect.result(this.#host.api.agent.transcript(sessionId))
		);
		if (result._tag === 'Failure') {
			return {
				state: 'idle',
				in_progress: false,
				summary: 'Could not read that session right now.',
				total_steps: 0,
				recent_steps: [],
				recent_messages: []
			};
		}
		const conv = this.#conversation_list().find((entry) => entry.id === sessionId);
		const status = conv?.status ?? result.success.status ?? 'idle';
		return snoop_session_transcript(status, result.success.rows, options);
	}

	async #read_session_snapshot(sessionId: string, afterSeq = 0): Promise<NorbiusSnapshot> {
		const chat = this.#chat;
		if (chat !== null && sessionId === chat.open.id) {
			return summarize_norbius_state(chat.open.status, chat.open.rows, afterSeq);
		}
		const result = await Effect.runPromise(
			Effect.result(this.#host.api.agent.transcript(sessionId))
		);
		if (result._tag === 'Failure') {
			return { state: 'idle', summary: 'Could not read that session right now.', row_id: null };
		}
		const conv = this.#conversation_list().find((entry) => entry.id === sessionId);
		const status = conv?.status ?? result.success.status ?? 'idle';
		return summarize_norbius_state(status, result.success.rows, afterSeq);
	}

	async #dispatch_to_session(options: {
		readonly prompt: string;
		readonly sessionId?: string;
		readonly newSession?: boolean;
		readonly title?: string;
		readonly steer: boolean;
		readonly afterCurrent: boolean;
	}): Promise<
		| { readonly ok: true; readonly id: string; readonly title: string; readonly afterSeq: number }
		| { readonly ok: false; readonly error: string }
	> {
		const { prompt, sessionId, newSession, title, steer, afterCurrent } = options;
		const chat = this.#chat;
		const agent = this.#host.api.agent;
		const list = this.#conversation_list();
		const targetSessionId =
			sessionId !== undefined && sessionId !== ''
				? sessionId
				: chat === null
					? (this.#host.default_conversation_id() ?? undefined)
					: undefined;

		// Parallel brand-new session (or no open session while running detached in background).
		if (newSession === true || (chat === null && targetSessionId === undefined)) {
			const heading = (title?.trim() || prompt.split('\n')[0] || 'Voice task').slice(0, 80);
			const created = await Effect.runPromise(
				Effect.result(
					output_of(agent.start(heading, chat?.models.picked ?? undefined)).pipe(
						Effect.flatMap((output) => decodeId(output))
					)
				)
			);
			if (created._tag === 'Failure') {
				return { ok: false, error: 'Could not start a new Norbius session.' };
			}
			const posted = await Effect.runPromise(
				Effect.result(output_of(agent.post(created.success.id, prompt, false, [])))
			);
			if (posted._tag === 'Failure') {
				return { ok: false, error: posted.failure.message };
			}
			if (chat !== null && chat.open.id === null) {
				chat.select(created.success.id);
			}
			return { ok: true, id: created.success.id, title: heading, afterSeq: 0 };
		}

		// Explicit background/named session (or detached default session when panel is closed).
		if (targetSessionId !== undefined && (chat === null || targetSessionId !== chat.open.id)) {
			const existing = list.find((entry) => entry.id === targetSessionId);
			const transcript = await Effect.runPromise(Effect.result(agent.transcript(targetSessionId)));
			const afterSeq =
				transcript._tag === 'Success' ? (transcript.success.rows.at(-1)?.seq ?? 0) : 0;
			const schedule = afterCurrent && existing?.status === 'running' ? 'finish' : undefined;
			const posted = await Effect.runPromise(
				Effect.result(
					output_of(
						agent.post(
							targetSessionId,
							prompt,
							schedule === undefined && steer,
							[],
							undefined,
							schedule
						)
					)
				)
			);
			if (posted._tag === 'Failure') return { ok: false, error: posted.failure.message };
			return {
				ok: true,
				id: targetSessionId,
				title: existing?.title?.trim() || prompt.slice(0, 48),
				afterSeq
			};
		}

		// Attached open conversation (starts one if blank).
		if (chat === null) {
			return { ok: false, error: 'No active conversation available.' };
		}
		const afterSeq = chat.open.window.rows.at(-1)?.seq ?? 0;
		const outcome = await Effect.runPromise(
			Effect.result(chat.dispatch_voice_prompt(prompt, { steer, after_current: afterCurrent }))
		);
		if (outcome._tag === 'Failure') return { ok: false, error: outcome.failure.message };
		const currentTitle = chat.open.current?.title?.trim() || title?.trim() || prompt.slice(0, 48);
		return { ok: true, id: outcome.success.conversation, title: currentTitle, afterSeq };
	}

	async #handle_tool_call(
		of: number,
		callId: string,
		name: string,
		rawArgs: string
	): Promise<void> {
		if (!isOf(this.#call, of) || this.phase.kind !== 'live') return;
		const { session, mode } = this.phase;
		const args = parse_args(rawArgs);

		if (name === 'enter_standby') {
			const reason = typeof args.reason === 'string' ? args.reason : '';
			if (is_thinking_filler(this.phase.user_caption, reason)) {
				await this.#post_command(session, {
					kind: 'tool_output',
					call_id: callId,
					output: JSON.stringify({
						status: 'stay_listening',
						note: 'The user only paused to think ("um"/"uh"). Stay live and listening quietly until they continue.'
					})
				});
				return;
			}
			this.enter_standby();
			await this.#post_command(session, {
				kind: 'tool_output',
				call_id: callId,
				output: JSON.stringify({ status: 'standby', note: 'Microphone paused silently.' })
			});
			return;
		}

		if (name === 'list_sessions') {
			await this.#post_command(session, {
				kind: 'tool_output',
				call_id: callId,
				output: JSON.stringify({ sessions: this.#visible_sessions() })
			});
			return;
		}

		if (name === 'open_session') {
			const targetId = typeof args.session_id === 'string' ? args.session_id.trim() : '';
			const match = this.#conversation_list().find((entry) => entry.id === targetId);
			if (match === undefined) {
				await this.#post_command(session, {
					kind: 'tool_output',
					call_id: callId,
					output: JSON.stringify({ error: 'Session not found.' })
				});
				return;
			}
			this.#chat?.select(match.id);
			this.#host.open_conversation(match.id);
			await this.#post_command(session, {
				kind: 'tool_output',
				call_id: callId,
				output: JSON.stringify({
					status: 'opened',
					session_id: match.id,
					title: match.title ?? 'Untitled session'
				})
			});
			return;
		}

		if (name === 'read_session') {
			const askedId = typeof args.session_id === 'string' ? args.session_id.trim() : '';
			const chat = this.#chat;
			const runningTracked = [...this.#tracked.values()]
				.sort((a, b) => b.startedAt - a.startedAt)
				.find((entry) => entry.state === 'working');
			const targetId =
				askedId !== ''
					? askedId
					: chat !== null && chat.open.status === 'running' && chat.open.id !== null
						? chat.open.id
						: (runningTracked?.id ?? this.#open_id() ?? '');
			if (targetId === '') {
				await this.#post_command(session, {
					kind: 'tool_output',
					call_id: callId,
					output: JSON.stringify({ state: 'idle', summary: 'No conversation is open yet.' })
				});
				return;
			}
			const maxSteps =
				typeof args.max_steps === 'number' && Number.isFinite(args.max_steps)
					? args.max_steps
					: undefined;
			const snooped = await this.#snoop_session(
				targetId,
				maxSteps === undefined ? {} : { max_steps: maxSteps }
			);
			const tracked = this.#tracked.get(targetId);
			if (tracked !== undefined && snooped.summary !== '') {
				tracked.detail = snooped.summary;
				this.#refresh_phase_worker();
			}
			const conv = this.#conversation_list().find((entry) => entry.id === targetId);
			const payload = JSON.stringify({
				session_id: targetId,
				title: conv?.title ?? tracked?.title ?? 'Current session',
				...snooped
			});
			await this.#post_command(session, {
				kind: 'tool_output',
				call_id: callId,
				output:
					payload.length <= 7_500
						? payload
						: JSON.stringify({
								session_id: targetId,
								title: conv?.title ?? tracked?.title ?? 'Current session',
								state: snooped.state,
								in_progress: snooped.in_progress,
								summary: snooped.summary,
								...(snooped.current_step === undefined
									? {}
									: { current_step: snooped.current_step }),
								...(snooped.streaming_reply === undefined
									? {}
									: { streaming_reply: snooped.streaming_reply }),
								total_steps: snooped.total_steps,
								recent_steps: snooped.recent_steps.slice(-4)
							})
			});
			return;
		}

		if (name === 'stop_session') {
			const askedId = typeof args.session_id === 'string' ? args.session_id.trim() : '';
			const runningTracked = [...this.#tracked.values()].find((entry) => entry.state === 'working');
			const targetId = askedId !== '' ? askedId : (runningTracked?.id ?? this.#open_id() ?? '');
			if (targetId === '') {
				await this.#post_command(session, {
					kind: 'tool_output',
					call_id: callId,
					output: JSON.stringify({ status: 'idle', summary: 'No running session to stop.' })
				});
				return;
			}
			if (this.#chat !== null) {
				this.#chat.control(true, targetId);
			} else {
				await Effect.runPromise(Effect.result(output_of(this.#host.api.agent.stop(targetId))));
			}
			this.#tend({ kind: 'stopped', id: targetId });
			this.#tracked.delete(targetId);
			this.#refresh_phase_worker();
			await this.#post_command(session, {
				kind: 'tool_output',
				call_id: callId,
				output: JSON.stringify({ status: 'stopped', session_id: targetId })
			});
			return;
		}

		if (name !== 'delegate_task') {
			await this.#post_command(session, {
				kind: 'tool_output',
				call_id: callId,
				output: JSON.stringify({ error: `Unknown tool: ${name}` })
			});
			return;
		}

		const prompt = typeof args.prompt === 'string' ? args.prompt.trim() : '';
		if (prompt === '') {
			await this.#post_command(session, {
				kind: 'tool_output',
				call_id: callId,
				output: JSON.stringify({ error: 'Prompt was empty.' })
			});
			return;
		}

		const sessionId = typeof args.session_id === 'string' ? args.session_id.trim() : undefined;
		const newSession = args.new_session === true;
		const title = typeof args.title === 'string' ? args.title.trim() : undefined;
		const steer = args.steer === true;
		const afterCurrent = args.after_current === true;

		const dispatched = await this.#dispatch_to_session({
			prompt,
			steer,
			afterCurrent,
			...(sessionId === undefined || sessionId === '' ? {} : { sessionId }),
			...(newSession ? { newSession: true } : {}),
			...(title === undefined || title === '' ? {} : { title })
		});
		if (!isOf(this.#call, of) || this.phase.kind !== 'live') return;

		if (!dispatched.ok) {
			await this.#post_command(session, {
				kind: 'tool_output',
				call_id: callId,
				output: JSON.stringify({ status: 'failed', error: dispatched.error })
			});
			return;
		}

		const entry: TrackedSession = {
			id: dispatched.id,
			title: dispatched.title,
			prompt,
			afterSeq: dispatched.afterSeq,
			sent: afterCurrent ? 'queued' : steer ? 'steered' : 'dispatched',
			state: 'working',
			detail: steer
				? 'Steering with updated instructions…'
				: afterCurrent
					? 'Queued after current task…'
					: 'Norbius is working on it…',
			startedAt: this.#tracked.get(dispatched.id)?.startedAt ?? Date.now()
		};
		this.#tracked.set(entry.id, entry);
		this.#refresh_phase_worker();
		this.#tend({
			kind: 'given',
			id: entry.id,
			call: callId,
			mode,
			running:
				this.#conversation_list().find((c) => c.id === dispatched.id)?.status === 'running' ||
				(this.#chat !== null &&
					dispatched.id === this.#chat.open.id &&
					this.#chat.open.status === 'running')
		});
	}

	#refresh_phase_worker(): void {
		if (this.phase.kind !== 'live') return;
		const chat = this.#chat;
		const trackedViews = this.#tracked_views();
		const openSnap: NorbiusSnapshot =
			chat !== null
				? summarize_norbius_state(chat.open.status, chat.open.rows)
				: { state: 'idle', summary: '', row_id: null };
		const working = trackedViews.find((entry) => entry.state === 'working');
		const worker: NorbiusSnapshot['state'] = working !== undefined ? 'working' : openSnap.state;
		const worker_detail =
			working !== undefined ? `${working.title}: ${working.detail}` : openSnap.summary;
		const worker_started_at =
			working !== undefined
				? working.started_at
				: openSnap.state === 'working'
					? (this.phase.worker_started_at ?? Date.now())
					: null;

		let attention: VoiceAttention | null = null;
		if (chat !== null && openSnap.state === 'needs_confirmation' && chat.open.id !== null) {
			attention = {
				kind: 'confirm',
				session_id: chat.open.id,
				title: chat.open.current?.title?.trim() || 'Current session',
				action: openSnap.action,
				summary: openSnap.summary
			};
		} else if (chat !== null && openSnap.state === 'needs_answer' && chat.open.id !== null) {
			attention = {
				kind: 'question',
				session_id: chat.open.id,
				title: chat.open.current?.title?.trim() || 'Current session',
				summary: openSnap.summary
			};
		} else {
			const needs = trackedViews.find(
				(entry) => entry.state === 'needs_confirmation' || entry.state === 'needs_answer'
			);
			if (needs !== undefined) {
				attention =
					needs.state === 'needs_confirmation'
						? {
								kind: 'confirm',
								session_id: needs.id,
								title: needs.title,
								action: 'approval',
								summary: needs.detail
							}
						: {
								kind: 'question',
								session_id: needs.id,
								title: needs.title,
								summary: needs.detail
							};
			}
		}

		this.phase = {
			...this.phase,
			tracked: trackedViews,
			worker,
			worker_detail,
			worker_started_at,
			attention
		};
	}

	#sync_sessions(): void {
		if (this.phase.kind !== 'live') return;
		const chat = this.#chat;
		const list = this.#conversation_list();
		for (const entry of this.#tracked.values()) {
			const conv = list.find((c) => c.id === entry.id);
			if (conv?.title && conv.title.trim() !== '') entry.title = conv.title.trim();
			const isAttachedOpen = chat !== null && entry.id === chat.open.id;
			const status = isAttachedOpen ? chat.open.status : (conv?.status ?? 'idle');
			this.#tend({
				kind: 'listed',
				id: entry.id,
				running: status === 'running',
				age: Date.now() - entry.startedAt
			});
			if (isAttachedOpen)
				this.#tend({
					kind: 'shown',
					id: entry.id,
					by: 'screen',
					snap: summarize_norbius_state(status, chat.open.rows, entry.afterSeq),
					note: noteTime(this.#call),
					answer: answerTime(this.#call)
				});
		}
		this.#refresh_phase_worker();
	}
}
