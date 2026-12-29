import { watch } from '@norbital-ai/ui/behaviors';
import { Effect, Schema } from 'effect';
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
	summarize_norbius_state,
	VOICE_MODELS,
	VOICE_TOOLS,
	voice_system_prompt,
	type NorbiusSnapshot,
	type SnoopedTranscript,
	type VoiceModelId,
	type VoiceModelMode,
	type VoiceTurnMode
} from './voice-format.ts';
import {
	is_thinking_filler,
	match_wake_phrase,
	start_wake_listener,
	type WakeListenerHandle
} from './voice-wake.ts';

const VOICE_ENDPOINT = '/__colony/voice/live';
const DUPLEX_TOOL_HOLD_MS = 25_000;
const BACKGROUND_SNOOP_MS = 3_000;
const decodeId = Schema.decodeUnknownEffect(Schema.Struct({ id: Schema.String }));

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

type TrackedSession = {
	readonly id: string;
	title: string;
	prompt: string;
	afterSeq: number;
	callId: string | null;
	reportedRowId: string | null;
	reportedConfirmId: string | null;
	sawRunning: boolean;
	fetching: boolean;
	state: NorbiusSnapshot['state'];
	detail: string;
	readonly startedAt: number;
	duplexTimer: ReturnType<typeof setTimeout> | null;
};

type DownFrame = {
	readonly event: string;
	readonly data: unknown;
};

const is_record = (value: unknown): value is Record<string, unknown> =>
	typeof value === 'object' && value !== null && !Array.isArray(value);

