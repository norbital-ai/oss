// @vitest-environment happy-dom
// The live voice line: what it tells the voice model and the browser's speech recognition, how a call over it is heard,
// paused and ended, how an answer of Norbius is said aloud, and the audio it takes and plays.
import '../../fuselage-cli/src/test/dom.ts';
import { describe, expect, it, vi } from '@effect/vitest';
import { mount_edge } from '@norbital-ai/ui/effect';
import { Effect, Layer, ManagedRuntime, Schema } from 'effect';
import { mount, tick, unmount } from 'svelte';
import { create_fuselage } from '../src/page/fuselage.ts';
import { PATHS, type AgentRow } from '../src/protocol/wire.ts';
import ShellVoice from '../src/shell/agent/ShellVoice.svelte';
import {
	bytes_to_base64,
	Pcm16StreamDecoder,
	pcm16_to_wav_base64
} from '../src/shell/agent/voice-audio.ts';
import {
	distill_for_voice,
	snoop_session_transcript,
	summarize_norbius_state,
	VOICE_TOOLS,
	voice_system_prompt
} from '../src/shell/agent/voice-format.ts';
import type { VoiceSession } from '../src/shell/agent/voice.svelte.ts';
import { is_thinking_filler, match_wake_phrase } from '../src/shell/agent/voice-wake.ts';
import { SHELL_ZH } from '../src/shell/i18n-zh.ts';
import { shell_api } from '../src/shell/runtime.ts';
import { required } from './support/required.ts';

const row = (seq: number, extra: Partial<AgentRow> = {}): AgentRow => ({
	id: `m${seq}`,
	seq,
	role: 'assistant',
	text: null,
	state: null,
	tag: null,
	...extra
});

/** An audio graph that plays nothing, and hears what a test speaks into it. */
class SilentNode {
	readonly gain = { value: 1 };
	readonly port = new SilentPort();
	connect() {}
	disconnect() {}
}
type Heard = { pcm?: ArrayBuffer; rms?: number; rest?: true };
class SilentPort {
	onmessage: ((event: MessageEvent<Heard>) => void) | null = null;
	/** The sound it took in and has not handed over, a full piece of it being 100 ms. */
	filling: number[] = [];
	hands_over(heard: Heard) {
		this.onmessage?.(new MessageEvent('message', { data: heard }));
	}
	/** Muted it forgets what it was filling; asked for the rest it hands that over. */
	postMessage(asked: { muted?: boolean; rest?: true }) {
		const rest = this.filling.splice(0);
		if (asked.rest !== true) return;
		queueMicrotask(() => {
			if (rest.length > 0) this.hands_over({ pcm: new Int16Array(rest).buffer, rms: 0.5 });
			this.hands_over({ rest: true });
		});
	}
}
class SilentAudio {
	readonly state = 'running';
	readonly destination = new SilentNode();
	readonly audioWorklet = { addModule: async () => {} };
	createMediaStreamSource = () => new SilentNode();
	createAnalyser = () => new SilentNode();
	createGain = () => new SilentNode();
	close = async () => {};
}
const Posted = Schema.Struct({
	command: Schema.Struct({
		kind: Schema.String,
		instructions: Schema.optionalKey(Schema.String),
		text: Schema.optionalKey(Schema.String),
		pcm24k: Schema.optionalKey(Schema.String),
		call_id: Schema.optionalKey(Schema.String),
		output: Schema.optionalKey(Schema.String)
	})
});
const decodePosted = Schema.decodeUnknownSync(Schema.fromJsonString(Posted));
const decodeOutput = Schema.decodeUnknownSync(
	Schema.fromJsonString(
		Schema.Struct({ status: Schema.String, summary: Schema.optionalKey(Schema.String) })
	)
);
/** The line of a call, and what went down and came up it. */
type Line = {
	readonly posted: (typeof Posted.Type)['command'][];
	/** The language of each wake listener that started. */
	readonly heard: string[];
	/** The line says `event`. */
	readonly says: (event: string, data?: unknown) => void;
	/** The line fails under the page. */
	readonly breaks: () => void;
	/** The person speaks into the microphone, and falls silent. */
	readonly speak: () => void;
	/** The microphone takes in one piece of sound, told from the others by its one `sample`. */
	readonly hears: (sample: number) => void;
	/** The microphone begins a piece that it has not handed over yet. */
	readonly begins: (sample: number) => void;
	/** What the host has still to take of the sound it was sent, where the line is slow. */
	readonly carries: PromiseWithResolvers<void>[];
	/** What each session of Norbius replied; one without a reply still works. */
	readonly replies: Map<string, string>;
	/** The voice model gives `prompt` to a session, or stops it, by a tool call of its own. */
	readonly gives: (call_id: string, session_id: string) => void;
	readonly stops: (call_id: string, session_id: string) => void;
	/** What was said in each burst that a pause heard, once a test answers it. */
	readonly bursts: PromiseWithResolvers<string>[];
};
const kinds = ({ posted }: Line) => posted.map(({ kind }) => kind);
/** The turns the host was sent: the sound of each until it was ended, and what is left of one that was not. */
const turns = ({ posted }: Line) => {
	const said: number[][] = [[]];
	for (const { kind, pcm24k = '' } of posted) {
		const bytes = Uint8Array.from(atob(pcm24k), (one) => one.charCodeAt(0));
		if (kind === 'audio') said.at(-1)?.push(...new Int16Array(bytes.buffer));
		if (kind === 'commit') said.push([]);
	}
	return said;
};
/** How each tool call was answered, in order. */
const answers = ({ posted }: Line) =>
	posted.flatMap(({ call_id, output }) => {
		if (call_id === undefined || output === undefined) return [];
		const { status, summary } = decodeOutput(output);
		return [[call_id, status, ...(summary === undefined ? [] : [summary])].join(': ')];
	});
