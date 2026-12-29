<!--
	Organic, irregular multi-strand speech-pattern voice string for Norbius Live Voice.
	Driven at 60 fps by real time-domain audio waveforms (`voice.sample_wave`) blended with a rolling
	syllable-cadence contour and Norbius signature dot-field particles — no static circles or rigid sine waves.
-->
<script lang="ts">
	import type { VoiceSession } from './voice.svelte.ts';

	let {
		voice,
		label
	}: {
		voice: VoiceSession;
		label: string;
	} = $props();

	let canvas = $state<HTMLCanvasElement | null>(null);
	let swatchFg = $state<HTMLSpanElement | null>(null);
	let swatchBrand = $state<HTMLSpanElement | null>(null);
	let swatchMuted = $state<HTMLSpanElement | null>(null);
	let swatchUser = $state<HTMLSpanElement | null>(null);
	let swatchError = $state<HTMLSpanElement | null>(null);

	const POINTS = 96;
	const DOT_COUNT = 34;

	type Palette = {
		fg: string;
		brand: string;
		muted: string;
		user: string;
		error: string;
	};

	const read_color = (el: HTMLSpanElement | null, fallback: string): string => {
		if (el === null || typeof getComputedStyle !== 'function') return fallback;
		const color = getComputedStyle(el).color;
		return color !== '' ? color : fallback;
	};

	$effect(() => {
		const el = canvas;
		if (el === null) return;
		const ctx = el.getContext('2d');
		if (ctx === null) return;

		let palette: Palette = {
			fg: read_color(swatchFg, '#f4f4f5'),
			brand: read_color(swatchBrand, '#818cf8'),
			muted: read_color(swatchMuted, '#71717a'),
			user: read_color(swatchUser, '#10b981'),
			error: read_color(swatchError, '#ef4444')
		};

		const refresh_palette = () => {
			palette = {
				fg: read_color(swatchFg, palette.fg),
				brand: read_color(swatchBrand, palette.brand),
				muted: read_color(swatchMuted, palette.muted),
				user: read_color(swatchUser, palette.user),
				error: read_color(swatchError, palette.error)
			};
		};

		const themeObserver =
			typeof MutationObserver !== 'undefined' ? new MutationObserver(refresh_palette) : null;
		themeObserver?.observe(document.documentElement, {
			attributes: true,
			attributeFilter: ['class', 'style', 'data-theme']
		});

		let width = 360;
		let height = 176;
		const resize = () => {
			const rect = el.getBoundingClientRect();
			const dpr = Math.min(window.devicePixelRatio || 1, 2.5);
			width = Math.max(160, Math.round(rect.width || 360));
			height = Math.max(112, Math.round(rect.height || 176));
			el.width = Math.round(width * dpr);
			el.height = Math.round(height * dpr);
			ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
		};
		resize();

		const resizeObserver =
			typeof ResizeObserver !== 'undefined' ? new ResizeObserver(resize) : null;
		resizeObserver?.observe(el);

		const reduced =
			typeof window.matchMedia === 'function' &&
			window.matchMedia('(prefers-reduced-motion: reduce)').matches;

		// Zero per-frame allocations: preallocated scratch buffers.
		const rawWave = new Float32Array(POINTS);
		const smoothWave = new Float32Array(POINTS);
		const syllableContour = new Float32Array(POINTS);
		const roughContour = new Float32Array(POINTS);
		const mainY = new Float32Array(POINTS);
		const harmAY = new Float32Array(POINTS);
		const harmBY = new Float32Array(POINTS);
		const edgeEnv = new Float32Array(POINTS);
		for (let i = 0; i < POINTS; i++) {
			const u = i / (POINTS - 1);
			// Raised-sine taper keeps both endpoints pinned smoothly to silence.
			edgeEnv[i] = Math.pow(Math.sin(Math.PI * u), 1.65);
		}

		let smoothEnergy = 0;
		let phaseClock = 0;
		let lastTs = performance.now();
		let raf = 0;
		let stopped = false;

		const trace_curve = (ys: Float32Array) => {
			ctx.beginPath();
			const stepX = width / (POINTS - 1);
			ctx.moveTo(0, ys[0] ?? height * 0.5);
			for (let i = 1; i < POINTS - 1; i++) {
				const x0 = i * stepX;
				const y0 = ys[i] ?? height * 0.5;
				const x1 = (i + 1) * stepX;
				const y1 = ys[i + 1] ?? height * 0.5;
				ctx.quadraticCurveTo(x0, y0, (x0 + x1) * 0.5, (y0 + y1) * 0.5);
			}
			ctx.lineTo(width, ys[POINTS - 1] ?? height * 0.5);
		};

		const draw = (now: number) => {
			if (stopped) return;
			const dt = Math.min(0.05, Math.max(0.004, (now - lastTs) / 1000));
			lastTs = now;

			const p = voice.phase;
			const isError = p.kind === 'error';
			const isConnecting = p.kind === 'connecting' || (p.kind === 'live' && !p.ready);
			const isStandby = p.kind === 'live' && p.standby;
			const isMuted = p.kind === 'live' && p.muted && !p.standby;
			const isSpeaking = p.kind === 'live' && p.ready && !p.standby && p.turn === 'speaking';
			const isUser =
				p.kind === 'live' &&
				p.ready &&
				!p.standby &&
				(p.turn === 'user_speaking' || p.holding_to_talk);
			const isWorking = p.kind === 'live' && p.ready && !p.standby && p.worker === 'working';
			const wakeArmed = p.kind === 'live' && p.standby && p.wake_state === 'listening';

			// Sample live audio directly from native Web Audio Analysers.
			let liveRms = 0;
			if (isSpeaking) {
				liveRms = Math.max(voice.sample_wave('out', rawWave), p.out_level * 0.85);
			} else if (p.kind === 'live' && p.ready && !isStandby && !isMuted) {
				liveRms = Math.max(voice.sample_wave('in', rawWave), p.level * 0.85);
			} else {
				rawWave.fill(0);
			}

			// Measure spectral roughness (high-frequency consonant/fricative texture in the real waveform).
			let diffEnergy = 0;
			for (let i = 1; i < POINTS; i++) {
				const d = (rawWave[i] ?? 0) - (rawWave[i - 1] ?? 0);
				diffEnergy += d * d;
			}
			const roughness = Math.min(1, Math.sqrt(diffEnergy / POINTS) * 7.5);

			// Smooth overall vocal energy with snappy attack and organic release.
			const targetEnergy = isError
				? 0.04
				: isStandby
					? 0.09
					: isConnecting
						? 0.24
						: isMuted
							? 0.07
							: Math.max(isSpeaking || isUser ? 0.16 : 0.09, liveRms);
			const rate = targetEnergy > smoothEnergy ? 18 : 6.5;
			smoothEnergy += (targetEnergy - smoothEnergy) * Math.min(1, dt * rate);

			// Propagate syllable-energy envelope outward from a subtly wandering vocal center so speech
			// produces organic asymmetric swells matching spoken syllables and pauses.
			if (!reduced) {
				const centerIdx = Math.floor(POINTS * (0.46 + Math.sin(phaseClock * 0.43) * 0.08));
				for (let i = 0; i < centerIdx; i++) {
					const nextVal = syllableContour[i + 1] ?? 0;
					syllableContour[i] = (syllableContour[i] ?? 0) * 0.72 + nextVal * 0.27;
					const nextR = roughContour[i + 1] ?? 0;
					roughContour[i] = (roughContour[i] ?? 0) * 0.74 + nextR * 0.25;
				}
				for (let i = POINTS - 1; i > centerIdx; i--) {
					const prevVal = syllableContour[i - 1] ?? 0;
					syllableContour[i] = (syllableContour[i] ?? 0) * 0.72 + prevVal * 0.27;
					const prevR = roughContour[i - 1] ?? 0;
					roughContour[i] = (roughContour[i] ?? 0) * 0.74 + prevR * 0.25;
				}
				const pulse = isSpeaking || isUser ? liveRms : liveRms * 0.8;
				syllableContour[centerIdx] = (syllableContour[centerIdx] ?? 0) * 0.4 + pulse * 0.6;
				roughContour[centerIdx] = (roughContour[centerIdx] ?? 0) * 0.45 + roughness * 0.55;

				// Light 3-tap spatial smoothing on raw time-domain wave so vocal ripples stay silky.
				for (let i = 0; i < POINTS; i++) {
					const a = rawWave[Math.max(0, i - 1)] ?? 0;
					const b = rawWave[i] ?? 0;
					const c = rawWave[Math.min(POINTS - 1, i + 1)] ?? 0;
					const blended = a * 0.24 + b * 0.52 + c * 0.24;
					smoothWave[i] = (smoothWave[i] ?? 0) * 0.58 + blended * 0.42;
				}
			}

			const tempo = isError
				? 0.45
				: isStandby
					? 0.75
					: isConnecting
						? 1.9
						: isSpeaking || isUser
							? 2.25 + smoothEnergy * 1.4
							: isWorking
								? 1.75
								: 1.1;
			phaseClock += (reduced ? 0.15 : tempo) * dt;

			const midY = height * 0.5;
			const maxAmp = height * 0.37;

			for (let i = 0; i < POINTS; i++) {
				const u = i / (POINTS - 1);
				const env = edgeEnv[i] ?? 0;
				const syl = syllableContour[i] ?? 0;
				const rgh = roughContour[i] ?? 0;
				const sample = smoothWave[i] ?? 0;

				// Incommensurate irrational harmonic carriers -> never looks periodic or mechanical.
				const h1 = Math.sin(u * 6.283 * 1.17 + phaseClock * 1.31);
				const h2 = Math.sin(u * 6.283 * 2.618 - phaseClock * 2.09 + 1.13);
				const h3 = Math.sin(u * 6.283 * 4.73 + phaseClock * 3.47 + 2.41);
				const h4 = Math.sin(u * 6.283 * 8.19 - phaseClock * 4.83 + 0.57);

				const asymmetricBase = h1 * 0.46 + h2 * 0.31 + h3 * 0.16 + h4 * 0.07;
				const localDrive = Math.min(1.15, smoothEnergy * 0.65 + syl * 1.05);

				// Primary voice string combines real vocal waveform texture + traveling syllable contour.
				const vocalDetail = sample * 1.65 * (0.45 + localDrive * 0.85);
				const consonantShimmer = h4 * rgh * 0.24;
				const primaryNorm = isError
					? asymmetricBase * 0.045
					: isStandby
						? (h1 * 0.55 + h2 * 0.35 + h3 * 0.1) * 0.085
						: isConnecting
							? (h1 * 0.5 + h2 * 0.5) * (0.18 + Math.sin(phaseClock * 1.6 + u * 4.2) * 0.08)
							: asymmetricBase * (0.11 + localDrive * 0.62) + vocalDetail + consonantShimmer;

				// Companion harmonic threads split wider on spoken energy and braid back together in silence.
				const secondaryNorm = isError
					? -asymmetricBase * 0.03
					: isStandby
						? -h2 * 0.055
						: (h2 * 0.48 - h1 * 0.32 + h3 * 0.24) * (0.09 + localDrive * 0.52) -
							vocalDetail * 0.52 +
							consonantShimmer * 1.25;

				const whisperNorm = isError
					? 0
					: isStandby
						? h3 * 0.035
						: (h3 * 0.45 + h4 * 0.35 - h2 * 0.2) * (0.06 + localDrive * 0.34) + vocalDetail * 0.34;

				mainY[i] = midY + primaryNorm * maxAmp * env;
				harmAY[i] = midY + secondaryNorm * maxAmp * env;
				harmBY[i] = midY + whisperNorm * maxAmp * env;
			}

			ctx.clearRect(0, 0, width, height);

			const primaryColor = isError
				? palette.error
				: isStandby
					? palette.muted
					: isSpeaking
						? palette.brand
						: isUser
							? palette.user
							: isWorking || isConnecting
								? palette.brand
								: palette.fg;
			const secondaryColor = isError
				? palette.error
				: isStandby
					? palette.muted
					: isSpeaking || isUser || isWorking
						? palette.fg
						: palette.muted;

			// 1. Soft acoustic silk ribbon between the primary & secondary threads.
			if (!isError) {
				ctx.save();
				ctx.beginPath();
				const stepX = width / (POINTS - 1);
				ctx.moveTo(0, mainY[0] ?? midY);
				for (let i = 1; i < POINTS; i++) ctx.lineTo(i * stepX, mainY[i] ?? midY);
				for (let i = POINTS - 1; i >= 0; i--) ctx.lineTo(i * stepX, harmAY[i] ?? midY);
				ctx.closePath();
				ctx.fillStyle = primaryColor;
				ctx.globalAlpha = isStandby ? 0.05 : 0.06 + smoothEnergy * 0.12;
				ctx.fill();
				ctx.restore();
			}

			// 2. High-frequency whisper thread.
			ctx.save();
			trace_curve(harmBY);
			ctx.strokeStyle = secondaryColor;
			ctx.lineWidth = 1;
			ctx.lineCap = 'round';
			ctx.globalAlpha = isStandby ? 0.22 : 0.18 + smoothEnergy * 0.22;
			ctx.stroke();
			ctx.restore();

			// 3. Companion braided harmonic thread.
			ctx.save();
			trace_curve(harmAY);
			ctx.strokeStyle = secondaryColor;
			ctx.lineWidth = 1.35;
			ctx.lineCap = 'round';
			ctx.globalAlpha = isStandby ? 0.34 : 0.3 + smoothEnergy * 0.28;
			ctx.stroke();
			ctx.restore();

			// 4. Primary vocal pattern string (with gentle luminous glow while voice is active).
			ctx.save();
			trace_curve(mainY);
			ctx.strokeStyle = primaryColor;
			ctx.lineWidth = isStandby ? 1.5 : 2 + smoothEnergy * 0.9;
			ctx.lineCap = 'round';
			ctx.globalAlpha = isStandby ? 0.65 : isMuted ? 0.48 : 0.92;
			if ((isSpeaking || isUser || isWorking) && !reduced) {
				ctx.shadowColor = primaryColor;
				ctx.shadowBlur = 10 + smoothEnergy * 12;
			}
			ctx.stroke();
			ctx.restore();

			// 5. Norbius signature dot-field beads riding the organic vocal contour.
			ctx.save();
			const stepX = width / (POINTS - 1);
			const wakeGlintU = (phaseClock * 0.18) % 1;
			const workPulseU = (phaseClock * 0.34) % 1;
			for (let d = 0; d < DOT_COUNT; d++) {
				const frac = (d + 0.5) / DOT_COUNT;
				const idx = Math.min(POINTS - 1, Math.max(0, Math.round(frac * (POINTS - 1))));
				const env = edgeEnv[idx] ?? 0;
				if (env < 0.08) continue;
				const x = idx * stepX;
				const yMain = mainY[idx] ?? midY;
				const yHarm = harmAY[idx] ?? midY;
				const y = d % 3 === 0 ? yHarm : yMain;
				const displacement = Math.min(1, Math.abs(y - midY) / Math.max(1, maxAmp * 0.55));

				let alpha = (isStandby ? 0.25 : 0.35 + displacement * 0.55) * env;
				let radius = (isStandby ? 1.15 : 1.2 + displacement * 1.45) * (0.65 + env * 0.35);
				let dotColor = d % 3 === 0 ? secondaryColor : primaryColor;

				// Subtle traveling glint while paused & armed for "Hey Norbius".
				if (wakeArmed && !reduced) {
					const dist = Math.abs(frac - wakeGlintU);
					if (dist < 0.12) {
						const boost = 1 - dist / 0.12;
						alpha = Math.min(0.95, alpha + boost * 0.6);
						radius += boost * 1.1;
						dotColor = palette.brand;
					}
				}

				// Subtle orbital data current when Norbius core agent is actively working in background.
				if (isWorking && !reduced) {
					const dist = Math.min(
						Math.abs(frac - workPulseU),
						Math.abs(frac - ((workPulseU + 0.5) % 1))
					);
					if (dist < 0.11) {
						const boost = 1 - dist / 0.11;
						alpha = Math.min(1, alpha + boost * 0.5);
						radius += boost * 1.15;
						dotColor = palette.brand;
					}
				}

				ctx.beginPath();
				ctx.arc(x, y, radius, 0, Math.PI * 2);
				ctx.fillStyle = dotColor;
				ctx.globalAlpha = alpha;
				ctx.fill();
			}
			ctx.restore();

			if (!document.hidden) raf = requestAnimationFrame(draw);
		};

		const onVisibility = () => {
			if (!document.hidden && !stopped) {
				lastTs = performance.now();
				cancelAnimationFrame(raf);
				raf = requestAnimationFrame(draw);
			}
		};
		document.addEventListener('visibilitychange', onVisibility);
		raf = requestAnimationFrame(draw);

		return () => {
			stopped = true;
			cancelAnimationFrame(raf);
			document.removeEventListener('visibilitychange', onVisibility);
			resizeObserver?.disconnect();
			themeObserver?.disconnect();
		};
	});
</script>

<div
	role="img"
	aria-label={label}
	class="relative flex w-full max-w-md flex-col items-center justify-center"
>
	<span class="sr-only text-foreground" bind:this={swatchFg}></span>
	<span class="sr-only text-brand" bind:this={swatchBrand}></span>
	<span class="sr-only text-muted-foreground" bind:this={swatchMuted}></span>
	<span class="sr-only text-emerald-500" bind:this={swatchUser}></span>
	<span class="sr-only text-destructive" bind:this={swatchError}></span>

	<canvas
		bind:this={canvas}
		aria-hidden="true"
		class="h-44 w-full select-none"
		data-norbius-voice-wave
	></canvas>
</div>
