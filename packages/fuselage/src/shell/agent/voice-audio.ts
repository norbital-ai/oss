/**
 * Duplex browser Web Audio engine for live voice:
 * - Captures microphone at native hardware rate (preserving browser/OS hardware AEC on Safari/Chrome/Firefox)
 * - Anti-aliased box-filter downsampling to 24 kHz 16-bit mono PCM inside an AudioWorklet (~100 ms chunks)
 * - Byte-aligned streaming PCM16 decoder (carries odd trailing bytes across chunks so base64 framing never
 *   byte-swaps Int16 samples into high-pitched screeching)
 * - Native `AnalyserNode`s on both mic input and speaker output for silky 60 fps real speech-pattern visuals
 * - Clean Safari/Bluetooth teardown (`track.stop()` + `AudioContext.close()`)
 */

const TARGET_RATE = 24_000;
const CHUNK_SAMPLES = 2_400; // 100 ms at 24 kHz
/** How long `rest` waits for a microphone that does not answer: the system may have taken it from the page. */
const REST_MS = 200;

const WORKLET_SOURCE = `
class VoiceCaptureProcessor extends AudioWorkletProcessor {
	constructor() {
		super();
		this._muted = false;
		this._buffer = new Int16Array(${CHUNK_SAMPLES});
		this._filled = 0;
		this._acc = 0;
		this._accWeight = 0;
		this._energy = 0;
		this._energyCount = 0;
		this.port.onmessage = (event) => {
			if (event.data && typeof event.data.muted === 'boolean') {
				this._muted = event.data.muted;
				if (this._muted) {
					this._filled = 0;
					this._acc = 0;
					this._accWeight = 0;
					this._energy = 0;
					this._energyCount = 0;
				}
			}
			if (event.data && event.data.rest === true) {
				if (this._filled > 0) this._handOver();
				this.port.postMessage({ rest: true });
			}
		};
	}
	_handOver() {
		const out = this._buffer.slice(0, this._filled);
		const rms = this._energyCount > 0 ? Math.sqrt(this._energy / this._energyCount) : 0;
		this._filled = 0;
		this._energy = 0;
		this._energyCount = 0;
		this.port.postMessage({ pcm: out.buffer, rms }, [out.buffer]);
	}
	process(inputs) {
		const channel = inputs[0]?.[0];
		if (!channel || channel.length === 0) return true;
		if (this._muted) return true;
		// Anti-aliased area-averaging resampler (prevents >12 kHz hiss from aliasing into high-pitched tones).
		const step = sampleRate / ${TARGET_RATE};
		for (let i = 0; i < channel.length; i++) {
			const sample = channel[i];
			this._energy += sample * sample;
			this._energyCount++;
			let remaining = 1;
			while (remaining > 0) {
				const need = step - this._accWeight;
				if (remaining >= need) {
					this._acc += sample * need;
					const avg = this._acc / step;
					const clamped = Math.max(-1, Math.min(1, avg));
					this._buffer[this._filled++] = clamped < 0 ? clamped * 0x8000 : clamped * 0x7fff;
					if (this._filled === ${CHUNK_SAMPLES}) this._handOver();
					this._acc = 0;
					this._accWeight = 0;
					remaining -= need;
				} else {
					this._acc += sample * remaining;
					this._accWeight += remaining;
					remaining = 0;
				}
			}
		}
		return true;
	}
}
registerProcessor('norbius-voice-capture', VoiceCaptureProcessor);
`;

export const is_voice_audio_supported = (): boolean =>
	typeof window !== 'undefined' &&
	typeof navigator !== 'undefined' &&
	typeof navigator.mediaDevices?.getUserMedia === 'function' &&
	typeof AudioContext !== 'undefined' &&
	typeof AudioWorkletNode !== 'undefined' &&
	typeof Blob !== 'undefined' &&
	typeof URL?.createObjectURL === 'function';

export const bytes_to_base64 = (bytes: Uint8Array): string => {
	let binary = '';
	const step = 0x8000;
	for (let i = 0; i < bytes.length; i += step) {
		binary += String.fromCharCode(...bytes.subarray(i, i + step));
	}
	return btoa(binary);
};

/**
 * Stateful PCM16 little-endian stream decoder.
 * Preserves an odd trailing byte across base64 chunks (some providers split raw streams on odd byte boundaries,
 * which otherwise shifts every subsequent sample by 1 byte and produces loud high-pitched noise).
 */
