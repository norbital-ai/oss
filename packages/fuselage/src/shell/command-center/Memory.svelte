<!--
	The command center's Memory tab: an administrator manages workspace or member notes inside a standard
	integrated table, with the owner picker shown only when member notes exist and a compact upkeep toggle.
-->
<script lang="ts">
	import { Effect } from 'effect';
	import { Checkbox, Combobox, EmptyState, type UiContext } from '@norbital-ai/ui';
	import { fork, observe_once } from '@norbital-ai/ui/effect';
	import type { ShellApi } from '../api-types.ts';
	import Notes from '../agent/Memory.svelte';

	let {
		ctx,
		api,
		t,
		locale,
		selected_owner = undefined,
		on_owner
	}: {
		ctx?: UiContext | undefined;
		api: {
			readonly agent: Pick<
				ShellApi['agent'],
				| 'memory_owners'
				| 'memory_of'
				| 'memory_upkeep'
				| 'set_memory_upkeep'
				| 'save_memory'
				| 'restore_memory'
				| 'forget_memory'
			>;
		};
		t: (key: string) => string;
		locale: string;
		selected_owner?: string | undefined;
		on_owner?: (owner: string) => void;
	} = $props();

	/** The picker's value for the workspace's own notes; a member's is their id. */
	const WORKSPACE = 'workspace';
	const owners = observe_once(() => api.agent.memory_owners());
	const upkeep = observe_once(() => api.agent.memory_upkeep());
	let localPicked = $state(WORKSPACE);
	const picked = $derived(selected_owner ?? localPicked);
	let switching = $state<
		| { readonly kind: 'idle' }
		| { readonly kind: 'saving' }
		| { readonly kind: 'failed'; readonly message: string }
	>({
		kind: 'idle'
	});
	const options = $derived(
		(owners.current?.owners ?? [{ id: null, name: null, notes: 0, current: 0 }]).map((one) => ({
			value: one.id ?? WORKSPACE,
			label: one.id === null ? t('Workspace') : (one.name ?? t('A member')),
			suffix: String(one.notes),
			...(one.id === null ? {} : { group: t('Members') })
		}))
	);
	/** Only show the owner switcher when there are member scopes beyond Workspace. */
	const multipleOwners = $derived(options.length > 1);
	/** The owner shown: the one picked while they still keep notes, else the workspace. */
	const owner = $derived(options.some((option) => option.value === picked) ? picked : WORKSPACE);
	const day = $derived(
		new Intl.DateTimeFormat(locale, { dateStyle: 'medium', timeStyle: 'short' })
	);
	const turn = (on: boolean) => {
		switching = { kind: 'saving' };
		fork(
			api.agent.set_memory_upkeep(on).pipe(
				Effect.andThen(upkeep.refetch()),
				Effect.match({
					onSuccess: () => (switching = { kind: 'idle' }),
					onFailure: (error) => (switching = { kind: 'failed', message: error.message })
				})
			)
		);
	};
</script>

{#snippet ownerPicker()}
	{#if multipleOwners}
		<Combobox
			class="w-48"
			searchable={options.length > 8}
			aria-label={t('Whose notes')}
			{options}
			value={owner}
			on_change={(next) => {
				if (next !== null) {
					localPicked = next;
					on_owner?.(next);
				}
			}}
		/>
	{/if}
{/snippet}

{#snippet upkeepControl()}
	{#if upkeep.current !== undefined}
		{@const state = upkeep.current}
		<label
			class="inline-flex h-8 shrink-0 cursor-pointer items-center gap-1.5 rounded-sm border border-border bg-card px-2.5 text-xs font-medium text-foreground transition-colors hover:bg-surface-hover"
			title={t(
				'After notes change, Norbius merges duplicates, notes what each is about, and retires notes that are superseded or no longer relevant. Nothing is deleted.'
			)}
			data-memory-upkeep
		>
			<Checkbox
				checked={state.on}
				disabled={switching.kind === 'saving'}
				on_checked_change={(next) => turn(next)}
			/>
			<span>{t('Tidy memory')}</span>
		</label>
	{/if}
{/snippet}

{#snippet upkeepStrip()}
	{#if upkeep.error}
		<p
			role="alert"
			class="shrink-0 border-b border-border bg-tone-destructive-bg px-2.5 py-1 text-xs text-tone-destructive-text"
		>
			{upkeep.error.message}
		</p>
	{:else if switching.kind === 'failed'}
		<p
			role="alert"
			class="shrink-0 border-b border-border bg-tone-destructive-bg px-2.5 py-1 text-xs text-tone-destructive-text"
		>
			{switching.message}
		</p>
	{:else if upkeep.current !== undefined}
		{@const state = upkeep.current}
		<div
			class="flex shrink-0 flex-wrap items-center justify-between gap-2 border-b border-border bg-muted/20 px-2.5 py-1 text-micro text-muted-foreground"
		>
			<span class="tabular-nums" data-memory-last>
				{state.last === null
					? t('Not tidied yet.')
					: t(
							'Last tidied {at}: {merged} merged, {superseded} superseded, {obsolete} no longer relevant.'
						)
							.replace('{at}', day.format(new Date(state.last.at)))
							.replace('{merged}', String(state.last.merged))
							.replace('{superseded}', String(state.last.superseded))
							.replace('{obsolete}', String(state.last.obsolete))}
			</span>
		</div>
	{/if}
{/snippet}

<div class="flex h-full min-h-0 flex-1 flex-col" data-memory-center>
	{#if owners.error}
		<EmptyState
			tone="danger"
			icon="inbox"
			title={t('The memory could not be read.')}
			hint={owners.error.message}
		/>
	{:else}
		{#key owner}
			<Notes
				{ctx}
				api={{ agent: api.agent }}
				load={() => api.agent.memory_of(owner === WORKSPACE ? null : owner)}
				create={owner === WORKSPACE ? 'workspace' : null}
				about={owner === WORKSPACE
					? 'Norbius reads these in every staff member’s chats: your terms, customers’ habits, how things are done here.'
					: 'Norbius reads these only in this member’s chats. What you change here is in the audit trail under your name.'}
				controls={multipleOwners ? ownerPicker : undefined}
				trailing={upkeep.current !== undefined ? upkeepControl : undefined}
				strip={upkeep.current !== undefined ||
				upkeep.error !== undefined ||
				switching.kind === 'failed'
					? upkeepStrip
					: undefined}
				on_change={() => fork(owners.refetch())}
				{locale}
				{t}
			/>
		{/key}
	{/if}
</div>