const parse_args = (raw: string): Record<string, unknown> => {
	try {
		const parsed: unknown = JSON.parse(raw);
		return is_record(parsed) ? parsed : {};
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
	readonly locale: () => string | undefined;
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
	locale: () => chat.props.fuselage.locale,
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
	phase = $state.raw<VoicePhase>({
		kind: 'idle',
		model: DEFAULT_VOICE_MODEL,
		turn_mode: 'auto'
	});
	/** `'voice'`: standalone Norbius voice stage; `'chat'`: conversation transcript view. */
	view = $state<'voice' | 'chat'>('voice');
	#chat = $state.raw<Chat | null>(null);

	#audio: VoiceAudioHandle | null = null;
	#wake: WakeListenerHandle | null = null;
	#wakePromptTimer: ReturnType<typeof setTimeout> | null = null;
	#wakeChecking = false;
	#bgPollTimer: ReturnType<typeof setInterval> | null = null;
	#abort: AbortController | null = null;
	#generation = 0;
	#audioQueue: Uint8Array[] = [];
	#audioInFlight = false;
	#pendingNotes: string[] = [];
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
				this.#ensure_bg_poll();
			}
		};
	}

	get active(): boolean {
		return this.phase.kind === 'connecting' || this.phase.kind === 'live';
	}

	get in_voice_view(): boolean {
		return this.phase.kind !== 'idle' && this.view === 'voice';
	}

	#current_kind(): VoicePhase['kind'] {
		return this.phase.kind;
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
		if (this.phase.model === model) return;
		const turn_mode = this.phase.turn_mode;
		if (this.phase.kind === 'live' || this.phase.kind === 'connecting') {
			void this.stop().then(() => this.start(model, turn_mode));
			return;
		}
		this.phase = { kind: 'idle', model, turn_mode };
	}

	select_turn_mode(turn_mode: VoiceTurnMode): void {
		if (this.phase.turn_mode === turn_mode) return;
		if (this.phase.kind !== 'live') {
			this.phase = { ...this.phase, turn_mode };
			return;
		}
		const muted = turn_mode === 'manual' ? true : this.phase.standby;
		this.#audio?.set_capture_mode(this.phase.standby ? 'standby' : muted ? 'muted' : 'live');
		this.phase = {
			...this.phase,
			turn_mode,
			muted,
			holding_to_talk: false,
			level: muted ? 0 : this.phase.level
		};
		this.#send_setup(this.phase.session, this.phase.mode, turn_mode);
	}

	async start(
		model: VoiceModelId = this.phase.model,
		turn_mode: VoiceTurnMode = this.phase.turn_mode
	): Promise<void> {
		if (!this.supported) {
			this.phase = {
				kind: 'error',
				model,
				turn_mode,
				message: this.#host.t('Live voice is not supported in this browser.')
			};
			return;
		}
		if (this.phase.kind === 'connecting' || this.phase.kind === 'live') return;
		const gen = ++this.#generation;
		this.view = 'voice';
		this.#clear_tracked();
		this.#audioQueue = [];
		this.#audioInFlight = false;
		this.#pendingNotes = [];
		this.phase = { kind: 'connecting', model, turn_mode };

		let audio: VoiceAudioHandle;
		try {
			audio = await open_voice_audio({
				on_pcm24k: (bytes) => this.#enqueue_audio(gen, bytes),
				on_standby_burst: (bytes) => void this.#check_standby_wake_burst(gen, bytes),
				on_level: (level) => {
					if (gen !== this.#generation || this.phase.kind !== 'live') return;
					this.phase = { ...this.phase, level };
				},
				on_output_level: (out_level) => {
					if (gen !== this.#generation || this.phase.kind !== 'live') return;
					this.phase = { ...this.phase, out_level };
				}
			});
		} catch (cause) {
			if (gen !== this.#generation) return;
			const message =
				cause instanceof DOMException && cause.name === 'NotAllowedError'
					? this.#host.t('Allow microphone access in Settings and try again.')
					: this.#host.t('Could not start microphone audio. Check your microphone and try again.');
			this.phase = { kind: 'error', model, turn_mode, message };
			return;
		}
		if (gen !== this.#generation) {
			await audio.close();
			return;
		}
		if (turn_mode === 'manual') audio.set_capture_mode('muted');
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
				let message = this.#host.t('Could not connect to live voice.');
				try {
					const payload: unknown = await response.json();
					if (
						is_record(payload) &&
						is_record(payload.error) &&
						typeof payload.error.message === 'string'
					) {
						message = payload.error.message;
					}
				} catch {
					// fuselage-check:allow empty-catch -- non-JSON error response falls back to default message
				}
				await this.#teardown(gen, { kind: 'error', model, turn_mode, message });
				return;
			}

			const reader = response.body.getReader();
			const decoder = new TextDecoder();
			let carry = '';
			while (gen === this.#generation) {
				const { done, value } = await reader.read();
				if (done) break;
				carry += decoder.decode(value, { stream: true });
				let cut = carry.indexOf('\n');
				while (cut >= 0) {
					const line = carry.slice(0, cut).trim();
					carry = carry.slice(cut + 1);
					if (line !== '') this.#handle_frame(gen, line);
					cut = carry.indexOf('\n');
				}
			}
			if (gen === this.#generation && this.#current_kind() !== 'error') {
				await this.#teardown(gen, {
					kind: 'error',
					model,
					turn_mode,
					message: this.#host.t('Live voice disconnected. Tap Retry to reconnect.')
				});
			}
		} catch (cause) {
			if (gen !== this.#generation) return;
			if (abort.signal.aborted) {
				await this.#teardown(gen, { kind: 'idle', model, turn_mode });
				return;
			}
			const message =
				cause instanceof Error && cause.message.trim() !== ''
					? cause.message
					: this.#host.t('Live voice connection was interrupted.');
			await this.#teardown(gen, { kind: 'error', model, turn_mode, message });
		}
	}

	async stop(): Promise<void> {
		const model = this.phase.model;
		const turn_mode = this.phase.turn_mode;
		const session = this.phase.kind === 'live' ? this.phase.session : null;
		++this.#generation;
		this.#stop_wake();
		this.#clear_tracked();
		this.#audioQueue = [];
		this.#pendingNotes = [];
		if (session !== null) {
			void this.#post_command(session, { kind: 'close' });
		}
		this.#abort?.abort();
		this.#abort = null;
		const audio = this.#audio;
		this.#audio = null;
		this.phase = { kind: 'idle', model, turn_mode };
		if (audio !== null) await audio.close();
	}

	toggle_mute(): void {
		if (this.phase.kind !== 'live') return;
		if (this.phase.standby) {
			this.resume_from_standby();
			return;
		}
		const muted = !this.phase.muted;
		this.#audio?.set_capture_mode(muted ? 'muted' : 'live');
		this.phase = {
			...this.phase,
			muted,
			holding_to_talk: false,
			level: muted ? 0 : this.phase.level
		};
	}

	enter_standby(): void {
		if (this.phase.kind !== 'live' || this.phase.standby) return;
		const gen = this.#generation;
		this.#stop_wake();
		this.#audio?.set_capture_mode('standby');
		this.#audio?.clear_playback();
		this.#audioQueue = [];
		this.phase = {
			...this.phase,
			standby: true,
			// Universal audio-burst wake detection works in every browser with an active mic.
			wake_state: 'listening',
			muted: true,
			holding_to_talk: false,
			turn: 'listening',
			level: 0,
			out_level: 0
		};
		void this.#post_command(this.phase.session, { kind: 'clear_input' });

		// Optional browser SpeechRecognition turbo path; errors never disable universal burst wake.
		const locale = this.#host.locale();
		this.#wake = start_wake_listener({
			...(locale === undefined ? {} : { lang: locale }),
			on_state: () => {},
			on_wake: (trailing) => this.#trigger_wake(gen, trailing)
		});
	}

	async #check_standby_wake_burst(gen: number, pcm24k: Uint8Array): Promise<void> {
		if (
			this.#wakeChecking ||
			gen !== this.#generation ||
			this.phase.kind !== 'live' ||
			!this.phase.standby
		) {
			return;
		}
		const session = this.phase.session;
		this.#wakeChecking = true;
		try {
			const response = await fetch(VOICE_ENDPOINT, {
				method: 'POST',
				headers: { 'content-type': 'application/json' },
				body: JSON.stringify({
					session,
					command: { kind: 'check_wake', wav: pcm16_to_wav_base64(pcm24k) }
				})
			});
			if (
				!response.ok ||
				gen !== this.#generation ||
				this.phase.kind !== 'live' ||
				!this.phase.standby
			) {
				return;
			}
			const payload: unknown = await response.json();
			const transcript =
				is_record(payload) && typeof payload.transcript === 'string' ? payload.transcript : '';
			const hit = match_wake_phrase(transcript);
			if (hit.matched) this.#trigger_wake(gen, hit.trailing);
		} catch {
			// fuselage-check:allow empty-catch -- transient wake-check failure stays quietly in standby
		} finally {
			this.#wakeChecking = false;
		}
	}

	#trigger_wake(gen: number, trailing: string): void {
		if (gen !== this.#generation || this.phase.kind !== 'live' || !this.phase.standby) return;
		this.#sounds?.play('complete');
		this.resume_from_standby();
		if (this.phase.kind !== 'live' || this.phase.mode !== 'async') return;
		const session = this.phase.session;
		if (trailing.length >= 2) {
			void this.#post_command(session, { kind: 'note', text: trailing, respond: true });
			return;
		}
		// If the user just called "Hey Norbius" and paused, greet them briefly once we're sure they aren't mid-sentence.
		this.#wakePromptTimer = setTimeout(() => {
			this.#wakePromptTimer = null;
			if (
				gen !== this.#generation ||
				this.phase.kind !== 'live' ||
				this.phase.standby ||
				this.phase.turn !== 'listening'
			) {
				return;
			}
			void this.#post_command(session, {
				kind: 'note',
				text: '[User called "Hey Norbius" to wake you from pause. Reply warmly in 2 to 4 natural words like "I’m here." or "Yeah, go ahead."]',
				respond: true
			});
		}, 950);
	}

	resume_from_standby(): void {
		this.#stop_wake();
		if (this.phase.kind !== 'live') return;
		const muted = this.phase.turn_mode === 'manual';
		this.#audio?.set_capture_mode(muted ? 'muted' : 'live');
		this.phase = {
			...this.phase,
			standby: false,
			wake_state: 'off',
			muted,
			holding_to_talk: false
		};
	}

	#stop_wake(): void {
		this.#wakeChecking = false;
		if (this.#wakePromptTimer !== null) {
			clearTimeout(this.#wakePromptTimer);
			this.#wakePromptTimer = null;
		}
		if (this.#wake !== null) {
			this.#wake.stop();
			this.#wake = null;
		}
	}

	hold_talk_start(): void {
		if (this.phase.kind !== 'live' || !this.phase.ready) return;
		if (this.phase.standby) {
			this.resume_from_standby();
			if (this.phase.turn_mode === 'auto') return;
		}
		if (this.phase.turn_mode !== 'manual' || this.phase.holding_to_talk) return;
		this.#audio?.clear_playback();
		this.#audioQueue = [];
		this.#audio?.set_capture_mode('live');
		this.phase = {
			...this.phase,
			muted: false,
			holding_to_talk: true,
			turn: 'user_speaking',
			out_level: 0
		};
		void this.#post_command(this.phase.session, { kind: 'clear_input' });
	}

	async hold_talk_end(): Promise<void> {
		if (
			this.phase.kind !== 'live' ||
			this.phase.turn_mode !== 'manual' ||
			!this.phase.holding_to_talk
		) {
			return;
		}
		const session = this.phase.session;
		const gen = this.#generation;
		this.#audio?.set_capture_mode('muted');
		this.phase = {
			...this.phase,
			muted: true,
			holding_to_talk: false,
			turn: 'listening',
			level: 0
		};
		await this.#drain_audio(gen);
		if (gen === this.#generation && this.phase.kind === 'live') {
			await this.#post_command(session, { kind: 'commit' });
		}
	}

	interrupt(): void {
		if (this.phase.kind !== 'live') return;
		this.#audio?.clear_playback();
		this.phase = { ...this.phase, turn: 'listening', out_level: 0 };
		void this.#post_command(this.phase.session, { kind: 'interrupt' });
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
		const locale = this.#host.locale();
		const sessions = this.#visible_sessions();
		const instructions = voice_system_prompt({
			mode,
			sessions,
			...(about === undefined ? {} : { about }),
			...(locale === undefined ? {} : { locale })
		});
		void this.#post_command(session, {
			kind: 'setup',
			instructions,
			turn_mode,
			tools: VOICE_TOOLS
		});
	}

	async #teardown(gen: number, next: VoicePhase): Promise<void> {
		if (gen !== this.#generation) return;
		this.#stop_wake();
		this.#clear_tracked();
		this.#audioQueue = [];
		this.#pendingNotes = [];
		this.#abort?.abort();
		this.#abort = null;
		const audio = this.#audio;
		this.#audio = null;
		this.phase = next;
		if (audio !== null) await audio.close();
	}

	#clear_tracked(): void {
		if (this.#bgPollTimer !== null) {
			clearInterval(this.#bgPollTimer);
			this.#bgPollTimer = null;
		}
		for (const entry of this.#tracked.values()) {
			if (entry.duplexTimer !== null) clearTimeout(entry.duplexTimer);
		}
		this.#tracked.clear();
	}

	#ensure_bg_poll(): void {
		const attachedOpenId = this.#chat?.open.id ?? null;
		const hasPendingBg =
			this.phase.kind === 'live' &&
			[...this.#tracked.values()].some(
				(entry) => entry.id !== attachedOpenId && entry.reportedRowId === null
			);
		if (!hasPendingBg) {
			if (this.#bgPollTimer !== null) {
				clearInterval(this.#bgPollTimer);
				this.#bgPollTimer = null;
			}
			return;
		}
		if (this.#bgPollTimer !== null) return;
		this.#bgPollTimer = setInterval(() => {
			this.#poll_background_sessions();
		}, BACKGROUND_SNOOP_MS);
	}

	#poll_background_sessions(): void {
		if (this.phase.kind !== 'live') {
			this.#ensure_bg_poll();
			return;
		}
		const gen = this.#generation;
		const attachedOpenId = this.#chat?.open.id ?? null;
		for (const entry of this.#tracked.values()) {
			if (entry.id === attachedOpenId || entry.fetching || entry.reportedRowId !== null) {
				continue;
			}
			entry.fetching = true;
			void this.#read_session_snapshot(entry.id, entry.afterSeq).then((snap) => {
				entry.fetching = false;
				if (gen !== this.#generation || this.#tracked.get(entry.id) !== entry) return;
				if (snap.state === 'working') entry.sawRunning = true;
				this.#apply_session_snapshot(entry, snap);
				this.#refresh_phase_worker();
				this.#ensure_bg_poll();
			});
		}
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

	#enqueue_audio(gen: number, bytes: Uint8Array): void {
		if (
			gen !== this.#generation ||
			this.phase.kind !== 'live' ||
			!this.phase.ready ||
			this.phase.muted ||
			this.phase.standby
		) {
			return;
		}
		this.#audioQueue.push(bytes);
		if (this.#audioQueue.length > 20) this.#audioQueue.splice(0, this.#audioQueue.length - 20);
		if (!this.#audioInFlight) void this.#drain_audio(gen);
	}

	async #drain_audio(gen: number): Promise<void> {
		if (this.#audioInFlight) return;
		this.#audioInFlight = true;
		try {
			while (
				gen === this.#generation &&
				this.phase.kind === 'live' &&
				this.#audioQueue.length > 0
			) {
				const batch = concat_bytes(this.#audioQueue.splice(0, this.#audioQueue.length));
				const session = this.phase.session;
				const ok = await this.#post_command(session, {
					kind: 'audio',
					pcm24k: bytes_to_base64(batch)
				});
				if (!ok) break;
			}
		} finally {
			this.#audioInFlight = false;
			if (gen === this.#generation && this.phase.kind === 'live' && this.#audioQueue.length > 0) {
				void this.#drain_audio(gen);
			}
		}
	}

	#handle_frame(gen: number, line: string): void {
		if (gen !== this.#generation) return;
		let frame: DownFrame;
		try {
			const parsed: unknown = JSON.parse(line);
			if (!is_record(parsed) || typeof parsed.event !== 'string') return;
			frame = { event: parsed.event, data: parsed.data };
		} catch {
			return;
		}

		switch (frame.event) {
			case 'ready': {
				const data = frame.data;
				if (!is_record(data) || typeof data.session !== 'string') return;
				const matched =
					typeof data.model === 'string'
						? VOICE_MODELS.find((entry) => entry.id === data.model)?.id
						: undefined;
				const model = matched ?? this.phase.model;
				const mode: VoiceModelMode = data.mode === 'duplex' ? 'duplex' : 'async';
				const turn_mode = this.phase.turn_mode;
				const snapshot =
					this.#chat !== null
						? summarize_norbius_state(this.#chat.open.status, this.#chat.open.rows)
						: ({ state: 'idle', summary: 'Norbius is idle and ready.', row_id: null } as const);
				this.phase = {
					kind: 'live',
					session: data.session,
					model,
					mode,
					turn_mode,
					ready: false,
					turn: 'listening',
					muted: turn_mode === 'manual',
					standby: false,
					wake_state: 'off',
					holding_to_talk: false,
					level: 0,
					out_level: 0,
					user_caption: '',
					agent_caption: '',
					cost_usd: 0,
					tracked: [],
					worker: snapshot.state,
					worker_detail: snapshot.summary,
					worker_started_at: snapshot.state === 'working' ? Date.now() : null,
					attention: null
				};
				this.#send_setup(data.session, mode, turn_mode);
				return;
			}
			case 'session_ready': {
				if (this.phase.kind !== 'live') return;
				this.phase = { ...this.phase, ready: true };
				return;
			}
			case 'audio': {
				if (this.phase.kind !== 'live' || this.phase.standby || typeof frame.data !== 'string') {
					return;
				}
				this.#audio?.play_pcm24k(frame.data);
				if (this.phase.turn !== 'speaking') this.phase = { ...this.phase, turn: 'speaking' };
				return;
			}
			case 'audio_done': {
				if (this.phase.kind !== 'live') return;
				this.#audio?.finish_utterance();
				if (this.phase.turn === 'speaking') this.phase = { ...this.phase, turn: 'listening' };
				return;
			}
			case 'transcript': {
				if (this.phase.kind !== 'live' || !is_record(frame.data)) return;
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
				if (this.phase.kind !== 'live' || !is_record(frame.data)) return;
				if (typeof frame.data.text === 'string') {
					this.phase = {
						...this.phase,
						user_caption: frame.data.text.slice(-240),
						agent_caption: ''
					};
				}
				return;
			}
			case 'speech_started': {
				if (this.phase.kind !== 'live' || this.phase.standby) return;
				if (this.#wakePromptTimer !== null) {
					clearTimeout(this.#wakePromptTimer);
					this.#wakePromptTimer = null;
				}
				this.#audio?.clear_playback();
				this.phase = { ...this.phase, turn: 'user_speaking', out_level: 0 };
				return;
			}
			case 'speech_stopped': {
				if (this.phase.kind !== 'live') return;
				if (this.phase.turn === 'user_speaking' && !this.phase.holding_to_talk) {
					this.phase = { ...this.phase, turn: 'listening' };
				}
				return;
			}
			case 'response_done': {
				if (this.phase.kind !== 'live') return;
				this.#audio?.finish_utterance();
				if (this.phase.turn === 'speaking') this.phase = { ...this.phase, turn: 'listening' };
				this.#flush_pending_notes();
				return;
			}
			case 'tool_call': {
				if (this.phase.kind !== 'live' || !is_record(frame.data)) return;
				const call_id = typeof frame.data.call_id === 'string' ? frame.data.call_id : '';
				const name = typeof frame.data.name === 'string' ? frame.data.name : '';
				const args = typeof frame.data.arguments === 'string' ? frame.data.arguments : '{}';
				if (call_id !== '' && name !== '') void this.#handle_tool_call(gen, call_id, name, args);
				return;
			}
			case 'cost': {
				if (this.phase.kind !== 'live' || !is_record(frame.data)) return;
				if (typeof frame.data.dollars === 'number' && Number.isFinite(frame.data.dollars)) {
					this.phase = { ...this.phase, cost_usd: frame.data.dollars };
				}
				return;
			}
			case 'error': {
				const message =
					is_record(frame.data) && typeof frame.data.message === 'string'
						? frame.data.message
						: this.#host.t('Live voice encountered an error.');
				void this.#teardown(gen, {
					kind: 'error',
					model: this.phase.model,
					turn_mode: this.phase.turn_mode,
					message
				});
				return;
			}
			case 'ended': {
				if (this.phase.kind === 'error') return;
				const reason = typeof frame.data === 'string' ? frame.data : 'closed';
				const message =
					reason === 'limit'
						? this.#host.t('Live voice session reached its 15-minute limit.')
						: reason === 'idle'
							? this.#host.t('Live voice closed after being idle.')
							: reason === 'access'
								? this.#host.t('Workspace access changed; live voice closed.')
								: reason === 'reloading'
									? this.#host.t(
											'Live voice paused while the server reloaded. Tap Retry to reconnect.'
										)
									: reason === 'replaced'
										? this.#host.t('Live voice moved to another tab.')
										: this.#host.t('Live voice disconnected. Tap Retry to reconnect.');
				void this.#teardown(gen, {
					kind: 'error',
					model: this.phase.model,
					turn_mode: this.phase.turn_mode,
					message
				});
				return;
			}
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
		gen: number,
		callId: string,
		name: string,
		rawArgs: string
	): Promise<void> {
		if (gen !== this.#generation || this.phase.kind !== 'live') return;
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
			const entry = this.#tracked.get(targetId);
			if (entry !== undefined) {
				if (entry.duplexTimer !== null) clearTimeout(entry.duplexTimer);
				this.#tracked.delete(targetId);
			}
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
		if (gen !== this.#generation || this.phase.kind !== 'live') return;

		if (!dispatched.ok) {
			await this.#post_command(session, {
				kind: 'tool_output',
				call_id: callId,
				output: JSON.stringify({ status: 'failed', error: dispatched.error })
			});
			return;
		}

		const prev = this.#tracked.get(dispatched.id);
		if (prev?.duplexTimer != null) clearTimeout(prev.duplexTimer);

		const shouldHoldDuplex = mode === 'duplex' && this.#tracked.size === 0 && !newSession;
		const entry: TrackedSession = {
			id: dispatched.id,
			title: dispatched.title,
			prompt,
			afterSeq: dispatched.afterSeq,
			callId: shouldHoldDuplex ? callId : null,
			reportedRowId: null,
			reportedConfirmId: null,
			sawRunning:
				this.#conversation_list().find((c) => c.id === dispatched.id)?.status === 'running' ||
				(this.#chat !== null &&
					dispatched.id === this.#chat.open.id &&
					this.#chat.open.status === 'running'),
			fetching: false,
			state: 'working',
			detail: steer
				? 'Steering with updated instructions…'
				: afterCurrent
					? 'Queued after current task…'
					: 'Norbius is working on it…',
			startedAt: prev?.startedAt ?? Date.now(),
			duplexTimer: null
		};
		this.#tracked.set(entry.id, entry);
		this.#refresh_phase_worker();
		this.#ensure_bg_poll();

		if (!shouldHoldDuplex) {
			await this.#post_command(session, {
				kind: 'tool_output',
				call_id: callId,
				output: JSON.stringify({
					status: afterCurrent ? 'queued' : steer ? 'steered' : 'dispatched',
					session_id: entry.id,
					title: entry.title,
					active_sessions: this.#tracked.size,
					note: 'Norbius is handling this in the background. Give a quick natural acknowledgment in prose and stay free to chat, steer, or start other tasks.'
				})
			});
			return;
		}

		entry.duplexTimer = setTimeout(() => {
			if (
				this.#tracked.get(entry.id) !== entry ||
				entry.callId === null ||
				this.phase.kind !== 'live'
			) {
				return;
			}
			const held = entry.callId;
			entry.callId = null;
			void this.#post_command(this.phase.session, {
				kind: 'tool_output',
				call_id: held,
				output: JSON.stringify({
					status: 'still_working',
					session_id: entry.id,
					title: entry.title,
					summary: entry.detail,
					note: 'Norbius is still running in the background. Let the user know naturally and offer to check it in a moment.'
				})
			});
		}, DUPLEX_TOOL_HOLD_MS);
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
		const gen = this.#generation;
		const chat = this.#chat;
		const list = this.#conversation_list();
		for (const entry of this.#tracked.values()) {
			const conv = list.find((c) => c.id === entry.id);
			if (conv?.title && conv.title.trim() !== '') entry.title = conv.title.trim();
			const isAttachedOpen = chat !== null && entry.id === chat.open.id;
			const status = isAttachedOpen ? chat.open.status : (conv?.status ?? 'idle');
			if (status === 'running') entry.sawRunning = true;

			if (isAttachedOpen) {
				const snap = summarize_norbius_state(status, chat.open.rows, entry.afterSeq);
				this.#apply_session_snapshot(entry, snap);
				continue;
			}

			// Background parallel session finished, paused, or missed brief running transition: fetch live transcript.
			const settledFast = !entry.sawRunning && Date.now() - entry.startedAt > 1_500;
			if (
				(entry.sawRunning || settledFast) &&
				status !== 'running' &&
				!entry.fetching &&
				entry.reportedRowId === null
			) {
				entry.fetching = true;
				void this.#read_session_snapshot(entry.id, entry.afterSeq).then((snap) => {
					entry.fetching = false;
					if (gen !== this.#generation || this.#tracked.get(entry.id) !== entry) return;
					this.#apply_session_snapshot(entry, snap);
					this.#refresh_phase_worker();
					this.#ensure_bg_poll();
				});
			}
		}
		this.#refresh_phase_worker();
		this.#ensure_bg_poll();
	}

	#apply_session_snapshot(entry: TrackedSession, snap: NorbiusSnapshot): void {
		entry.state = snap.state;
		entry.detail = snap.summary;

		if (snap.state === 'needs_confirmation' && snap.row_id !== entry.reportedConfirmId) {
			entry.reportedConfirmId = snap.row_id;
			this.#sounds?.play('input');
			this.#deliver_session_update(entry, {
				status: 'needs_confirmation',
				session_id: entry.id,
				title: entry.title,
				action: snap.action,
				summary: snap.summary,
				instruction:
					'Tell the user naturally (no bullet points) what Norbius staged in this session and ask them to tap Approve or Decline on the confirmation card.'
			});
			return;
		}

		if (snap.state === 'needs_answer' && snap.row_id !== entry.reportedRowId) {
			entry.reportedRowId = snap.row_id;
			this.#sounds?.play('input');
			this.#deliver_session_update(entry, {
				status: 'needs_answer',
				session_id: entry.id,
				title: entry.title,
				summary: snap.summary,
				instruction:
					'Ask the user Norbius’s question naturally; once they answer, send it back to that session with delegate_task.'
			});
			return;
		}

		if (snap.state === 'replied' && snap.row_id !== entry.reportedRowId) {
			entry.reportedRowId = snap.row_id;
			this.#sounds?.play('complete');
			this.#deliver_session_update(entry, {
				status: 'completed',
				session_id: entry.id,
				title: entry.title,
				summary: snap.summary
			});
			return;
		}

		if (snap.state === 'stopped' && entry.sawRunning && entry.reportedRowId === null) {
			entry.reportedRowId = snap.row_id ?? 'stopped';
			this.#deliver_session_update(entry, {
				status: 'stopped',
				session_id: entry.id,
				title: entry.title,
				summary: snap.summary
			});
		}
	}

	#deliver_session_update(entry: TrackedSession, payload: Record<string, unknown>): void {
		if (this.phase.kind !== 'live') return;
		if (entry.callId !== null) {
			const held = entry.callId;
			entry.callId = null;
			if (entry.duplexTimer !== null) {
				clearTimeout(entry.duplexTimer);
				entry.duplexTimer = null;
			}
			void this.#post_command(this.phase.session, {
				kind: 'tool_output',
				call_id: held,
				output: JSON.stringify(payload)
			});
			return;
		}
		if (this.phase.mode !== 'async' || this.phase.standby) return;
		const status = typeof payload.status === 'string' ? payload.status : 'update';
		const summary = typeof payload.summary === 'string' ? payload.summary : '';
		const instruction = typeof payload.instruction === 'string' ? ` ${payload.instruction}` : '';
		const note = `[Front desk update — session "${entry.title}" (${status})]: ${summary}${instruction} Report this back in 1 to 2 natural conversational sentences with no bullet points or lists.`;
		if (this.phase.turn === 'listening') {
			void this.#post_command(this.phase.session, { kind: 'note', text: note, respond: true });
		} else {
			this.#pendingNotes.push(note);
		}
	}

	#flush_pending_notes(): void {
		if (
			this.phase.kind !== 'live' ||
			this.phase.mode !== 'async' ||
			this.phase.standby ||
			this.#pendingNotes.length === 0
		) {
			return;
		}
		if (this.phase.turn !== 'listening') return;
		const merged = this.#pendingNotes.splice(0, this.#pendingNotes.length).join('\n');
		void this.#post_command(this.phase.session, { kind: 'note', text: merged, respond: true });
	}
}
