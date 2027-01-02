import { Deferred, Effect } from 'effect';
import type { ShellApi, ShellError } from '../api-types.ts';
import { AgentPanelFailed, type PanelActs } from './acts.svelte.ts';
import type { AgentProps } from './props.ts';
import { uploadAfter, type Upload, type UploadEvent } from './uploads.kernel.ts';

type Uploaded = Effect.Success<ReturnType<ShellApi['agent']['upload']>>;
type Kept = { upload: Upload; readonly answer: Deferred.Deferred<Uploaded, ShellError> };

/** Each file goes up when it is attached, for a person takes seconds to write their words; the send waits for its answer. */
export class Uploads {
	readonly #props: AgentProps;
	readonly #acts: PanelActs;
	readonly #kept = new WeakMap<File, Kept>();
	constructor(props: AgentProps, acts: PanelActs) {
		this.#props = props;
		this.#acts = acts;
	}
	start(file: File): void {
		this.#ask(file, 'attached');
	}
	/** The file's answer, asked for where `event` has it go up. */
	#ask(file: File, event: 'attached' | 'sent'): Kept['answer'] {
		const before = this.#kept.get(file),
			upload = uploadAfter(before?.upload ?? 'unasked', event);
		if (before !== undefined && before.upload === upload) return before.answer;
		const kept: Kept = { upload, answer: Deferred.makeUnsafe() };
		this.#kept.set(file, kept);
		this.#acts.run(
			Effect.asVoid(
				Deferred.into(
					this.#props.api.agent.upload(file).pipe(
						Effect.tap(() => this.#on(file, 'arrived')),
						Effect.tapError(() => this.#on(file, 'failed'))
					),
					kept.answer
				)
			)
		);
		return kept.answer;
	}
	#on(file: File, event: UploadEvent): Effect.Effect<void> {
		return Effect.sync(() => {
			const kept = this.#kept.get(file);
			if (kept !== undefined) kept.upload = uploadAfter(kept.upload, event);
		});
	}
	/** The stored files, each once; where one failed, all that did are forgotten, so the next send tries them again. */
	stored(files: readonly File[]): Effect.Effect<readonly Uploaded[], AgentPanelFailed> {
		return Effect.forEach(files, (file) =>
			Effect.suspend(() => Deferred.await(this.#ask(file, 'sent'))).pipe(
				Effect.mapError(
					(cause) => new AgentPanelFailed({ message: `${file.name}: ${cause.message}`, cause })
				)
			)
		).pipe(
			Effect.tapError(() => Effect.forEach(files, (file) => this.#on(file, 'refused'))),
			Effect.map((stored) => [...new Map(stored.map((one) => [one.id, one])).values()])
		);
	}
}
