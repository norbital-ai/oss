// What both Bulletin surfaces hold: the cards they list, the one the path opens, and the write a person waits on.
import { studio_events } from '@norbital-ai/host-api';
import { watch } from '@norbital-ai/ui/behaviors';
import { attach, fork } from '@norbital-ai/ui/effect';
import { Effect, Stream } from 'effect';

export type Told = { readonly message: string };
export type Loaded<T> =
	| { readonly status: 'loading' }
	/** `stale`: why it could not be read again. */
	| { readonly status: 'ready'; readonly data: T; readonly stale?: string }
	| { readonly status: 'error'; readonly message: string };
export type Opened<T> = { readonly status: 'closed' } | (Loaded<T> & { readonly id: string });

type Reads<L, C> = {
	readonly list: () => Effect.Effect<L, Told>;
	readonly card: (id: string) => Effect.Effect<C, Told>;
	/** The card the path opens. */
	readonly open: () => string | null;
};

/** Made as its surface initializes. What was read stays in view until the next answer is in. */
export class Cards<L, C> {
	readonly #reads: Reads<L, C>;
	list = $state.raw<Loaded<L>>({ status: 'loading' });
	sheet = $state.raw<Opened<C>>({ status: 'closed' });

	constructor(reads: Reads<L, C>) {
		this.#reads = reads;
		watch(reads.open, (id) => {
			if (id === null) this.sheet = { status: 'closed' };
			else fork(this.readOpen());
		});
	}

	/** Why the list is not in view, or not as it is now. */
	get problem(): string | null {
		if (this.list.status === 'loading') return null;
		return this.list.status === 'error' ? this.list.message : (this.list.stale ?? null);
	}
	#unread(message: string): void {
		this.list =
			this.list.status === 'ready'
				? { ...this.list, stale: message }
				: { status: 'error', message };
	}

	readonly readList = Effect.suspend(() => this.#reads.list()).pipe(
		Effect.tapError(Effect.logWarning),
		Effect.match({
			onSuccess: (data) => {
				this.list = { status: 'ready', data };
			},
			onFailure: ({ message }) => this.#unread(message)
		})
	);
	/** Reads the open card; `changed`: only where it is that one. */
	readOpen(changed?: string): Effect.Effect<void> {
		return Effect.gen({ self: this }, function* () {
			const id = this.#reads.open();
			if (id === null || (changed !== undefined && changed !== id)) return;
			if (this.sheet.status !== 'ready' || this.sheet.id !== id)
				this.sheet = { status: 'loading', id };
			const read = yield* Effect.result(this.#reads.card(id));
			if (this.#reads.open() !== id) return;
			this.sheet =
				read._tag === 'Success'
					? { status: 'ready', id, data: read.success }
					: { status: 'error', id, message: read.failure.message };
		});
	}
	/** Shows card `id` as a write left it, where it is still the open one. */
	show(id: string, data: C): void {
		if (this.#reads.open() === id) this.sheet = { status: 'ready', id, data };
	}

	/** Reads the list, then it and the open card again on every change the host tells of; `untold`: where it tells none. */
	live(events: string | undefined, untold: Effect.Effect<void>) {
		return attach(() =>
			this.readList.pipe(
				Effect.andThen(
					events === undefined || typeof EventSource === 'undefined'
						? untold
						: Stream.runForEach(studio_events(events), (frame) =>
								frame.kind === 'host' && frame.topic === 'improvement'
									? Effect.andThen(this.readList, this.readOpen(frame.id))
									: Effect.void
							)
				),
				Effect.tapError(Effect.logWarning),
				Effect.catch(({ message }) => Effect.sync(() => this.#unread(message)))
			)
		);
	}
}

/** One write at a time, and why the last did not happen. It ends even where its surface is left meanwhile. */
export class Write {
	#state = $state.raw<
		| { readonly status: 'idle' }
		| { readonly status: 'busy' }
		| { readonly status: 'error'; readonly message: string }
	>({ status: 'idle' });

	get busy(): boolean {
		return this.#state.status === 'busy';
	}
	get problem(): string | null {
		return this.#state.status === 'error' ? this.#state.message : null;
	}
	clear(): void {
		this.#state = { status: 'idle' };
	}
	/** `done` takes what the write answered, and reads again what it changed. */
	run<A>(write: Effect.Effect<A, Told>, done: (answer: A) => Effect.Effect<void>): void {
		if (this.busy) return;
		this.#state = { status: 'busy' };
		fork(
			Effect.matchEffect(write, {
				onSuccess: (answer) => {
					this.clear();
					return done(answer);
				},
				onFailure: ({ message }) =>
					Effect.sync(() => {
						this.#state = { status: 'error', message };
					})
			})
		);
	}
}