/** What the voice model was told to say of finished work. */
const notes = ({ posted }: Line) =>
	posted.flatMap(({ kind, text }) => (kind === 'note' && text !== undefined ? [text] : []));
/** The page reads the sessions off its screen until it shows one of them in `state`. */
const shows = (session: VoiceSession, id: string, state: 'working' | 'replied') =>
	vi.waitFor(() => {
		vi.advanceTimersByTime(3_000);
		const tracked: unknown = expect.arrayContaining([expect.objectContaining({ id, state })]);
		expect(session.phase).toMatchObject({ tracked });
	});
/** The model is done speaking, and the page has taken that in. */
const is_done = async (session: VoiceSession, line: Line, cost: number) => {
	line.says('response_done');
	line.says('cost', { dollars: cost });
	await vi.waitFor(() => expect(session.phase).toMatchObject({ cost_usd: cost }));
};
/** The host takes the sound it was sent, piece by piece, until so many turns have ended. */
const host_takes = (line: Line, ended: number) =>
	vi.waitFor(() => {
		for (const carried of line.carries) carried.resolve();
		expect(turns(line)).toHaveLength(ended + 1);
	});

/**
 * A person who selected `language` has the voice line; their browser opens the microphone once `allowed`. The model is
 * told of news by notes, or (`duplex`) by answers to its tool calls; a `slow` line takes sound as the test says.
 */
