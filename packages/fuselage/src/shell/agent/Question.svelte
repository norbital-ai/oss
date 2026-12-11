<script lang="ts">
	import { Effect } from 'effect';
	import { watch } from '@norbital-ai/ui/behaviors';
	import { fork } from '@norbital-ai/ui/effect';
	import { Badge, Button, Icon, Input, Textarea } from '@norbital-ai/ui';
	import { Scroll } from '@norbital-ai/ui/layout';
	import type { AgentQuestion, AgentQuestionItem } from '../../protocol/schema.ts';
	import type { ShellApi } from '../api-types.ts';

	let { api, conversation, id, question, answered, active, pending, t }: {
		api: ShellApi;
		conversation: string;
		id: string;
		question: AgentQuestion;
		answered: boolean;
		active: boolean;
		pending: boolean;
		t: (key: string) => string;
	} = $props();

	const items = $derived<readonly AgentQuestionItem[]>(
		question.items && question.items.length > 0
			? question.items
			: [
					{
						prompt: question.question,
						kind:
							question.options.length > 0
								? question.multiple === true
									? 'multiple'
									: 'single'
								: 'text',
						...(question.options.length > 0 ? { options: question.options } : {})
					}
				]
	);

	const showHeader = $derived(
		question.question.trim() !== '' &&
			(items.length > 1 || question.question.trim() !== items[0]?.prompt.trim())
	);

	type AnswerDraft = {
		single: string | null;
		multiple: readonly string[];
		otherChecked: boolean;
		text: string;
	};

	const emptyDraft = (): AnswerDraft => ({
		single: null,
		multiple: [],
		otherChecked: false,
		text: ''
	});

	let drafts = $state<Record<number, AnswerDraft>>({});
	const draftOf = (index: number): AnswerDraft => drafts[index] ?? emptyDraft();
	const patch = (index: number, next: Partial<AnswerDraft>) => {
		drafts = { ...drafts, [index]: { ...draftOf(index), ...next } };
	};

	const answerFor = (item: AgentQuestionItem, index: number): string => {
		const d = draftOf(index);
		if (item.kind === 'text') return d.text.trim();
		if (item.kind === 'single') {
			return d.otherChecked ? d.text.trim() : (d.single ?? '');
		}
		const chosen = [...d.multiple];
		const custom = d.otherChecked ? d.text.trim() : '';
		if (custom !== '') chosen.push(custom);
		return chosen.join(', ');
	};

	let submission = $state<
		| { readonly kind: 'idle' }
		| { readonly kind: 'submitting' }
		| { readonly kind: 'accepted' }
		| { readonly kind: 'failed'; readonly message: string }
	>({ kind: 'idle' });
	const busy = $derived(submission.kind === 'submitting');
	const allAnswered = $derived(
		items.length > 0 && items.every((item, index) => answerFor(item, index) !== '')
	);
	const answer = $derived.by(() => {
		if (!allAnswered) return '';
		const only = items.length === 1 ? items[0] : undefined;
		return only
			? answerFor(only, 0)
			: items.map((item, index) => `${index + 1}. ${item.prompt}\n${answerFor(item, index)}`).join('\n\n');
	});
	const response = $derived(answered || submission.kind === 'accepted');
	watch(() => active, (waiting) => { if (waiting) submission = { kind: 'idle' }; });
	const submit = () => Effect.suspend(() => {
		if (!active || submission.kind === 'submitting' || response || answer === '') return Effect.void;
		const text = answer;
		submission = { kind: 'submitting' };
		return api.agent.post(conversation, text, true, [], undefined, undefined, id).pipe(
			Effect.match({
				onFailure: (error) => { submission = { kind: 'failed', message: error.message }; },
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
			Effect.ensuring(Effect.sync(() => {
				if (submission.kind === 'submitting') submission = { kind: 'idle' };
			}))
		);
	});
</script>

<section class="flex min-h-0 flex-col overflow-hidden rounded-xl border border-border bg-popover p-3.5 shadow-xs" style="max-height: min(32rem, 60dvh)" data-question={id} aria-labelledby="question-{id}">
	<div class="mb-2.5 flex shrink-0 items-center gap-2 text-xs font-medium">
		<Icon
			name={response ? 'lucide:check' : 'lucide:message-circle-question'}
			class="size-3.5 shrink-0 {response ? 'text-success' : 'text-brand-text'}"
		/>
		<span>{t('Your input')}</span>
	</div>
	{#if active && !response}
		<form class="flex min-h-0 flex-col" onsubmit={(event) => { event.preventDefault(); fork(submit()); }}>
			<Scroll name={t('Question details')} axis="both" fade={false} class="min-h-0 flex-initial overflow-y-auto overscroll-contain pr-1" data-question-details>
				{#if showHeader}
					<p id="question-{id}" class="mb-3 text-sm font-medium whitespace-pre-wrap wrap-anywhere">{question.question}</p>
				{/if}
				<div class="grid min-w-0 gap-3.5">
					{#each items as item, itemIndex (`${id}-${itemIndex}`)}
						{@const d = draftOf(itemIndex)}
						{@const options = item.options ?? []}
						{@const allowOther = item.allow_other !== false}
						<fieldset disabled={busy} class="grid min-w-0 gap-1.5" aria-labelledby={!showHeader && itemIndex === 0 ? `question-${id}` : undefined}>
							<legend id={!showHeader && itemIndex === 0 ? `question-${id}` : undefined} class="mb-1 flex flex-wrap items-baseline gap-1.5 text-sm font-medium whitespace-pre-wrap wrap-anywhere">
								{#if items.length > 1}
									<span class="shrink-0 text-xs text-muted-foreground tabular-nums">{itemIndex + 1}.</span>
								{/if}
								<span>{item.prompt}</span>
								{#if item.kind === 'multiple'}
									<span class="text-xs font-normal text-muted-foreground">({t('Select all that apply')})</span>
								{/if}
							</legend>
							{#if item.kind === 'single'}
								{#each options as option, index (`${itemIndex}-${index}-${option}`)}
									<label class="flex cursor-pointer items-start gap-2.5 rounded-lg border border-border bg-card/70 px-3 py-2 text-xs transition-colors hover:bg-muted/50 has-[:checked]:border-brand/45 has-[:checked]:bg-brand-muted/50 has-[:checked]:text-brand-text has-[:focus-visible]:ring-2 has-[:focus-visible]:ring-ring/50">
										<input
											type="radio"
											name="answer-{id}-{itemIndex}"
											value={option}
											checked={!d.otherChecked && d.single === option}
											class="mt-0.5 accent-brand"
											onchange={() => patch(itemIndex, { single: option, otherChecked: false })}
										/>
										<span class="shrink-0 text-muted-foreground tabular-nums">{index + 1}.</span>
										<span class="min-w-0 whitespace-pre-wrap wrap-anywhere">{option}</span>
									</label>
								{/each}
								{#if allowOther}
									<label class="flex cursor-pointer items-start gap-2.5 rounded-lg border border-border bg-card/70 px-3 py-2 text-xs transition-colors hover:bg-muted/50 has-[:checked]:border-brand/45 has-[:checked]:bg-brand-muted/50 has-[:focus-visible]:ring-2 has-[:focus-visible]:ring-ring/50">
										<input
											type="radio"
											name="answer-{id}-{itemIndex}"
											value="__other__"
											checked={d.otherChecked}
											class="mt-1 accent-brand"
											onchange={() => patch(itemIndex, { single: null, otherChecked: true })}
										/>
										<div class="flex min-w-0 flex-1 flex-col gap-1.5">
											<span>{t('Other')}</span>
											{#if d.otherChecked}
												<Input
													id="answer-{id}-{itemIndex}"
													value={d.text}
													placeholder={item.placeholder ?? t('Or write your own answer')}
													class="h-7 text-xs"
													oninput={(e) => patch(itemIndex, { text: e.currentTarget.value, single: null, otherChecked: true })}
												/>
											{/if}
										</div>
									</label>
								{/if}
							{:else if item.kind === 'multiple'}
								{#each options as option, index (`${itemIndex}-${index}-${option}`)}
									{@const checked = d.multiple.includes(option)}
									<label class="flex cursor-pointer items-start gap-2.5 rounded-lg border border-border bg-card/70 px-3 py-2 text-xs transition-colors hover:bg-muted/50 has-[:checked]:border-brand/45 has-[:checked]:bg-brand-muted/50 has-[:checked]:text-brand-text has-[:focus-visible]:ring-2 has-[:focus-visible]:ring-ring/50">
										<input
											type="checkbox"
											value={option}
											{checked}
											class="mt-0.5 accent-brand"
											onchange={() =>
												patch(itemIndex, {
													multiple: checked
														? d.multiple.filter((v) => v !== option)
														: [...d.multiple, option]
												})}
										/>
										<span class="shrink-0 text-muted-foreground tabular-nums">{index + 1}.</span>
										<span class="min-w-0 whitespace-pre-wrap wrap-anywhere">{option}</span>
									</label>
								{/each}
								{#if allowOther}
									<label class="flex cursor-pointer items-start gap-2.5 rounded-lg border border-border bg-card/70 px-3 py-2 text-xs transition-colors hover:bg-muted/50 has-[:checked]:border-brand/45 has-[:checked]:bg-brand-muted/50 has-[:focus-visible]:ring-2 has-[:focus-visible]:ring-ring/50">
										<input
											type="checkbox"
											checked={d.otherChecked}
											class="mt-1 accent-brand"
											onchange={(e) =>
												patch(itemIndex, {
													otherChecked: e.currentTarget.checked,
													...(e.currentTarget.checked ? {} : { text: '' })
												})}
										/>
										<div class="flex min-w-0 flex-1 flex-col gap-1.5">
											<span>{t('Other')}</span>
											{#if d.otherChecked}
												<Input
													id="answer-{id}-{itemIndex}"
													value={d.text}
													placeholder={item.placeholder ?? t('Or write your own answer')}
													class="h-7 text-xs"
													oninput={(e) => patch(itemIndex, { text: e.currentTarget.value, otherChecked: true })}
												/>
											{/if}
										</div>
									</label>
								{/if}
							{:else}
								<Textarea
									id="answer-{id}-{itemIndex}"
									value={d.text}
									placeholder={item.placeholder ?? t('Your answer')}
									oninput={(e) => patch(itemIndex, { text: e.currentTarget.value })}
									class="min-h-16 text-sm"
								/>
							{/if}
						</fieldset>
					{/each}
				</div>
			</Scroll>
			<div class="flex shrink-0 items-center gap-2 pt-3">
				<Button type="submit" class="h-7 px-3 text-xs" disabled={busy || answer === ''}>{t(busy ? 'Sending…' : 'Send answer')}</Button>
				<span class="text-xs text-muted-foreground" role="status">{t('Waiting for your answer')}</span>
			</div>
			{#if submission.kind === 'failed'}<p class="mt-2 shrink-0 text-xs text-destructive" role="alert">{submission.message}</p>{/if}
		</form>
	{:else}
		<Scroll name={t('Question details')} axis="both" fade={false} class="min-h-0 flex-initial overflow-y-auto overscroll-contain pr-1" data-question-details>
			{#if showHeader}
				<p id="question-{id}" class="text-sm font-medium whitespace-pre-wrap wrap-anywhere">{question.question}</p>
			{/if}
			{#if items.length > 1}
				<ol class="mt-2 grid gap-2">
					{#each items as item, idx (`${id}-ro-${idx}`)}
						<li class="grid gap-1 text-xs">
							<span class="font-medium text-foreground">{idx + 1}. {item.prompt}</span>
							{#if !response && item.options && item.options.length > 0}
								<div class="flex flex-wrap gap-1">
									{#each item.options as opt (opt)}
										<Badge variant="outline">{opt}</Badge>
									{/each}
								</div>
							{/if}
						</li>
					{/each}
				</ol>
			{:else}
				<p id="question-{id}" class="text-sm font-medium whitespace-pre-wrap wrap-anywhere">{question.question}</p>
				{#if !response && question.options.length > 0}
					<ol class="mt-2.5 list-decimal space-y-1 pl-5 text-xs text-muted-foreground">{#each question.options as option (option)}<li class="whitespace-pre-wrap wrap-anywhere">{option}</li>{/each}</ol>
				{/if}
			{/if}
		</Scroll>
		<p class="mt-2.5 shrink-0 text-xs text-muted-foreground" data-question-answer>{t(response ? 'Answered' : pending ? 'Waiting for an answer' : 'Continued in conversation')}</p>
	{/if}
</section>
