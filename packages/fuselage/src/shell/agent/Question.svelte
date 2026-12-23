<!--
	What a stopped turn asks its person: one card of questions answered in place. Another message in the chat answers it as
	well; the card then only shows what was asked.
-->
<script lang="ts">
	import { Effect } from 'effect';
	import { watch } from '@norbital-ai/ui/behaviors';
	import { fork } from '@norbital-ai/ui/effect';
	import { Badge, Button, Icon, Input, Textarea } from '@norbital-ai/ui';
	import { Scroll } from '@norbital-ai/ui/layout';
	import type { Snippet } from 'svelte';
	import type { AgentQuestion, AgentQuestionItem } from '../../protocol/schema.ts';
	import type { ShellApi } from '../api-types.ts';

	let {
		api,
		conversation,
		id,
		question,
		answered,
		active,
		pending,
		t
	}: {
		api: ShellApi;
		conversation: string;
		id: string;
		question: AgentQuestion;
		answered: boolean;
		active: boolean;
		pending: boolean;
		t: (key: string) => string;
	} = $props();

	const items = $derived(question.items);
	/** The first question may stand in the heading's place, and is then said once. */
	const headed = $derived(!['', items[0].prompt.trim()].includes(question.question.trim()));

	/** `text` is the whole answer to a text question, or the person's own choice while `other` is picked. */
	type Draft = {
		readonly chosen: readonly string[];
		readonly other: boolean;
		readonly text: string;
	};
	const UNANSWERED: Draft = { chosen: [], other: false, text: '' };
	let drafts = $state.raw<Readonly<Record<number, Draft>>>({});
	const draft_of = (index: number): Draft => drafts[index] ?? UNANSWERED;
	const patch = (index: number, next: Partial<Draft>) => {
		drafts = { ...drafts, [index]: { ...draft_of(index), ...next } };
	};
	const choose = (index: number, { kind }: AgentQuestionItem, option: string) => {
		const { chosen } = draft_of(index);
		if (kind === 'single') patch(index, { chosen: [option], other: false });
		else if (chosen.includes(option)) patch(index, { chosen: chosen.filter((one) => one !== option) });
		else patch(index, { chosen: [...chosen, option] });
	};
	const choose_other = (index: number, { kind }: AgentQuestionItem, other: boolean) =>
		patch(index, {
			other,
			...(kind === 'single' ? { chosen: [] } : {}),
			...(other ? {} : { text: '' })
		});

	/** Empty while the question still wants an answer. */
	const answer_to = ({ kind }: AgentQuestionItem, index: number): string => {
		const { chosen, other, text } = draft_of(index),
			own = text.trim();
		if (kind === 'text' || (other && (kind === 'single' || own === ''))) return own;
		if (kind === 'single') return chosen[0] ?? '';
		const all = other ? [...chosen, own] : chosen;
		// The message protocol carries text. A JSON array keeps punctuation inside each choice.
		return all.length === 0 ? '' : JSON.stringify(all);
	};
	const answers = $derived(items.map(answer_to));
	const answer = $derived.by(() => {
		if (answers.includes('')) return '';
		if (items.length === 1) return answers[0] ?? '';
		return items
			.map((item, index) => `${index + 1}. ${item.prompt}\n${answers[index]}`)
			.join('\n\n');
	});

	let submission = $state.raw<
		| { readonly kind: 'idle' }
		| { readonly kind: 'submitting' }
		| { readonly kind: 'accepted' }
		| { readonly kind: 'failed'; readonly message: string }
	>({ kind: 'idle' });
	const busy = $derived(submission.kind === 'submitting');
	const response = $derived(answered || submission.kind === 'accepted');
	watch(
		() => active,
		(waiting) => {
			if (waiting) submission = { kind: 'idle' };
		}
	);
	const submit = Effect.fnUntraced(function* () {
		if (!active || busy || response || answer === '') return;
		submission = { kind: 'submitting' };
		yield* api.agent.post(conversation, answer, true, [], undefined, undefined, id).pipe(
			Effect.match({
				onFailure: ({ message }) => {
					submission = { kind: 'failed', message };
				},
				onSuccess: (outcome) => {
					submission =
						outcome.kind === 'committed'
							? { kind: 'accepted' }
							: {
									kind: 'failed',
									message: outcome.kind === 'refused' ? outcome.message : t('The request failed.')
								};
				}
			}),
			Effect.ensuring(
				Effect.sync(() => {
					if (submission.kind === 'submitting') submission = { kind: 'idle' };
				})
			)
		);
	});

	const CHOICE =
		'flex cursor-pointer items-start gap-2.5 rounded-lg border border-border bg-card/70 px-3 py-2 text-xs transition-colors hover:bg-muted/50 has-[:checked]:border-brand/45 has-[:checked]:bg-brand-muted/50 has-[:focus-visible]:ring-2 has-[:focus-visible]:ring-ring/50';
</script>