const with_voice = async (
	language: string | undefined,
	run: (session: VoiceSession, line: Line) => Promise<void>,
	{
		allowed = Promise.resolve(),
		mode = 'async',
		pace = 'quick',
		languages,
		refusal
	}: {
		allowed?: Promise<void>;
		mode?: 'async' | 'duplex';
		pace?: 'quick' | 'slow';
		languages?: readonly string[];
		/** What the host answers in place of a line. */
		refusal?: Readonly<{ status: number; code: string; message: string }>;
	} = {}
) => {
	vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
	let ear: SilentPort | null = null,
		down: ReadableStreamDefaultController<Uint8Array> | null = null;
	const line: Line = {
		posted: [],
		heard: [],
		bursts: [],
		carries: [],
		replies: new Map(),
		gives: (call_id, session_id) =>
			line.says('tool_call', {
				call_id,
				name: 'delegate_task',
				arguments: JSON.stringify({ prompt: 'find it', session_id })
			}),
		stops: (call_id, session_id) =>
			line.says('tool_call', {
				call_id,
				name: 'stop_session',
				arguments: JSON.stringify({ session_id })
			}),
		hears: (sample) => ear?.hands_over({ pcm: new Int16Array([sample]).buffer, rms: 0.5 }),
		begins: (sample) => ear?.filling.push(sample),
		says: (event, data = null) =>
			down?.enqueue(new TextEncoder().encode(`${JSON.stringify({ event, data })}\n`)),
		breaks: () => down?.error(new TypeError('network error')),
		speak: () => {
			for (const rms of [0.5, 0.5, 0.5, 0, 0, 0, 0])
				ear?.hands_over({ pcm: new ArrayBuffer(8), rms });
		}
	};
	vi.stubGlobal('AudioContext', SilentAudio);
	vi.stubGlobal(
		'AudioWorkletNode',
		class extends SilentNode {
			constructor() {
				super();
				ear = this.port;
			}
		}
	);
	vi.stubGlobal(
		'SpeechRecognition',
		class {
			lang = '';
			start() {
				line.heard.push(this.lang);
			}
			abort() {}
		}
	);
	Object.defineProperty(navigator, 'mediaDevices', {
		configurable: true,
		value: { getUserMedia: () => allowed.then(() => ({ getTracks: () => [] })) }
	});
	const host: typeof fetch = async (input, init) => {
		const request = new Request(new URL(String(input), location.origin), init);
		if (request.url.includes(PATHS.act))
			return Response.json({ outcome: { kind: 'committed', output: null, records: [] }, v: 1 });
		const read = new URL(request.url).searchParams.get('conversation');
		if (read !== null) {
			const text = line.replies.get(read);
			return Response.json({
				value:
					text === undefined
						? { status: 'running', rows: [] }
						: { status: 'idle', rows: [row(1, { id: `${read}: ${text}`, text })] }
			});
		}
		if (!request.url.includes('/voice/live')) return Response.json({ answers: [{ rows: [] }] });
		if (request.method === 'POST') {
			const { command } = decodePosted(await request.text());
			line.posted.push(command);
			if (command.kind === 'audio' && pace === 'slow') {
				const carried = Promise.withResolvers<void>();
				line.carries.push(carried);
				await carried.promise;
			}
			if (command.kind !== 'check_wake') return new Response(null, { status: 204 });
			const burst = Promise.withResolvers<string>();
			line.bursts.push(burst);
			return Response.json({ transcript: await burst.promise });
		}
		if (refusal !== undefined)
			return Response.json(
				{ error: { code: refusal.code, message: refusal.message } },
				{ status: refusal.status }
			);
		return new Response(
			new ReadableStream<Uint8Array>({
				start: (lines) => {
					down = lines;
					// a browser breaks the stream of a request that its page cancels
					init?.signal?.addEventListener('abort', () =>
						lines.error(new DOMException('The user aborted a request.', 'AbortError'))
					);
					line.says('ready', { session: 's1', mode });
				}
			})
		);
	};
	vi.stubGlobal('fetch', host);
	const runtime = ManagedRuntime.make(Layer.empty),
		dispose = mount_edge(runtime),
		target = document.body.appendChild(document.createElement('div'));
	try {
		await runtime.runPromise(
			Effect.scoped(
				Effect.gen(function* () {
					const fuselage = yield* create_fuselage({
						actor: null,
						policies: [],
						operation_outputs: { automations: {} },
						locale: 'en',
						base: location.origin,
						fetch: host,
						live: 'snapshot'
					});
					yield* Effect.promise(async () => {
						let voice: VoiceSession | null = null;
						const view = mount(ShellVoice, {
							target,
							props: {
								fuselage,
								api: shell_api(host, { base: location.origin }),
								t: (key: string) => (language === 'zh' ? (SHELL_ZH[key] ?? key) : key),
								language,
								...(languages === undefined ? {} : { languages }),
								sheet_open: true,
								on_ready: (session: VoiceSession | null) => (voice = session),
								on_open_voice: () => {},
								on_open_session: () => {}
							}
						});
						try {
							await tick();
							const session = required<VoiceSession | null>(voice);
							if (session !== null) await run(session, line);
							await session?.stop();
						} finally {
							await unmount(view);
						}
					});
				})
			)
		);
	} finally {
		await dispose();
		target.remove();
		vi.useRealTimers();
		Reflect.deleteProperty(navigator, 'mediaDevices');
	}
	return line;
};
/** A call that a person who selected `language` opens and pauses: what the voice model and the wake listener are told. */
const call = async (language: string | undefined, languages?: readonly string[]) => {
	const { heard, posted } = await with_voice(
		language,
		async (session, line) => {
			void session.start();
			await vi.waitFor(() => expect(kinds(line)).toContain('setup'));
			session.enter_standby();
		},
		languages === undefined ? {} : { languages }
	);
	return { instructions: posted.find(({ kind }) => kind === 'setup')?.instructions ?? '', heard };
};

