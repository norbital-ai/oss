<script lang="ts">
	// A proposed write's form as a host mounts it, under the generated form or a representation that knows nothing of it.
	import { Layer, ManagedRuntime } from 'effect';
	import { onDestroy, untrack } from 'svelte';
	import type { UiContext, ViewFuselage } from '../src/client/contract.js';
	import { mount_edge } from '../src/effect/index.js';
	import type { FormState } from '../src/form/form-state.svelte.js';
	import type { ProposedRecord as Proposed } from '../src/form/proposal.js';
	import type { KindsHost } from '../src/kinds/context.js';
	import { provide_representations } from '../src/record/context.js';
	import RecordProposal from '../src/record/RecordProposal.svelte';

	let {
		fuselage,
		catalog,
		proposal,
		body,
		on_form
	}: {
		fuselage: ViewFuselage;
		catalog: NonNullable<KindsHost['catalog']>;
		proposal: Proposed;
		body: 'generated' | 'representation';
		on_form: (form: FormState) => void;
	} = $props();
	onDestroy(mount_edge(ManagedRuntime.make(Layer.empty)));
	const ctx: UiContext = {
		ui: {
			get fuselage() {
				return fuselage;
			},
			kinds: {
				get catalog() {
					return catalog;
				},
				query: (request) => fuselage.query(request)
			}
		}
	};
	if (untrack(() => body === 'representation'))
		provide_representations({ jobs: () => import('./record-proposal-representation.svelte') });
</script>

<RecordProposal {ctx} {proposal} {on_form} />
