/**
 * Zero-cost local wake-word listener used ONLY while Live Voice is paused / in standby.
 * Uses browser `SpeechRecognition` / `webkitSpeechRecognition` so calling "Hey Norbius" (or common
 * phonetic ASR variants / Chinese equivalents) wakes the live voice session hands-free without
 * streaming ambient audio to the cloud.
 */

export type WakeMatch =
	{ readonly matched: false } | { readonly matched: true; readonly trailing: string };

const WAKE_PATTERNS: readonly RegExp[] = [
	// Direct name & common ASR phonetic variants of "Norbius"
	/(?:^|[\s,.;!?'"“”‘’])(?:(?:hey|hi|hello|ok|okay|yo)[,\s]+)?(?:norbius|norbisu|norbeus|norbias|norbi|norbis|norbus|nobius|nobis|morbius|novius|norvis|norby|norb|orbius|orbis|nautilus)(?:[\s,.;!?'"“”‘’]+|$)/i,
	// Explicit English resume cues
	/(?:^|[\s,.;!?'"“”‘’])(?:hey[,\s]+assistant|wake\s+up|come\s+back|i['’]?m\s+back|unpause|resume)(?:[\s,.;!?'"“”‘’]+|$)/i,
	// Chinese wake cues
	/(?:喂|嘿|你好)?[，,\s]*(?:小诺|诺比斯|诺比|醒醒|回来吧|继续聊)[，,。！？!\s]*/
];

const THINKING_FILLER_PATTERN =
	/^(?:uh+|um+|uhm+|umm+|hm+|hmm+|er+|ah+|eh+|mm+|mhm+|oh+|well|so|like|let\s+me\s+think|嗯+|呃+|啊+|那个|我想想|让我想想)[\s,.!?…~]*$/i;

const EXPLICIT_PAUSE_PATTERN =
	/(?:\bpause\b|\bstandby\b|\bhold\s+on\b|\bgive\s+me\s+a\b|\bwait\s+a\b|\bstop\s+listening\b|\bignore\b|\bmute\b|\bstep\s+away\b|暂停|等一下|稍等|别听|先别|静音)/i;

/** True when the user's last utterance was just a thinking filler ("um", "uh", "hmm") rather than a pause request. */
export const is_thinking_filler = (caption: string, reason = ''): boolean => {
	const cleaned = caption.trim();
	if (EXPLICIT_PAUSE_PATTERN.test(cleaned)) return false;
	if (cleaned === '') {
		return (
			/think|hesitat|pause|filler|um\b|uh\b|hmm/i.test(reason) &&
			!/explicit|ask|other\s+person|someone\s+else/i.test(reason)
		);
	}
	return THINKING_FILLER_PATTERN.test(cleaned);
};

/** Checks whether a recognized phrase calls Norbius back from pause/standby and extracts any trailing command. */
export const match_wake_phrase = (transcript: string): WakeMatch => {
	const cleaned = transcript.trim();
	if (cleaned === '') return { matched: false };
	for (const pattern of WAKE_PATTERNS) {
		const hit = pattern.exec(cleaned);
		if (hit !== null) {
			const trailing = cleaned.slice(hit.index + hit[0].length).trim();
			return { matched: true, trailing };
		}
	}
	return { matched: false };
};

interface BrowserSpeechRecognitionAlternative {
	readonly transcript: string;
}

interface BrowserSpeechRecognitionResult {
	readonly isFinal: boolean;
	readonly length: number;
	readonly [index: number]: BrowserSpeechRecognitionAlternative | undefined;
}

interface BrowserSpeechRecognitionEvent {
	readonly resultIndex: number;
	readonly results: {
		readonly length: number;
		readonly [index: number]: BrowserSpeechRecognitionResult | undefined;
	};
}

interface BrowserSpeechRecognitionErrorEvent {
	readonly error: string;
}

interface BrowserSpeechRecognition {
	continuous: boolean;
	interimResults: boolean;
	lang: string;
	onstart: (() => void) | null;
	onresult: ((event: BrowserSpeechRecognitionEvent) => void) | null;
	onerror: ((event: BrowserSpeechRecognitionErrorEvent) => void) | null;
	onend: (() => void) | null;
	start(): void;
	stop(): void;
	abort(): void;
}

const is_speech_recognition = (value: unknown): value is BrowserSpeechRecognition =>
	typeof value === 'object' &&
	value !== null &&
	typeof Reflect.get(value, 'start') === 'function' &&
	typeof Reflect.get(value, 'abort') === 'function';

const recognition_ctor = (): ((...args: never[]) => unknown) | null => {
	if (typeof window === 'undefined') return null;
	const standard: unknown = Reflect.get(window, 'SpeechRecognition');
	if (typeof standard === 'function') {
		return (...args: never[]) => Reflect.construct(standard, args);
	}
	const webkit: unknown = Reflect.get(window, 'webkitSpeechRecognition');
	if (typeof webkit === 'function') {
		return (...args: never[]) => Reflect.construct(webkit, args);
	}
	return null;
};

const create_recognition = (): BrowserSpeechRecognition | null => {
	const make = recognition_ctor();
	if (make === null) return null;
	try {
		const created = make();
		return is_speech_recognition(created) ? created : null;
	} catch {
		return null;
	}
};

export const is_wake_listener_supported = (): boolean => recognition_ctor() !== null;

export type WakeListenerHandle = Readonly<{
	stop: () => void;
}>;

/**
 * Starts continuous local wake-phrase detection while paused. Auto-restarts cleanly after browser silence
 * timeouts until `stop()` is called or a fatal permission/capture error occurs.
 */
export function start_wake_listener(options: {
	readonly lang?: string;
	readonly on_wake: (trailing: string, isFinal: boolean) => void;
	readonly on_state: (state: 'listening' | 'unavailable') => void;
}): WakeListenerHandle {
	if (!is_wake_listener_supported()) {
		options.on_state('unavailable');
		return { stop: () => {} };
	}

	let stopped = false;
	let woken = false;
	let restartTimer: ReturnType<typeof setTimeout> | null = null;
	let recognition: BrowserSpeechRecognition | null = null;

	const cleanup = () => {
		if (restartTimer !== null) {
			clearTimeout(restartTimer);
			restartTimer = null;
		}
		if (recognition !== null) {
			const current = recognition;
			recognition = null;
			current.onstart = null;
			current.onresult = null;
			current.onerror = null;
			current.onend = null;
			try {
				current.abort();
			} catch {
				// fuselage-check:allow empty-catch -- recognition may already be stopped
			}
		}
	};

	const launch = () => {
		if (stopped || woken) return;
		cleanup();
		const instance = create_recognition();
		if (instance === null) {
			stopped = true;
			options.on_state('unavailable');
			return;
		}
		try {
			recognition = instance;
			instance.continuous = true;
			instance.interimResults = true;
			if (options.lang !== undefined && options.lang.trim() !== '') {
				instance.lang = options.lang;
			}
			instance.onstart = () => {
				if (!stopped && !woken) options.on_state('listening');
			};
			instance.onresult = (event) => {
				if (stopped || woken) return;
				for (let i = event.resultIndex; i < event.results.length; i++) {
					const result = event.results[i];
					const transcript = result?.[0]?.transcript ?? '';
					const hit = match_wake_phrase(transcript);
					if (hit.matched) {
						woken = true;
						cleanup();
						options.on_wake(hit.trailing, result?.isFinal === true);
						return;
					}
				}
			};
			instance.onerror = (event) => {
				if (stopped || woken) return;
				// Browser silence timeouts simply restart via onend; network/service failures stop cleanly
				// instead of churning timers (universal audio-burst wake handles every browser).
				if (event.error === 'no-speech' || event.error === 'aborted') {
					return;
				}
				stopped = true;
				cleanup();
				options.on_state('unavailable');
			};
			instance.onend = () => {
				if (stopped || woken) return;
				restartTimer = setTimeout(launch, 250);
			};
			instance.start();
		} catch {
			stopped = true;
			cleanup();
			options.on_state('unavailable');
		}
	};

	launch();

	return {
		stop() {
			if (stopped) return;
			stopped = true;
			cleanup();
		}
	};
}