describe('the language of a call', () => {
	it.each([
		['en', 'English (en)'],
		['zh', 'Chinese (zh)'],
		['ja', 'Japanese (ja)']
	])('speaks the language its member selected, %s, and listens for it', async (language, name) => {
		const { instructions, heard } = await call(language, ['en', 'zh', 'ja']);
		expect(instructions).toContain(
			'This workspace supports ONLY its configured internationalization languages: English (en), Chinese (zh), Japanese (ja).'
		);
		expect(instructions).toContain(`answer in ${name}`);
		expect(instructions).toContain(`in ${name} and STAY LIVE`);
		expect(instructions).toContain('Dialects are NOT supported');
		expect(instructions).toContain('Standard Mandarin only for Chinese');
		expect(instructions).toContain(
			'Never accept, converse in, or switch to any other language, even if you are capable of understanding or speaking it.'
		);
		expect(instructions).toContain(
			`politely decline in the closest supported workspace language (or ${name} if none is closer)`
		);
		expect(instructions).toContain(
			'Never claim to support other languages, dialects, or a broader number of languages'
		);
		expect(instructions).not.toContain('whatever language or mixed code-switching the user uses');
		expect(heard).toEqual([language]);
	});

	it('restricts calls with no selected language strictly to workspace internationalization languages and forbids dialects', async () => {
		const { instructions, heard } = await call(undefined, ['en', 'zh']);
		expect(instructions).toContain(
			'This workspace supports ONLY its configured internationalization languages: English (en), Chinese (zh).'
		);
		expect(instructions).toContain(
			'Understand and answer ONLY in these supported workspace languages (English (en), Chinese (zh))'
		);
		expect(instructions).toContain('Dialects are NOT supported');
		expect(instructions).toContain('Hokkien, Teochew, Cantonese, Hakka');
		expect(instructions).toContain('politely decline in the closest supported workspace language');
		expect(instructions).toContain(
			'in the supported workspace language they are speaking (English (en), Chinese (zh)) and STAY LIVE'
		);
		expect(instructions).not.toContain('Malay');
		expect(instructions).not.toContain('Japanese');
		expect(instructions).not.toContain('Spanish');
		expect(instructions).not.toContain('French');
		expect(instructions).not.toContain('whatever language or mixed code-switching');
		expect(heard).toEqual(['']);
	});

	it('locks single-language workspaces to that one language without leaking other backchannels', async () => {
		const { instructions } = await call('en', ['en']);
		expect(instructions).toContain('This workspace supports ONLY English (en).');
		expect(instructions).toContain('Always answer in English (en).');
		expect(instructions).toContain('politely decline in English (en)');
		expect(instructions).toContain('Dialects are NOT supported');
		expect(instructions).not.toContain('嗯，慢慢想');
		expect(instructions).not.toContain('Standard Mandarin');
	});

	it('ignores a selected language outside the workspace internationalization list', async () => {
		const { instructions } = await call('fr', ['en', 'zh']);
		expect(instructions).toContain('English (en), Chinese (zh)');
		expect(instructions).not.toContain('French (fr)');
	});
});

describe('a call', () => {
	it('that the line ends says why, and keeps saying it', async () => {
		await with_voice('en', async (session, line) => {
			const over = session.start();
			await vi.waitFor(() => expect(kinds(line)).toContain('setup'));
			line.says('ended', 'limit');
			await over;
			expect(session.phase).toMatchObject({
				kind: 'error',
				message: 'Live voice session reached its 15-minute limit.'
			});
		});
	});

	it('that the host refuses or breaks off says why in the language of the person, in no words of the host', async () => {
		const words = 'Set COLONY_AI_API_KEY.';
		const told = async (language: 'en' | 'zh', sentence: string, refusal?: string) =>
			with_voice(
				language,
				async (session, line) => {
					const over = session.start();
					if (refusal === undefined) {
						await vi.waitFor(() => expect(kinds(line)).toContain('setup'));
						line.says('error', { message: words });
					}
					await over;
					expect(session.phase).toMatchObject({
						kind: 'error',
						message: language === 'en' ? sentence : required(SHELL_ZH[sentence])
					});
				},
				refusal === undefined ? {} : { refusal: { status: 403, code: refusal, message: words } }
			);
		for (const language of ['en', 'zh'] as const) {
			for (const [code, sentence] of Object.entries({
				creditLimit: 'Workspace credit limit reached or access is paused for billing.',
				paymentRequired: 'Workspace credit limit reached or access is paused for billing.',
				workspaceSuspended: 'This workspace has been suspended.',
				maintenance: 'This workspace is being updated. It is back in a moment.',
				unconfigured: 'Voice calls are not set up for this workspace.',
				unknownModel: 'This voice model is not available. Choose another and try again.',
				unauthenticated: 'You are signed out. Sign in and try again.',
				notMember: 'You are no longer a member of this workspace.',
				previewing: 'Stop previewing to use live voice.',
				notLive: 'Live voice works only in the live workspace.',
				forbidden: 'Live voice is only for staff of this workspace.',
				// of a host newer than this shell
				unheardOf: 'Could not connect to live voice.'
			}))
				await told(language, sentence, code);
			await told(language, 'Live voice encountered an error.');
		}
	});

	it('whose line breaks says so in the language of the person, in no words of the browser', async () => {
		await with_voice('zh', async (session, line) => {
			const over = session.start();
			await vi.waitFor(() => expect(kinds(line)).toContain('setup'));
			line.breaks();
			await over;
			expect(session.phase).toMatchObject({
				kind: 'error',
				message: required(SHELL_ZH['Live voice connection was interrupted.'])
			});
		});
	});

	it('hears the person who chose to speak freely while it was still connecting', async () => {
		const allowed = Promise.withResolvers<void>();
		await with_voice(
			'en',
			async (session, line) => {
				void session.start(undefined, 'manual');
				session.select_turn_mode('auto');
				allowed.resolve();
				await vi.waitFor(() => expect(kinds(line)).toContain('setup'));
				line.says('session_ready');
				await vi.waitFor(() => expect(session.phase).toMatchObject({ ready: true, muted: false }));
				line.speak();
				await vi.waitFor(() => expect(kinds(line)).toContain('audio'));
			},
			{ allowed: allowed.promise }
		);
	});

	it('is woken by the name called in its own pause, never by one called before it', async () => {
		await with_voice('en', async (session, line) => {
			void session.start();
			await vi.waitFor(() => expect(kinds(line)).toContain('setup'));
			for (const burst of [1, 2]) {
				session.enter_standby();
				line.speak();
				await vi.waitFor(() => expect(line.bursts).toHaveLength(burst));
				if (burst === 1) session.resume_from_standby();
			}
			line.bursts[0]?.resolve('Hey Norbius, the old one');
			line.bursts[1]?.resolve('Hey Norbius, show my sales');
			await vi.waitFor(() => expect(session.phase).toMatchObject({ standby: false }));
			await vi.waitFor(() => expect(kinds(line)).toContain('note'));
			expect(line.posted.flatMap(({ kind, text }) => (kind === 'note' ? [text] : []))).toEqual([
				'show my sales'
			]);
		});
	});
});

