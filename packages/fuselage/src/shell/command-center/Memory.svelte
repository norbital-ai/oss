<!--
	The command center's Memory tab: an administrator picks whose notes to manage, the workspace's or a member's, and
	changes, restores or removes any of them; each change is in the audit trail under their name. Above the list, the switch
	for the upkeep pass that tidies the memory after it changes, and what its last pass did.
-->
<script lang="ts">
	import { Effect } from 'effect';
	import { Checkbox, Combobox, EmptyState } from '@norbital-ai/ui';
	import { fork, observe_once } from '@norbital-ai/ui/effect';
	import type { ShellApi } from '../api-types.ts';
	import Notes from '../agent/Memory.svelte';

	let {
		api,
		t,
		locale,
		selected_owner = undefined,
		on_owner
	}: {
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
	let switching = $state<{ readonly kind: 'idle' } | { readonly kind: 'saving' } | { readonly kind: 'failed'; readonly message: string }>({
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
	/** The owner shown: the one picked while they still keep notes, else the workspace. */
	const owner = $derived(options.some((option) => option.value === picked) ? picked : WORKSPACE);
	const day = $derived(new Intl.DateTimeFormat(locale, { dateStyle: 'medium', timeStyle: 'short' }));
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

<div class="flex h-full min-h-0 flex-1 flex-col gap-3" data-memory-center>
	<div class="flex flex-wrap items-start gap-x-6 gap-y-3">
		<Combobox
			class="w-full max-w-xs"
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
		{#if upkeep.current !== undefined}
			{@const state = upkeep.current}
			<label class="flex min-w-0 grow basis-64 items-start gap-2 text-sm" data-memory-upkeep>
				<Checkbox
					class="mt-0.5"
					checked={state.on}
					disabled={switching.kind === 'saving'}
					on_checked_change={(next) => turn(next)}
				/>
				<span class="min-w-0">
					<span class="block font-medium">{t('Tidy memory')}</span>
					<span class="text-meta block">
						{t(
							'After notes change, Norbius merges duplicates, notes what each is about, and retires notes that are superseded or no longer relevant. Nothing is deleted.'
						)}
					</span>
					<span class="text-meta block tabular-nums" data-memory-last>
						{state.last === null
							? t('Not tidied yet.')
							: t('Last tidied {at}: {merged} merged, {superseded} superseded, {obsolete} no longer relevant.')
									.replace('{at}', day.format(new Date(state.last.at)))
									.replace('{merged}', String(state.last.merged))
									.replace('{superseded}', String(state.last.superseded))
									.replace('{obsolete}', String(state.last.obsolete))}
					</span>
					{#if switching.kind === 'failed'}
						<span role="alert" class="block text-destructive">{switching.message}</span>
					{/if}
				</span>
			</label>
		{:else if upkeep.error}
			<p role="alert" class="text-sm text-destructive">{upkeep.error.message}</p>
		{/if}
	</div>
	{#if owners.error}
		<EmptyState tone="danger" icon="inbox" title={t('The memory could not be read.')} hint={owners.error.message} />
	{:else}
		{#key owner}
			<Notes
				api={{ agent: api.agent }}
				load={() => api.agent.memory_of(owner === WORKSPACE ? null : owner)}
				create={owner === WORKSPACE ? 'workspace' : null}
				about={owner === WORKSPACE
					? 'Norbius reads these in every staff member’s chats: your terms, customers’ habits, how things are done here.'
					: 'Norbius reads these only in this member’s chats. What you change here is in the audit trail under your name.'}
				on_change={() => fork(owners.refetch())}
				{locale}
				{t}
			/>
		{/key}
	{/if}
</div>
