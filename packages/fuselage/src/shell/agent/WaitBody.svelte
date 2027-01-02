<!-- An opened `wait` step: the job that settled, the ones still going, and what the wait said about them. -->
<script lang="ts">
	import { isJsonObject } from '@norbital-ai/store';
	import { Icon } from '@norbital-ai/ui';
	import { humanise } from '../i18n.ts';
	import { object_of, objects_of, text_of, type JsonObject } from './json.ts';

	let { answer, t }: { answer: JsonObject; t: (key: string) => string } = $props();

	const settled = $derived(isJsonObject(answer['settled']) ? answer['settled'] : null);
	const going = $derived([...objects_of(answer['running']), ...objects_of(answer['pending'])]);
	const running = $derived(typeof answer['running'] === 'number' ? answer['running'] : 0);
	const nameOf = (job: JsonObject) => {
		const name = text_of(job['automation']) || text_of(job['tool']) || text_of(job['name']);
		return name === '' ? text_of(job['id']).slice(0, 8) || t('Background task') : humanise(name);
	};
	const errorOf = (job: JsonObject | null) =>
		text_of(job?.['error']) || text_of(object_of(job?.['error'])['message']);
</script>

{#snippet line(job: JsonObject, state: 'going' | 'done' | 'failed')}
	{@const id = text_of(job['id'])}
	<Icon
		name={state === 'going'
			? 'lucide:clock'
			: state === 'failed'
				? 'lucide:circle-alert'
				: 'lucide:check'}
		class="size-3.5 shrink-0 {state === 'failed' ? 'text-destructive' : 'text-muted-foreground'}"
	/>
	<span
		class="min-w-0 truncate font-medium {state === 'failed'
			? 'text-destructive'
			: 'text-foreground'}"
	>
		{nameOf(job)}
	</span>
	<span
		class="shrink-0 rounded px-1.5 py-0 font-mono text-tiny {state === 'failed'
			? 'bg-destructive/10 text-destructive'
			: 'bg-muted text-muted-foreground'}"
	>
		{t(text_of(job['status']) || (state === 'going' ? 'running' : 'done'))}
	</span>
	{#if state === 'going' && text_of(job['cause']) !== ''}
		<span class="shrink-0 text-muted-foreground/75">{t(text_of(job['cause']))}</span>
	{/if}
	{#if id !== ''}
		<span class="ml-auto shrink-0 font-mono text-tiny text-muted-foreground/70" title={id}>
			{id.slice(0, 8)}
		</span>
	{/if}
{/snippet}

<div class="grid min-w-0 grid-cols-1 gap-1 py-0.5 text-micro" data-tool-view="wait">
	{#if settled !== null}
		{@const error = errorOf(settled)}
		<div class="flex min-w-0 items-center gap-2 py-0.5" data-wait-settled>
			{@render line(settled, settled['status'] === 'failed' || error !== '' ? 'failed' : 'done')}
		</div>
		{#if error !== ''}<p class="min-w-0 break-words pl-5.5 text-destructive">{error}</p>{/if}
	{/if}
	{#if going.length > 0}
		<ul class="grid min-w-0 gap-1" data-wait-running>
			{#each going as job, at (text_of(job['id']) || at)}
				<li class="flex min-w-0 items-center gap-2 py-0.5">{@render line(job, 'going')}</li>
			{/each}
		</ul>
	{/if}
	{#if text_of(answer['report']) !== '' || running > 0}
		<p class="text-muted-foreground" data-wait-subagent>
			{answer['report'] === 'arrived' ? t('Report arrived') : `${running} ${t('running')}`}
		</p>
	{/if}
	{#if text_of(answer['error']) !== ''}
		<p class="min-w-0 break-words text-destructive">{text_of(answer['error'])}</p>
	{/if}
	{#if text_of(answer['note']) !== ''}
		<p class="min-w-0 break-words text-muted-foreground">{text_of(answer['note'])}</p>
	{/if}
</div>