/** A call that is on, and whose model is ready. */
const is_on = async (session: VoiceSession, line: Line, turn_mode?: 'manual') => {
	void session.start(undefined, turn_mode);
	await vi.waitFor(() => expect(kinds(line)).toContain('setup'));
	line.says('session_ready');
	await vi.waitFor(() => expect(session.phase).toMatchObject({ ready: true }));
};

describe('a person who holds to talk', () => {
	it('is heard to the end of the sentence, however slow the line', async () => {
		await with_voice(
			'en',
			async (session, line) => {
				await is_on(session, line, 'manual');
				session.hold_talk_start();
				const sentence = Array.from({ length: 30 }, (_, at) => at + 1);
				for (const piece of sentence) line.hears(piece);
				line.begins(31);
				session.hold_talk_end();
				await vi.waitFor(() => expect(session.phase).toMatchObject({ holding_to_talk: false }));
				await vi.waitFor(() => expect(line.carries).toHaveLength(1));
				expect(kinds(line)).not.toContain('commit');
				await host_takes(line, 1);
				expect(turns(line)).toEqual([[...sentence, 31], []]);
			},
			{ pace: 'slow' }
		);
	});

	it('and holds again at once has said two sentences, each whole', async () => {
		await with_voice(
			'en',
			async (session, line) => {
				await is_on(session, line, 'manual');
				for (const [first, last] of [
					[1, 2],
					[3, 4]
				] as const) {
					session.hold_talk_start();
					line.hears(first);
					line.hears(last);
					session.hold_talk_end();
					await vi.waitFor(() => expect(session.phase).toMatchObject({ holding_to_talk: false }));
				}
				await host_takes(line, 2);
				expect(turns(line)).toEqual([[1, 2], [3, 4], []]);
			},
			{ pace: 'slow' }
		);
	});

	it('and has nothing left to be sent ends the turn by letting go', async () => {
		await with_voice('en', async (session, line) => {
			await is_on(session, line, 'manual');
			session.hold_talk_start();
			line.hears(1);
			await vi.waitFor(() => expect(kinds(line).at(-1)).toBe('audio'));
			session.hold_talk_end();
			await vi.waitFor(() => expect(turns(line)).toEqual([[1], []]));
		});
	});

	it('and presses again before the microphone answers goes on with the sentence', async () => {
		await with_voice('en', async (session, line) => {
			await is_on(session, line, 'manual');
			session.hold_talk_start();
			line.hears(1);
			session.hold_talk_end();
			session.hold_talk_start();
			await vi.waitFor(() => expect(kinds(line).at(-1)).toBe('audio'));
			line.hears(2);
			session.hold_talk_end();
			await vi.waitFor(() => expect(turns(line)).toEqual([[1, 2], []]));
		});
	});
});

