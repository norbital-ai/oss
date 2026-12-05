<script lang="ts">
	import { observe, fork } from '@norbital-ai/ui/effect';
	import { Effect, Option, Stream } from 'effect';
	import { getContext } from 'svelte';
	import { watch } from '@norbital-ai/ui/behaviors';
	import { ConversationsReadAnswer, TranscriptReadAnswer } from '../api-types.ts';
	import type { ShellFuselage } from '../runtime.ts';
	import { endingSound, settled } from './chime.ts';
	import { SOUNDS, type SoundKind, type Sounds } from '../sounds.ts';

	let {
		fuselage,
		active,
		on_ended
	}: { fuselage: ShellFuselage; active: string | null; on_ended: (kind: SoundKind) => void } =
		$props();
	const chime = getContext<Sounds>(SOUNDS);
	const ended = settled();
	const conversations = observe(() =>
		fuselage.observe({ read: { m: 'conversations', a: [] } }, ConversationsReadAnswer)
	);
	watch(
		() => $conversations,
		(answer) => {
			if (answer === undefined) return;
			for (const { id, since } of ended(answer.rows)) {
				if (id === active) continue;
				fork(
					fuselage
						.observe({ read: { m: 'transcript', a: [id, { tail: 10 }] } }, TranscriptReadAnswer)
						.pipe(
							Stream.take(1),
							Stream.runHead,
							Effect.tap((answer) =>
								Effect.sync(() => {
									if (Option.isNone(answer)) return;
									const kind = endingSound(answer.value.rows, since);
									if (kind === null) return;
									chime.play(kind);
									on_ended(kind);
								})
							),
							Effect.asVoid,
							Effect.catch((error) =>
								Effect.logWarning(`Failed to read transcript tail for conversation ${id}`, error)
							)
						)
				);
			}
		}
	);
</script>