export class Pcm16StreamDecoder {
	#carry: number | null = null;

	reset(): void {
		this.#carry = null;
	}

	decode_base64(base64: string): Float32Array {
		const binary = atob(base64);
		const rawLen = binary.length;
		if (rawLen === 0) return new Float32Array(0);
		const hasCarry = this.#carry !== null;
		const totalBytes = rawLen + (hasCarry ? 1 : 0);
		const pairs = Math.floor(totalBytes / 2);
		const out = new Float32Array(pairs);

		let src = 0;
		let dst = 0;
		if (hasCarry && this.#carry !== null) {
			const lo = this.#carry;
			const hi = binary.charCodeAt(0);
			let value = (hi << 8) | lo;
			if (value >= 0x8000) value -= 0x10000;
			out[dst++] = value / 0x8000;
			src = 1;
			this.#carry = null;
		}
		while (src + 1 < rawLen) {
			const lo = binary.charCodeAt(src);
			const hi = binary.charCodeAt(src + 1);
			let value = (hi << 8) | lo;
			if (value >= 0x8000) value -= 0x10000;
			out[dst++] = value / 0x8000;
			src += 2;
		}
		if (src < rawLen) {
			this.#carry = binary.charCodeAt(src);
		}
		return out;
	}
}

/** Wraps raw 16-bit mono little-endian PCM bytes in a standard 44-byte RIFF/WAVE header and encodes as base64. */
export const pcm16_to_wav_base64 = (pcm: Uint8Array, sampleRate = TARGET_RATE): string => {
	const wav = new Uint8Array(44 + pcm.byteLength);
	const view = new DataView(wav.buffer);
	const writeAscii = (offset: number, text: string) => {
		for (let i = 0; i < text.length; i++) wav[offset + i] = text.charCodeAt(i);
	};
	writeAscii(0, 'RIFF');
	view.setUint32(4, 36 + pcm.byteLength, true);
	writeAscii(8, 'WAVE');
	writeAscii(12, 'fmt ');
	view.setUint32(16, 16, true);
	view.setUint16(20, 1, true); // PCM
	view.setUint16(22, 1, true); // mono
	view.setUint32(24, sampleRate, true);
	view.setUint32(28, sampleRate * 2, true);
	view.setUint16(32, 2, true);
	view.setUint16(34, 16, true);
	writeAscii(36, 'data');
	view.setUint32(40, pcm.byteLength, true);
	wav.set(pcm, 44);
	return bytes_to_base64(wav);
};

export type VoiceCaptureMode = 'live' | 'standby' | 'muted';

export type VoiceAudioHandle = Readonly<{
	set_capture_mode: (mode: VoiceCaptureMode) => void;
	/** Resolves once the microphone has handed over all it took in so far, the chunk it was still filling too. */
	rest: () => Promise<void>;
	play_pcm24k: (base64: string) => void;
	finish_utterance: () => void;
	clear_playback: () => void;
	/** Copies normalized [-1, 1] real-time audio waveform samples into `target` and returns instantaneous RMS energy [0, 1]. */
	sample_wave: (source: 'in' | 'out', target: Float32Array) => number;
	close: () => Promise<void>;
}>;

