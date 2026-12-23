<!--
@component
The questions of an agent's report, beside it: a form while the card waits for the answers, then what was asked. It
answers in words, one numbered paragraph a question.
-->
<script lang="ts">
	import { Badge, Button, Input, Textarea } from '@norbital-ai/ui';
	import type { ReportQuestion } from '../../protocol/bulletin.ts';

	let {
		id,
		questions,
		active,
		busy,
		onSubmit,
		t
	}: {
		id: string;
		questions: readonly ReportQuestion[];
		active: boolean;
		busy: boolean;
		onSubmit: (answer: string) => void;
		t: (key: string) => string;
	} = $props();

	/** `other`: they answer in their own words, `text`. */
	type Draft = {
		readonly picked: readonly string[];
		readonly other: boolean;
		readonly text: string;
	};
	const BLANK: Draft = { picked: [], other: false, text: '' };
	let drafts = $state.raw<{ readonly [index: number]: Draft }>({});
	const draftOf = (index: number) => drafts[index] ?? BLANK;
	const patch = (index: number, next: Partial<Draft>) => {
		drafts = { ...drafts, [index]: { ...draftOf(index), ...next } };
	};

	const answers = $derived(
		questions.map(({ kind }, index) => {
			const { picked, other, text } = draftOf(index);
			const own = kind === 'text' || other ? text.trim() : '';
			return [...picked, ...(own === '' ? [] : [own])].join(', ');
		})
	);
	const off = $derived(busy || answers.length === 0 || answers.includes(''));

	const submit = (event: SubmitEvent) => {
		event.preventDefault();
		if (off) return;
		onSubmit(
			questions.length === 1
				? answers.join('')
				: questions
						.map(({ prompt }, index) => `${index + 1}. ${prompt}\n${answers[index]}`)
						.join('\n\n')
		);
	};
</script>

{#snippet choice(index: number, single: boolean, option: string)}
	{@const { picked } = draftOf(index)}
	{@const checked = picked.includes(option)}
	<label
		class="flex cursor-pointer items-start gap-2.5 rounded-md border border-border bg-background/80 px-2.5 py-1.5 text-xs transition-colors hover:bg-muted/50 has-[:checked]:border-brand/50 has-[:checked]:bg-brand-muted/50 has-[:checked]:text-brand-text"
	>
		<input
			type={single ? 'radio' : 'checkbox'}
			name={single ? `q-${id}-${index}` : undefined}
			value={option}
			{checked}
			class="mt-0.5 accent-brand"
			onchange={() =>
				patch(
					index,
					single
						? { picked: [option], other: false }
						: { picked: checked ? picked.filter((one) => one !== option) : [...picked, option] }
				)}
		/>
		<span class="min-w-0 whitespace-pre-wrap break-words">{option}</span>
	</label>
{/snippet}

{#snippet otherwise(index: number, single: boolean, placeholder: string)}
	{@const { other, text } = draftOf(index)}
	<label
		class="flex cursor-pointer items-start gap-2.5 rounded-md border border-border bg-background/80 px-2.5 py-1.5 text-xs transition-colors hover:bg-muted/50 has-[:checked]:border-brand/50 has-[:checked]:bg-brand-muted/50"
	>
		<input
			type={single ? 'radio' : 'checkbox'}
			name={single ? `q-${id}-${index}` : undefined}
			checked={other}
			class="mt-1 accent-brand"
			onchange={(event) =>
				patch(
					index,
					single
						? { picked: [], other: true }
						: event.currentTarget.checked
							? { other: true }
							: { other: false, text: '' }
				)}
		/>
		<div class="flex min-w-0 flex-1 flex-col gap-1">
			<span>{t('Other')}</span>
			{#if other}
				<Input
					value={text}
					{placeholder}
					class="h-7 text-xs"
					oninput={(event) => patch(index, { text: event.currentTarget.value })}
				/>
			{/if}
		</div>
	</label>
{/snippet}

{#if active}
	<form class="mt-2 flex flex-col gap-3 border-t border-border/70 pt-2.5" onsubmit={submit}>
		{#each questions as { prompt, kind, options = [], allow_other, placeholder }, index (index)}
			{@const single = kind === 'single'}
			<fieldset disabled={busy} class="flex min-w-0 flex-col gap-1.5">
				<legend
					class="mb-1 flex flex-wrap items-baseline gap-1.5 text-xs font-medium text-foreground"
				>
					{#if questions.length > 1}
						<span class="tabular-nums text-muted-foreground">{index + 1}.</span>
					{/if}
					<span class="whitespace-pre-wrap break-words">{prompt}</span>
					{#if kind === 'multiple'}
						<span class="font-normal text-muted-foreground">({t('Select all that apply')})</span>
					{/if}
				</legend>
				{#if kind === 'text'}
					<Textarea
						value={draftOf(index).text}
						rows={2}
						placeholder={placeholder ?? t('Your answer…')}
						class="min-h-14 text-xs"
						oninput={(event) => patch(index, { text: event.currentTarget.value })}
					/>
				{:else}
					{#each options as option, at (at)}
						{@render choice(index, single, option)}
					{/each}
					{#if allow_other !== false}
						{@render otherwise(index, single, placeholder ?? t('Write your own answer…'))}
					{/if}
				{/if}
			</fieldset>
		{/each}
		<div class="flex items-center justify-end gap-2 pt-0.5">
			<Button type="submit" class="h-7 px-3 text-xs" disabled={off}>{t('Answer & resume')}</Button>
		</div>
	</form>
{:else}
	<ol class="mt-2 flex flex-col gap-2 border-t border-border/70 pt-2">
		{#each questions as { prompt, options = [] }, index (index)}
			<li class="flex flex-col gap-1 text-xs">
				<span class="font-medium text-foreground">
					{#if questions.length > 1}
						<span class="mr-1 tabular-nums text-muted-foreground">{index + 1}.</span>
					{/if}
					{prompt}
				</span>
				{#if options.length > 0}
					<div class="flex flex-wrap gap-1">
						{#each options as option, at (at)}
							<Badge variant="outline">{option}</Badge>
						{/each}
					</div>
				{/if}
			</li>
		{/each}
	</ol>
{/if}
