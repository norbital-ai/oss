<script lang="ts">
	import { onDestroy } from 'svelte';
	import { Button, Dialog } from '@norbital-ai/ui';
	import IconButton from './IconButton.svelte';

	let {
		t,
		on_attach,
		disabled
	}: {
		t: (key: string) => string;
		on_attach: (files: readonly File[]) => void;
		disabled: boolean;
	} = $props();

	type State =
		| { kind: 'idle' }
		| { kind: 'requesting' }
		| { kind: 'recording'; recorder: MediaRecorder }
		| { kind: 'preview'; file: File; url: string }
		| { kind: 'error'; message: string };

	let note = $state.raw<State>({ kind: 'idle' });
	const maxDurationMs = 5 * 60_000;
	const EXTENSIONS: { readonly [type: string]: string } = {
		'audio/mp4': 'm4a',
		'audio/webm': 'webm',
		'audio/ogg': 'ogg'
	};
	const supported =
		typeof MediaRecorder !== 'undefined' &&
		typeof navigator !== 'undefined' &&
		typeof navigator.mediaDevices?.getUserMedia === 'function';
	const release = (stream: MediaStream) => {
		for (const track of stream.getTracks()) track.stop();
	};

	function close() {
		const previous = note;
		note = { kind: 'idle' };
		if (previous.kind === 'preview') URL.revokeObjectURL(previous.url);
		if (previous.kind === 'recording') {
			if (previous.recorder.state !== 'inactive') previous.recorder.stop();
			release(previous.recorder.stream);
		}
	}
	onDestroy(close);

	function fail(cause?: unknown) {
		close();
		note = {
			kind: 'error',
			message:
				cause instanceof DOMException && cause.name === 'NotAllowedError'
					? t('Allow microphone access in Settings and try again.')
					: t('Could not record audio. Check your microphone and try again.')
		};
	}

	async function start() {
		const request = { kind: 'requesting' } as const;
		note = request;
		let stream: MediaStream | undefined;
		try {
			stream = await navigator.mediaDevices.getUserMedia({ audio: true });
			if (note !== request) return release(stream);
			const recorder = new MediaRecorder(stream);
			const chunks: Blob[] = [];
			const active = { kind: 'recording', recorder } as const;
			note = active;
			recorder.ondataavailable = ({ data }) => {
				if (note !== active) return;
				if (data.size > 0) chunks.push(data);
				if (recorder.state === 'recording' && performance.now() - began >= maxDurationMs)
					recorder.stop();
			};
			recorder.onerror = () => {
				if (note === active) fail();
			};
			recorder.onstop = () => {
				if (note !== active) return;
				release(recorder.stream);
				if (!chunks.length) return fail();
				const type = (recorder.mimeType || chunks[0]?.type || '').split(';')[0] ?? '';
				const extension = EXTENSIONS[type];
				if (extension === undefined) return fail();
				const file = new File(chunks, 'voice-' + Date.now() + '.' + extension, { type });
				note = { kind: 'preview', file, url: URL.createObjectURL(file) };
			};
			const began = performance.now();
			recorder.start(1000);
		} catch (cause) {
			if (stream) release(stream);
			if (note === request || stream) fail(cause);
		}
	}
	function stop() {
		if (note.kind === 'recording' && note.recorder.state === 'recording') note.recorder.stop();
		else if (note.kind === 'requesting') close();
	}
</script>

<svelte:window onpagehide={close} />
<svelte:document
	onvisibilitychange={() => {
		if (document.hidden) stop();
	}}
/>
{#if supported}
	<IconButton
		class="size-8 shrink-0 text-muted-foreground pointer-coarse:size-11"
		label={t('Record voice note')}
		icon="lucide:mic"
		icon_class="size-4"
		{disabled}
		onclick={start}
	/>
	<Dialog.Root
		open={note.kind !== 'idle'}
		on_open_change={(open) => {
			if (!open) close();
		}}
	>
		<Dialog.Content class="max-w-sm">
			<Dialog.Title>{t('Record voice note')}</Dialog.Title>
			{#if note.kind === 'requesting'}
				<p role="status">{t('Waiting for microphone access…')}</p>
			{:else if note.kind === 'error'}
				<p role="alert">{note.message}</p>
			{:else if note.kind === 'recording'}
				<p role="status">{t('Recording…')}</p>
				<Button onclick={stop}>{t('Stop recording')}</Button>
			{:else if note.kind === 'preview'}
				<audio class="w-full" src={note.url} controls></audio>
				<Button
					{disabled}
					onclick={() => {
						if (note.kind === 'preview') on_attach([note.file]);
						close();
					}}
				>
					{t('Attach voice note')}
				</Button>
			{/if}
			<Button variant="outline" onclick={close}>
				{note.kind === 'recording' || note.kind === 'preview'
					? t('Discard recording')
					: t('Cancel')}
			</Button>
		</Dialog.Content>
	</Dialog.Root>
{/if}