describe('the tasks of a call', () => {
	it('are each told as they end, to a model that hears of them by answers', async () => {
		await with_voice(
			'en',
			async (session, line) => {
				await is_on(session, line);
				line.gives('c1', 'a');
				line.gives('c2', 'b');
				await shows(session, 'a', 'working');
				await shows(session, 'b', 'working');
				line.replies.set('b', '3 late');
				await shows(session, 'b', 'replied');
				line.replies.set('a', '12 sales');
				await shows(session, 'a', 'replied');
				line.gives('c3', 'c');
				await shows(session, 'c', 'working');
				line.replies.set('c', '4 new');
				await shows(session, 'c', 'replied');
				await vi.waitFor(() =>
					expect(answers(line)).toEqual([
						'c2: completed: 3 late',
						'c1: completed: 12 sales',
						'c3: completed: 4 new'
					])
				);
			},
			{ mode: 'duplex' }
		);
	});

	it('that end in a pause are told once it is over, oldest first', async () => {
		await with_voice('en', async (session, line) => {
			await is_on(session, line);
			line.gives('c1', 'a');
			line.gives('c2', 'b');
			await shows(session, 'a', 'working');
			await shows(session, 'b', 'working');
			session.enter_standby();
			line.replies.set('b', '3 late');
			await shows(session, 'b', 'replied');
			line.replies.set('a', '12 sales');
			await shows(session, 'a', 'replied');
			await is_done(session, line, 1);
			expect(notes(line)).toEqual([]);
			session.resume_from_standby();
			await vi.waitFor(() => expect(notes(line)).toHaveLength(1));
			await is_done(session, line, 2);
			expect(notes(line)).toEqual([expect.stringMatching(/3 late[^]*12 sales/)]);
		});
	});

	it('that end in a pause are answered once it is over', async () => {
		await with_voice(
			'en',
			async (session, line) => {
				await is_on(session, line);
				line.gives('c1', 'a');
				await shows(session, 'a', 'working');
				session.enter_standby();
				line.replies.set('a', '12 sales');
				await shows(session, 'a', 'replied');
				await is_done(session, line, 1);
				expect(answers(line)).toEqual([]);
				session.resume_from_standby();
				await vi.waitFor(() => expect(answers(line)).toEqual(['c1: completed: 12 sales']));
			},
			{ mode: 'duplex' }
		);
	});

	it('that end in a pause nobody comes back from are shown, and not told', async () => {
		const line = await with_voice('en', async (session, line) => {
			await is_on(session, line);
			line.gives('c1', 'a');
			await shows(session, 'a', 'working');
			session.enter_standby();
			line.replies.set('a', '12 sales');
			await shows(session, 'a', 'replied');
		});
		expect(kinds(line).at(-1)).toBe('close');
		expect(notes(line)).toEqual([]);
	});

	it('that are stopped, or replaced, answer the tool call that waits for them', async () => {
		await with_voice(
			'en',
			async (session, line) => {
				await is_on(session, line);
				line.gives('c1', 'a');
				await shows(session, 'a', 'working');
				line.gives('c2', 'a');
				await vi.waitFor(() => expect(answers(line)).toHaveLength(1));
				line.gives('c3', 'b');
				await shows(session, 'b', 'working');
				line.stops('c4', 'b');
				await vi.waitFor(() => expect(answers(line)).toHaveLength(3));
				line.replies.set('a', '12 sales');
				await shows(session, 'a', 'replied');
				const stopped = 'stopped: Norbius was stopped before finishing.';
				await vi.waitFor(() =>
					expect(answers(line)).toEqual([
						`c1: ${stopped}`,
						`c3: ${stopped}`,
						'c4: stopped',
						'c2: completed: 12 sales'
					])
				);
			},
			{ mode: 'duplex' }
		);
	});
});