{#snippet asked(item: AgentQuestionItem, index: number)}
	{@const { chosen, other, text } = draft_of(index)}
	{@const type = item.kind === 'single' ? 'radio' : 'checkbox'}
	{@const name = item.kind === 'single' ? `answer-${id}-${index}` : undefined}
	{@const heads = !headed && index === 0}
	<fieldset
		disabled={busy}
		class="grid min-w-0 gap-1.5"
		aria-labelledby={heads ? `question-${id}` : undefined}
	>
		<legend
			id={heads ? `question-${id}` : undefined}
			class="mb-1 text-sm font-medium whitespace-pre-wrap wrap-anywhere"
		>
			{#if items.length > 1}
				<span class="mr-0.5 text-xs text-muted-foreground tabular-nums">{index + 1}.</span>
			{/if}
			<span>{item.prompt}</span>
			{#if item.kind === 'multiple'}
				<span class="text-xs font-normal text-muted-foreground"
					>({t('Select all that apply')})</span
				>
			{/if}
		</legend>
		{#if item.kind === 'text'}
			<Textarea
				id="answer-{id}-{index}"
				value={text}
				placeholder={item.placeholder ?? t('Your answer')}
				oninput={(event) => patch(index, { text: event.currentTarget.value })}
				class="min-h-16 text-sm"
			/>
		{:else}
			{#each item.options as option, i (`${i}-${option}`)}
				<label class="{CHOICE} has-[:checked]:text-brand-text">
					<input
						{type}
						{name}
						value={option}
						checked={chosen.includes(option)}
						class="mt-0.5 accent-brand"
						onchange={() => choose(index, item, option)}
					/>
					<span class="shrink-0 text-muted-foreground tabular-nums">{i + 1}.</span>
					<span class="min-w-0 whitespace-pre-wrap wrap-anywhere">{option}</span>
				</label>
			{/each}
			{#if item.allow_other !== false}
				<label class={CHOICE}>
					<input
						{type}
						{name}
						value="__other__"
						checked={other}
						class="mt-1 accent-brand"
						onchange={(event) => choose_other(index, item, event.currentTarget.checked)}
					/>
					<div class="flex min-w-0 flex-1 flex-col gap-1.5">
						<span>{t('Other')}</span>
						{#if other}
							<Input
								id="answer-{id}-{index}"
								value={text}
								placeholder={item.placeholder ?? t('Or write your own answer')}
								class="h-7 text-xs"
								oninput={(event) => patch(index, { text: event.currentTarget.value })}
							/>
						{/if}
					</div>
				</label>
			{/if}
		{/if}
	</fieldset>
{/snippet}

{#snippet region(content: Snippet)}
	<Scroll
		name={t('Question details')}
		axis="both"
		fade={false}
		class="min-h-0 flex-initial overflow-y-auto overscroll-contain pr-1"
		data-question-details
	>
		{@render content()}
	</Scroll>
{/snippet}

<section
	class="flex min-h-0 flex-col overflow-hidden rounded-xl border border-border bg-popover p-3.5 shadow-xs"
	style="max-height: min(32rem, 60dvh)"
	data-question={id}
	aria-labelledby="question-{id}"
>
	<div class="mb-2.5 flex shrink-0 items-center gap-2 text-xs font-medium">
		<Icon
			name={response ? 'lucide:check' : 'lucide:message-circle-question'}
			class="size-3.5 shrink-0 {response ? 'text-success' : 'text-brand-text'}"
		/>
		<span>{t('Your input')}</span>
	</div>
	{#if active && !response}
		<form
			class="flex min-h-0 flex-col"
			onsubmit={(event) => {
				event.preventDefault();
				fork(submit());
			}}
		>
			{#snippet form()}
				{#if headed}
					<p
						id="question-{id}"
						class="mb-3 text-sm font-medium whitespace-pre-wrap wrap-anywhere"
					>
						{question.question}
					</p>
				{/if}
				<div class="grid min-w-0 gap-3.5">
					{#each items as item, index (index)}{@render asked(item, index)}{/each}
				</div>
			{/snippet}
			{@render region(form)}
			<div class="flex shrink-0 items-center gap-2 pt-3">
				<Button type="submit" class="h-7 px-3 text-xs" disabled={busy || answer === ''}
					>{t(busy ? 'Sending…' : 'Send answer')}</Button
				>
				<span class="text-xs text-muted-foreground" role="status"
					>{items.length === 1
						? t('Waiting for your answer')
						: t('{n} of {total} answered')
								.replace('{n}', String(answers.filter((given) => given !== '').length))
								.replace('{total}', String(items.length))}</span
				>
			</div>
			{#if submission.kind === 'failed'}<p
					class="mt-2 shrink-0 text-xs text-destructive"
					role="alert"
				>
					{submission.message}
				</p>{/if}
		</form>
	{:else}
		{#snippet record()}
			{#if headed || items.length === 1}
				<p id="question-{id}" class="text-sm font-medium whitespace-pre-wrap wrap-anywhere">
					{question.question}
				</p>
			{/if}
			{#if items.length > 1}
				<ol class="mt-2 grid gap-2">
					{#each items as { prompt, options }, index (index)}
						<li class="grid gap-1 text-xs">
							<span
								id={!headed && index === 0 ? `question-${id}` : undefined}
								class="font-medium text-foreground">{index + 1}. {prompt}</span
							>
							{#if !response && options}
								<div class="flex flex-wrap gap-1">
									{#each options as option (option)}<Badge variant="outline">{option}</Badge>{/each}
								</div>
							{/if}
						</li>
					{/each}
				</ol>
			{:else if !response && items[0].options}
				<ol class="mt-2.5 list-decimal space-y-1 pl-5 text-xs text-muted-foreground">
					{#each items[0].options as option (option)}
						<li class="whitespace-pre-wrap wrap-anywhere">{option}</li>
					{/each}
				</ol>
			{/if}
		{/snippet}
		{@render region(record)}
		<p class="mt-2.5 shrink-0 text-xs text-muted-foreground" data-question-answer>
			{t(response ? 'Answered' : pending ? 'Waiting for an answer' : 'Continued in conversation')}
		</p>
	{/if}
</section>