export async function open_voice_audio(callbacks: {
	readonly on_pcm24k: (bytes: Uint8Array) => void;
	readonly on_standby_burst?: (bytes: Uint8Array) => void;
	readonly on_level: (level: number) => void;
	readonly on_output_level: (level: number) => void;
}): Promise<VoiceAudioHandle> {
	// Capture at native sample rate so browser/OS hardware AEC stays engaged on Safari & Firefox.
	const stream = await navigator.mediaDevices.getUserMedia({
		audio: {
			echoCancellation: true,
			noiseSuppression: true,
			autoGainControl: true,
			channelCount: 1
		}
	});

	let context: AudioContext | null = null;
	let workletUrl: string | null = null;
	let worklet: AudioWorkletNode | null = null;
	let source: MediaStreamAudioSourceNode | null = null;
	let inputAnalyser: AnalyserNode | null = null;
	let outputGain: GainNode | null = null;
	let outputAnalyser: AnalyserNode | null = null;
	let silenceSink: GainNode | null = null;
	const activeNodes = new Set<AudioBufferSourceNode>();
	const pcmDecoder = new Pcm16StreamDecoder();
	const waveScratch = new Float32Array(256);
	let nextPlayAt = 0;
	let utteranceFresh = true;
	let captureMode: VoiceCaptureMode = 'live';
	let closed = false;

	// Local energy-gated speech burst detector used ONLY during `'standby'` so silence sends 0 bytes
	// while spoken wake attempts ("Hey Norbius") are captured cleanly with 300 ms pre-roll.
	const WAKE_RMS_THRESHOLD = 0.014;
	const WAKE_PREROLL_CHUNKS = 3;
	const WAKE_TRAILING_SILENCE_CHUNKS = 4;
	const WAKE_MAX_CHUNKS = 32;
	let preRoll: Uint8Array[] = [];
	let burstChunks: Uint8Array[] = [];
	let burstSpoken = 0;
	let burstSilent = 0;
	const rests: (() => void)[] = [];

	const resetStandbyBurst = () => {
		preRoll = [];
		burstChunks = [];
		burstSpoken = 0;
		burstSilent = 0;
	};

	const flushStandbyBurst = () => {
		const spoken = burstSpoken;
		const chunks = burstChunks;
		burstChunks = [];
		burstSpoken = 0;
		burstSilent = 0;
		if (spoken < 2 || chunks.length === 0 || callbacks.on_standby_burst === undefined) return;
		let total = 0;
		for (const chunk of chunks) total += chunk.byteLength;
		const merged = new Uint8Array(total);
		let offset = 0;
		for (const chunk of chunks) {
			merged.set(chunk, offset);
			offset += chunk.byteLength;
		}
		callbacks.on_standby_burst(merged);
	};

	const stopStream = () => {
		for (const track of stream.getTracks()) track.stop();
	};

	try {
		context = new AudioContext();
		if (context.state === 'suspended') await context.resume();
		workletUrl = URL.createObjectURL(
			new Blob([WORKLET_SOURCE], { type: 'application/javascript' })
		);
		await context.audioWorklet.addModule(workletUrl);
		if (closed) {
			stopStream();
			URL.revokeObjectURL(workletUrl);
			await context.close();
			throw new Error('Audio session cancelled during setup.');
		}
		source = context.createMediaStreamSource(stream);
		inputAnalyser = context.createAnalyser();
		inputAnalyser.fftSize = 256;
		inputAnalyser.smoothingTimeConstant = 0.72;

		worklet = new AudioWorkletNode(context, 'norbius-voice-capture');
		silenceSink = context.createGain();
		silenceSink.gain.value = 0;

		source.connect(inputAnalyser);
		source.connect(worklet);
		worklet.connect(silenceSink);
		silenceSink.connect(context.destination);

		outputGain = context.createGain();
		outputGain.gain.value = 1;
		outputAnalyser = context.createAnalyser();
		outputAnalyser.fftSize = 256;
		outputAnalyser.smoothingTimeConstant = 0.72;
		outputGain.connect(outputAnalyser);
		outputAnalyser.connect(context.destination);

		worklet.port.onmessage = (
			event: MessageEvent<{ pcm?: ArrayBuffer; rms?: number; rest?: true }>
		) => {
			if (event.data?.rest === true) {
				rests.shift()?.();
				return;
			}
			if (closed || captureMode === 'muted') return;
			const { pcm, rms } = event.data ?? {};
			const energy = typeof rms === 'number' ? rms : 0;
			if (captureMode === 'live') {
				if (typeof rms === 'number') callbacks.on_level(Math.min(1, energy * 6));
				if (pcm instanceof ArrayBuffer && pcm.byteLength > 0) {
					callbacks.on_pcm24k(new Uint8Array(pcm));
				}
				return;
			}
			// Standby mode: zero continuous streaming — detect local spoken bursts for universal "Hey Norbius" wake.
			if (!(pcm instanceof ArrayBuffer) || pcm.byteLength === 0) return;
			const bytes = new Uint8Array(pcm);
			if (energy >= WAKE_RMS_THRESHOLD) {
				if (burstChunks.length === 0) {
					burstChunks = [...preRoll, bytes];
				} else {
					burstChunks.push(bytes);
				}
				burstSpoken++;
				burstSilent = 0;
				if (burstChunks.length >= WAKE_MAX_CHUNKS) flushStandbyBurst();
			} else if (burstChunks.length > 0) {
				burstChunks.push(bytes);
				burstSilent++;
				if (burstSilent >= WAKE_TRAILING_SILENCE_CHUNKS || burstChunks.length >= WAKE_MAX_CHUNKS) {
					flushStandbyBurst();
				}
			} else {
				preRoll.push(bytes);
				if (preRoll.length > WAKE_PREROLL_CHUNKS) preRoll.shift();
			}
		};
	} catch (cause) {
		stopStream();
		if (workletUrl !== null) URL.revokeObjectURL(workletUrl);
		if (context !== null) await context.close().catch(() => undefined);
		throw cause;
	}

	const clear_playback = () => {
		for (const node of activeNodes) {
			try {
				node.stop();
				node.disconnect();
			} catch {
				// fuselage-check:allow empty-catch -- playback node may already have finished
			}
		}
		activeNodes.clear();
		pcmDecoder.reset();
		nextPlayAt = 0;
		utteranceFresh = true;
		callbacks.on_output_level(0);
	};

	return {
		set_capture_mode(mode) {
			if (closed) return;
			captureMode = mode;
			resetStandbyBurst();
			worklet?.port.postMessage({ muted: mode === 'muted' });
			if (mode !== 'live') callbacks.on_level(0);
		},
		rest: () =>
			new Promise((done) => {
				rests.push(done);
				setTimeout(done, REST_MS);
				worklet?.port.postMessage({ rest: true });
			}),
		finish_utterance() {
			pcmDecoder.reset();
			utteranceFresh = true;
		},
		play_pcm24k(base64) {
			if (closed || context === null || outputGain === null) return;
			if (context.state === 'suspended') void context.resume();
			const samples = pcmDecoder.decode_base64(base64);
			if (samples.length === 0) return;

			// Gentle 3 ms fade-in at the very start of an utterance avoids DC click/pop artifacts.
			if (utteranceFresh) {
				const fadeSamples = Math.min(72, samples.length);
				for (let i = 0; i < fadeSamples; i++) {
					samples[i] = (samples[i] ?? 0) * (i / fadeSamples);
				}
				utteranceFresh = false;
			}

			let energy = 0;
			for (let i = 0; i < samples.length; i += 4) {
				const sample = samples[i] ?? 0;
				energy += sample * sample;
			}
			const rms = Math.sqrt(energy / Math.max(1, Math.ceil(samples.length / 4)));
			callbacks.on_output_level(Math.min(1, rms * 5.5));

			const buffer = context.createBuffer(1, samples.length, TARGET_RATE);
			buffer.getChannelData(0).set(samples);
			const node = context.createBufferSource();
			node.buffer = buffer;
			node.connect(outputGain);
			const now = context.currentTime;
			// Slightly wider 45 ms cushion when starting from silence prevents underrun chirps.
			const cushion = activeNodes.size === 0 ? 0.045 : 0.01;
			const startAt = nextPlayAt > now + 0.005 ? nextPlayAt : now + cushion;
			nextPlayAt = startAt + buffer.duration;
			activeNodes.add(node);
			node.onended = () => {
				activeNodes.delete(node);
				if (activeNodes.size === 0 && !closed) {
					utteranceFresh = true;
					callbacks.on_output_level(0);
				}
			};
			node.start(startAt);
		},
		clear_playback,
		sample_wave(which, target) {
			if (closed || target.length === 0) {
				target.fill(0);
				return 0;
			}
			if (which === 'in' && captureMode !== 'live') {
				target.fill(0);
				return 0;
			}
			const analyser = which === 'in' ? inputAnalyser : outputAnalyser;
			if (analyser === null) {
				target.fill(0);
				return 0;
			}
			analyser.getFloatTimeDomainData(waveScratch);
			const n = target.length;
			const stride = waveScratch.length / n;
			let energy = 0;
			for (let i = 0; i < n; i++) {
				const idx = Math.min(waveScratch.length - 1, Math.floor(i * stride));
				const value = waveScratch[idx] ?? 0;
				target[i] = value;
				energy += value * value;
			}
			return Math.min(1, Math.sqrt(energy / n) * 5.5);
		},
		async close() {
			if (closed) return;
			closed = true;
			clear_playback();
			try {
				worklet?.port.postMessage({ muted: true });
				source?.disconnect();
				inputAnalyser?.disconnect();
				worklet?.disconnect();
				silenceSink?.disconnect();
				outputGain?.disconnect();
				outputAnalyser?.disconnect();
			} catch {
				// fuselage-check:allow empty-catch -- audio graph nodes already disconnected on teardown
			}
			stopStream();
			if (workletUrl !== null) URL.revokeObjectURL(workletUrl);
			if (context !== null) await context.close().catch(() => undefined);
		}
	};
}
