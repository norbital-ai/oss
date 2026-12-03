<script lang="ts">
	import type { Effect, Result, Stream } from 'effect';
	import { reactive_query } from '../src/effect/index.js';
	let {
		make
	}: {
		make: () => {
			once: Effect.Effect<number, Error>;
			stream: Stream.Stream<Result.Result<number, Error>>;
		};
	} = $props();
	const next = () => {
		const { once, stream } = make();
		return reactive_query(once, stream);
	};
</script>

{#await next()}
	<output data-pending>waiting</output>
{:then value}
	<output data-value>{value}</output>
{:catch error}
	<output data-error>{error instanceof Error ? error.message : String(error)}</output>
{/await}
