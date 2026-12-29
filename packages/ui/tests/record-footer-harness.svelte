<script lang="ts" module>
	import type { UiContext } from '../src/client/contract.js';
	import type { Outcome, ViewFuselage } from '../src/client/contract.js';
	import type { KindsHost } from '../src/kinds/context.js';
	import type { RecordCreate } from '../src/record/RecordShell.svelte';

	export type FooterFixtureOptions = {
		readonly representation: 'generated' | 'raw' | 'decorated';
		readonly independent_form: boolean;
		readonly form_actions: boolean;
		readonly lock: string | undefined;
		readonly auto_save: boolean | number | undefined;
		readonly custom_header: boolean;
		readonly create: RecordCreate | false | undefined;
		on_native_action(): void;
		on_form_action(): void;
	};
	export type RecordFooterHarnessProps = {
		fuselage: ViewFuselage;
		catalog: NonNullable<KindsHost['catalog']>;
		layout?: 'sheet' | 'page';
		representation?: FooterFixtureOptions['representation'];
		mode?: 'view' | 'edit' | 'create';
		id?: string;
		independent_form?: boolean;
		form_actions?: boolean;
		lock?: string;
		auto_save?: boolean | number;
		custom_header?: boolean;
		create?: RecordCreate | false;
		on_native_action?: () => void;
		on_form_action?: () => void;
		on_done?: (outcome: Outcome) => void;
		on_close?: () => void;
	};
</script>

<script lang="ts">
	import { Layer, ManagedRuntime } from 'effect';
	import { onDestroy, setContext, untrack } from 'svelte';
	import { mount_edge } from '../src/effect/index.js';
	import { provide_representations } from '../src/record/context.js';
	import RecordShell from '../src/record/RecordShell.svelte';
	import Sheet from '../src/primitives/sheet/sheet.svelte';

	let {
		fuselage,
		catalog,
		layout = 'sheet',
		representation = 'decorated',
		mode = 'view',
		id = 'j1',
		independent_form = false,
		form_actions = false,
		lock,
		auto_save,
		custom_header = false,
		create,
		on_native_action,
		on_form_action,
		on_done,
		on_close
	}: RecordFooterHarnessProps = $props();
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
	setContext<FooterFixtureOptions>('test.record.footer', {
		get representation() {
			return representation;
		},
		get independent_form() {
			return independent_form;
		},
		get form_actions() {
			return form_actions;
		},
		get lock() {
			return lock;
		},
		get auto_save() {
			return auto_save;
		},
		get custom_header() {
			return custom_header;
		},
		get create() {
			return create;
		},
		on_native_action: () => on_native_action?.(),
		on_form_action: () => on_form_action?.()
	});
	// Exercise the actual registered representation branch, rather than passing children to the outer shell.
	if (untrack(() => representation !== 'generated'))
		provide_representations({ jobs: () => import('./record-footer-representation.svelte') });
</script>

{#snippet record()}
	<RecordShell {ctx} of="jobs" id={mode === 'create' ? undefined : id} {mode} {lock} {on_done} />
{/snippet}

{#if layout === 'sheet'}
	<Sheet
		open
		on_open_change={(open) => {
			if (!open) on_close?.();
		}}>{@render record()}</Sheet
	>
{:else}
	<div style="height:100dvh;min-height:0" data-footer-page>{@render record()}</div>
{/if}
