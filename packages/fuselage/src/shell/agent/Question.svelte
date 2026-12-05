<script lang="ts">
	import { Effect } from 'effect';
	import { watch } from '@norbital-ai/ui/behaviors';
	import { fork } from '@norbital-ai/ui/effect';
	import { Button, Icon, Textarea } from '@norbital-ai/ui';
	import { Scroll } from '@norbital-ai/ui/layout';
	import type { AgentQuestion } from '../../protocol/schema.ts';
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
	let selected = $state<string | null>(null);
	let custom = $state('');
	let submission = $state<
		| { readonly kind: 'idle' }
		| { readonly kind: 'submitting' }
		| { readonly kind: 'accepted' }
		| { readonly kind: 'failed'; readonly message: string }
	>({ kind: 'idle' });
	const busy = $derived(submission.kind === 'submitting');
	const answer = $derived(custom.trim() || selected || '');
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
				<p id="question-{id}" class="text-sm font-medium whitespace-pre-wrap wrap-anywhere">{question.question}</p>
				<fieldset disabled={busy} class="mt-3 grid min-w-0 gap-1.5" aria-labelledby="question-{id}">
					{#each question.options as option, index (option)}
						<label class="flex cursor-pointer items-start gap-2.5 rounded-lg border border-border bg-card/70 px-3 py-2 text-xs transition-colors hover:bg-muted/50 has-[:checked]:border-brand/45 has-[:checked]:bg-brand-muted/50 has-[:checked]:text-brand-text has-[:focus-visible]:ring-2 has-[:focus-visible]:ring-ring/50">
							<input type="radio" name="answer-{id}" value={option} checked={selected === option && custom === ''} class="mt-0.5 accent-brand" onchange={() => { selected = option; custom = ''; }} />
							<span class="shrink-0 text-muted-foreground tabular-nums">{index + 1}.</span>
							<span class="min-w-0 whitespace-pre-wrap wrap-anywhere">{option}</span>
						</label>
					{/each}
					<label for="answer-{id}" class="mt-1 text-xs text-muted-foreground">{t(question.options.length > 0 ? 'Or write your own answer' : 'Your answer')}</label>
					<Textarea id="answer-{id}" bind:value={custom} oninput={() => { selected = null; }} class="min-h-16 text-sm" />
				</fieldset>
			</Scroll>
			<div class="flex shrink-0 items-center gap-2 pt-3">
				<Button type="submit" class="h-7 px-3 text-xs" disabled={busy || answer === ''}>{t(busy ? 'Sending…' : 'Send answer')}</Button>
				<span class="text-xs text-muted-foreground" role="status">{t('Waiting for your answer')}</span>
			</div>
			{#if submission.kind === 'failed'}<p class="mt-2 shrink-0 text-xs text-destructive" role="alert">{submission.message}</p>{/if}
		</form>
	{:else}
		<Scroll name={t('Question details')} axis="both" fade={false} class="min-h-0 flex-initial overflow-y-auto overscroll-contain pr-1" data-question-details>
			<p id="question-{id}" class="text-sm font-medium whitespace-pre-wrap wrap-anywhere">{question.question}</p>
			{#if !response && question.options.length > 0}
				<ol class="mt-2.5 list-decimal space-y-1 pl-5 text-xs text-muted-foreground">{#each question.options as option (option)}<li class="whitespace-pre-wrap wrap-anywhere">{option}</li>{/each}</ol>
			{/if}
		</Scroll>
		<p class="mt-2.5 shrink-0 text-xs text-muted-foreground" data-question-answer>{t(response ? 'Answered' : pending ? 'Waiting for an answer' : 'Continued in conversation')}</p>
	{/if}
</section>
