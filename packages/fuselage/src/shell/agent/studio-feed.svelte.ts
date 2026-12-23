import { studio_events, type StudioView } from '@norbital-ai/host-api';
import { watch } from '@norbital-ai/ui/behaviors';
import { attach } from '@norbital-ai/ui/effect';
import { Effect, Queue, Stream } from 'effect';
import type { Chat } from './chat.svelte.ts';
import { based, SHELL } from '../nav.ts';
import { currentPreview, previewsOf } from './preview.ts';

/** Studio as the open conversation needs it: the state its held approvals show, its preview and its tests. */
export class StudioFeed {
	readonly #chat: Chat;
	/** The reader opened the pane. */
	readonly #opened: () => boolean;
	view = $state.raw<StudioView | undefined>(undefined);
	#refresh: (() => void) | undefined;
	/** The key of the last preview the pane showed: another one is news. */
	#seen = $state<string | null>(null);

	constructor(chat: Chat, opened: () => boolean) {
		this.#chat = chat;
		this.#opened = opened;
		watch([() => this.#approvals, () => this.#shown_key], () => this.#refresh?.());
		watch(
			() => (this.showing ? this.preview?.key : undefined),
			(key) => {
				if (key !== undefined) this.#seen = key;
			}
		);
	}

	readonly #recorded = $derived.by(() => previewsOf(this.#chat.rows).at(-1) ?? null);
	readonly #tests = $derived.by(() =>
		this.#chat.rows.some((row) => row.tool?.behavior.progress_check === true)
	);
	readonly preview = $derived.by(() =>
		this.#recorded === null || this.view === undefined
			? this.#recorded
			: currentPreview(this.#recorded, this.view)
	);
	/** There is something to open the pane for: a preview, or a test run alone. */
	get available(): boolean {
		return (this.#recorded !== null || this.#tests) && !this.#chat.open.thread;
	}
	get showing(): boolean {
		return this.#opened() && this.available;
	}
	get news(): boolean {
		return this.preview !== null && this.preview.key !== this.#seen;
	}
	// each as one string, so a patch that changes neither reads nothing again
	readonly #approvals = $derived.by(() =>
		this.#chat.open.writable
			? this.#chat.rows.flatMap((row) => row.tool?.approval ?? []).join(',')
			: ''
	);
	readonly #shown_key = $derived.by(() => (this.showing ? (this.#recorded?.key ?? 'tests') : ''));
	readonly #needed = $derived.by(() => this.#shown_key !== '' || this.#approvals !== '');

	/** Follows Studio's events while something here needs them. */
	readonly follow = attach(() => {
		if (!this.#needed)
			return Effect.sync(() => {
				this.view = undefined;
			});
		const read = this.#chat.props.api.studio().pipe(
			Effect.map((view): StudioView | undefined => view),
			Effect.catchIf(
				({ status }) => status === 401 || status === 403,
				() => Effect.succeed(undefined)
			),
			Effect.map((view) => {
				this.view = view;
			}),
			Effect.catch(({ status, message }) =>
				Effect.logWarning(`Studio state read failed (${status}): ${message}`)
			)
		);
		if (typeof EventSource === 'undefined') return read;
		return Effect.gen({ self: this }, function* () {
			// one current snapshot read and, during a burst, at most one refresh waiting behind it
			const refresh = yield* Queue.sliding<void>(1);
			const signal = () => void Queue.offerUnsafe(refresh, undefined);
			this.#refresh = signal;
			yield* Effect.addFinalizer(() =>
				Effect.sync(() => {
					if (this.#refresh === signal) this.#refresh = undefined;
				})
			);
			signal();
			yield* Effect.all(
				[
					Stream.runForEach(Stream.fromQueue(refresh), () => read),
					studio_events(based(`${SHELL}/studio/events`), signal).pipe(
						Stream.runForEach(({ kind }) =>
							kind === 'tests' || kind === 'source' || kind === 'change'
								? Effect.sync(signal)
								: Effect.void
						),
						Effect.catch((cause) => Effect.logWarning('Studio event stream failed', cause))
					)
				],
				{ concurrency: 'unbounded', discard: true }
			);
		});
	});
}
