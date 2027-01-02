<!--
	Shell-level owner of Norbius Live Voice: keeps the voice session, local wake listener, and background
	delegation tracking alive when the Norbius side sheet closes, and renders the floating FAB dock.
-->
<script lang="ts">
	import { observe } from '@norbital-ai/ui/effect';
	import { onDestroy } from 'svelte';
	import { ConversationsReadAnswer, type ShellApi } from '../api-types.ts';
	import { readPreference } from '../preferences.ts';
	import type { ShellFuselage } from '../runtime.ts';
	import LiveVoiceFab from './LiveVoiceFab.svelte';
	import { VoiceSession } from './voice.svelte.ts';

	let {
		fuselage,
		api,
		t,
		about,
		language,
		languages,
		sheet_open,
		storage_key,
		on_ready,
		on_open_voice,
		on_open_session
	}: {
		fuselage: Pick<ShellFuselage, 'observe'>;
		api: ShellApi;
		t: (key: string) => string;
		about?: { readonly model: string; readonly id: string } | undefined;
		/** The language the person selected, if any. */
		language: string | undefined;
		/** The languages declared in this workspace's internationalization (`workspace.languages`). */
		languages?: readonly string[] | undefined;
		sheet_open: boolean;
		storage_key?: string | undefined;
		on_ready: (voice: VoiceSession | null) => void;
		on_open_voice: () => void;
		on_open_session: (id: string) => void;
	} = $props();

	const conversations = observe(() =>
		fuselage.observe({ read: { m: 'conversations', a: [] } }, ConversationsReadAnswer)
	);

	// svelte-ignore state_referenced_locally
	const voice = new VoiceSession({
		api,
		language: () => language,
		languages: () => languages,
		t: (key) => t(key),
		about: () => about,
		conversations: () => conversations.current?.rows ?? [],
		default_conversation_id: () => readPreference(storage_key),
		open_conversation: (id) => on_open_session(id),
		open_voice_stage: () => on_open_voice()
	});

	$effect(() => {
		on_ready(voice);
		return () => on_ready(null);
	});

	onDestroy(() => {
		void voice.stop();
	});
</script>

<svelte:window onpagehide={() => void voice.stop()} />

<LiveVoiceFab {voice} visible={!sheet_open} {t} />
