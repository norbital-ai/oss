import { Deferred, Effect } from 'effect';
import type { ShellApi, ShellError } from '../api-types.ts';
import { AgentPanelFailed, type PanelActs } from './acts.svelte.ts';
import type { AgentProps } from './props.ts';

type Uploaded = Effect.Success<ReturnType<ShellApi['agent']['upload']>>;

/** Each file goes up when it is attached, for a person takes seconds to write their words; the send waits for its answer. */
export class Uploads {
	readonly #props: AgentProps;
	readonly #acts: PanelActs;
	readonly #answers = new WeakMap<File, Deferred.Deferred<Uploaded, ShellError>>();
	constructor(props: AgentProps, acts: PanelActs) {
		this.#props = props;
		this.#acts = acts;
	}
	start(file: File): void {
		const answer = Deferred.makeUnsafe<Uploaded, ShellError>();
		this.#answers.set(file, answer);
		this.#acts.run(Effect.asVoid(Deferred.into(this.#props.api.agent.upload(file), answer)));
	}
	/** The stored files, each once; one that failed is forgotten, so the next send tries it again. */
	stored(files: readonly File[]): Effect.Effect<readonly Uploaded[], AgentPanelFailed> {
		return Effect.forEach(files, (file) => {
			const answer = this.#answers.get(file);
			const upload =
				answer === undefined ? this.#props.api.agent.upload(file) : Deferred.await(answer);
			return Effect.mapError(upload, (cause) => {
				this.#answers.delete(file);
				return new AgentPanelFailed({ message: `${file.name}: ${cause.message}`, cause });
			});
		}).pipe(Effect.map((stored) => [...new Map(stored.map((one) => [one.id, one])).values()]));
	}
}