describe('live voice formatting and decoupled Norbius state summary', () => {
	it('distills markdown, code blocks and bullet lists into natural flowing prose', () => {
		const raw = [
			'## Summary',
			'- Found **3 overdue invoices** totaling [$4,200](https://example.com/inv)',
			'- Top account is `Acme Corp`',
			'```sql\nSELECT * FROM invoice WHERE status = "overdue";\n```'
		].join('\n');
		const spoken = distill_for_voice(raw);
		expect(spoken).toContain('Found 3 overdue invoices totaling $4,200');
		expect(spoken).toContain('(code shown on screen)');
		expect(spoken).toContain('Top account is Acme Corp');
		expect(spoken).not.toContain('SELECT *');
		expect(spoken).not.toContain('\n- ');
	});

	it('detects confirmation cards, questions, replies and working state strictly after afterSeq', () => {
		const olderReply = row(1, { text: 'Old reply before voice dispatch.' });
		const workingTool = row(2, {
			state: 'running',
			call: { name: 'run_js', scope: 'workspace:query', input: {} }
		});
		expect(summarize_norbius_state('running', [olderReply, workingTool], 1)).toEqual({
			state: 'working',
			summary: 'Norbius is running run_js.',
			row_id: 'm2'
		});

		const confirmRow = row(3, {
			state: 'confirm',
			text: 'Update Acme Corp status to Won',
			call: { name: 'act', scope: 'record:update', input: {} }
		});
		expect(summarize_norbius_state('idle', [olderReply, confirmRow], 1)).toEqual({
			state: 'needs_confirmation',
			action: 'act',
			summary: 'Update Acme Corp status to Won',
			row_id: 'm3'
		});

		const questionRow = row(4, {
			question: {
				question: 'Which quarter should I check?',
				items: [{ kind: 'single', prompt: 'Which quarter?', options: ['Q3', 'Q4'] }]
			}
		});
		expect(summarize_norbius_state('idle', [olderReply, questionRow], 1)).toEqual({
			state: 'needs_answer',
			summary: 'Which quarter should I check?',
			row_id: 'm4'
		});

		const finalReply = row(5, { text: 'There are 3 overdue invoices totaling $4,200.' });
		expect(summarize_norbius_state('idle', [olderReply, finalReply], 1)).toEqual({
			state: 'replied',
			summary: 'There are 3 overdue invoices totaling $4,200.',
			row_id: 'm5'
		});
	});

	it('snoops live on an in-progress transcript before the session finishes', () => {
		const promptRow = row(1, {
			role: 'user',
			text: 'Audit overdue invoices and draft follow-ups.'
		});
		const doneStep = row(2, {
			role: 'tool',
			tool: {
				name: 'query',
				behavior: { data: true },
				failed: false,
				args: JSON.stringify({ model: 'invoice', read: { limit: 50 } }),
				result: 'Found 14 overdue invoices totaling $18,400 across 4 accounts.',
				ms: 120
			}
		});
		const subReport = row(3, {
			role: 'user',
			text: '<task id="sub_9" state="completed">\n<summary>Background task sub_9: Check Acme payment history</summary>\n<task_result>\nAcme paid 2 of 3 invoices last Friday.\n</task_result>\n</task>',
			report: { conversation: 'sub_9' }
		});
		const activeStep = row(4, {
			role: 'tool',
			reasoning: 'Next I should inspect the draft email template before preparing reminders.',
			tool: {
				name: 'workspace_read',
				behavior: {},
				failed: false,
				running: true,
				args: JSON.stringify({ path: 'src/automation/reminders/+automation.ts' })
			}
		});
		const streamingDraft = row(5, {
			role: 'assistant',
			state: 'streaming',
			text: 'So far I found **14 overdue invoices** totaling $18,400, and Acme already settled two.'
		});
		const queuedSteer = row(6, {
			role: 'user',
			state: 'queued',
			text: 'Focus only on Q4 accounts.'
		});

		const rows = [promptRow, doneStep, subReport, activeStep, streamingDraft, queuedSteer];
		const liveSummary = summarize_norbius_state('running', rows, 0);
		expect(liveSummary.state).toBe('working');
		expect(liveSummary.summary).toContain('Read source');
		expect(liveSummary.summary).toContain('src/automation/reminders/+automation.ts');

		const snooped = snoop_session_transcript('running', rows);
		expect(snooped.state).toBe('working');
		expect(snooped.in_progress).toBe(true);
		expect(snooped.current_step).toContain('Read source');
		expect(snooped.streaming_reply).toContain('14 overdue invoices');
		expect(snooped.latest_reasoning).toContain('inspect the draft email template');
		expect(snooped.total_steps).toBe(3);
		expect(snooped.recent_steps[0]).toMatchObject({
			status: 'done',
			detail: expect.stringContaining('14 overdue invoices')
		});
		expect(snooped.recent_steps[1]).toMatchObject({
			status: 'done',
			subagent_id: 'sub_9',
			detail: expect.stringContaining('Acme paid 2 of 3 invoices')
		});
		expect(snooped.recent_steps[2]).toMatchObject({
			status: 'running'
		});
		expect(snooped.queued_messages).toEqual(['Focus only on Q4 accounts.']);
	});

	it('builds front-desk natural-prose prompts with narrow multi-session bridge tools', () => {
		expect(VOICE_TOOLS.map((tool) => tool.name)).toEqual([
			'list_sessions',
			'delegate_task',
			'read_session',
			'open_session',
			'stop_session',
			'enter_standby'
		]);
		const asyncPrompt = voice_system_prompt({
			mode: 'async',
			about: { model: 'invoice', id: 'inv_1' },
			sessions: [{ id: 'c1', title: 'Overdue invoices', status: 'running', active: true }]
		});
		expect(asyncPrompt).toMatch(/^You are Norbius - the workspace agent\. /);
		expect(asyncPrompt).toContain('[Front desk update]');
		expect(asyncPrompt).toContain('NEVER speak in point form');
		expect(asyncPrompt).toContain('This workspace supports ONLY English (en).');
		expect(asyncPrompt).toContain('Dialects are NOT supported');
		expect(asyncPrompt).toContain('uh huh?');
		expect(asyncPrompt).toContain('invoice/inv_1');
		expect(asyncPrompt).toContain('Overdue invoices');

		const duplexPrompt = voice_system_prompt({ mode: 'duplex' });
		expect(duplexPrompt).toContain('delegate_task');
	});

	it('round-trips PCM16 base64 encoding cleanly into Float32 audio samples', () => {
		const pcm = new Int16Array([0, 16384, -16384, 32767, -32768]);
		const encoded = bytes_to_base64(new Uint8Array(pcm.buffer));
		const decoded = new Pcm16StreamDecoder().decode_base64(encoded);
		expect(decoded.length).toBe(5);
		expect(decoded[0]).toBe(0);
		expect(decoded[1]).toBeCloseTo(0.5, 4);
		expect(decoded[2]).toBeCloseTo(-0.5, 4);
		expect(decoded[3]).toBeCloseTo(1, 3);
		expect(decoded[4]).toBe(-1);
	});

	it('preserves sample alignment across odd-byte base64 chunks without byte-swapping noise', () => {
		// Reproduces provider delta frames like 4-char base64 (= 3 bytes) followed by 5-byte chunks.
		const pcm = new Int16Array([4096, -8192, 16384, -24576]);
		const raw = new Uint8Array(pcm.buffer); // 8 bytes total
		const chunk1 = bytes_to_base64(raw.subarray(0, 3)); // 3 bytes (odd!)
		const chunk2 = bytes_to_base64(raw.subarray(3, 8)); // 5 bytes (odd!)

		const decoder = new Pcm16StreamDecoder();
		const part1 = decoder.decode_base64(chunk1);
		const part2 = decoder.decode_base64(chunk2);
		const combined = new Float32Array([...part1, ...part2]);

		expect(combined.length).toBe(4);
		expect(combined[0]).toBeCloseTo(4096 / 32768, 4);
		expect(combined[1]).toBeCloseTo(-8192 / 32768, 4);
		expect(combined[2]).toBeCloseTo(16384 / 32768, 4);
		expect(combined[3]).toBeCloseTo(-24576 / 32768, 4);

		// Reset clears any leftover carry byte cleanly between utterances.
		decoder.decode_base64(bytes_to_base64(raw.subarray(0, 1)));
		decoder.reset();
		const fresh = decoder.decode_base64(bytes_to_base64(raw.subarray(0, 2)));
		expect(fresh.length).toBe(1);
		expect(fresh[0]).toBeCloseTo(4096 / 32768, 4);
	});

	it('matches hands-free wake phrases and guards standby against thinking fillers', () => {
		expect(match_wake_phrase('Hey Norbius')).toEqual({ matched: true, trailing: '' });
		expect(match_wake_phrase('hey norbisu, check overdue invoices')).toEqual({
			matched: true,
			trailing: 'check overdue invoices'
		});
		expect(match_wake_phrase('ok morbius what happened to the deal')).toEqual({
			matched: true,
			trailing: 'what happened to the deal'
		});
		expect(match_wake_phrase('小诺 查一下逾期发票')).toEqual({
			matched: true,
			trailing: '查一下逾期发票'
		});
		expect(match_wake_phrase('tell john I will call him after lunch')).toEqual({ matched: false });

		expect(is_thinking_filler('Um')).toBe(true);
		expect(is_thinking_filler('uhmm...')).toBe(true);
		expect(is_thinking_filler('嗯')).toBe(true);
		expect(is_thinking_filler('hold on a minute')).toBe(false);
		expect(is_thinking_filler('pause please')).toBe(false);
		expect(is_thinking_filler('', 'user is thinking')).toBe(true);

		const wavB64 = pcm16_to_wav_base64(new Uint8Array(new Int16Array([0, 1200, -1200]).buffer));
		const decoded = atob(wavB64);
		expect(decoded.slice(0, 4)).toBe('RIFF');
		expect(decoded.slice(8, 12)).toBe('WAVE');
		expect(decoded.length).toBe(44 + 6);
	});
});
