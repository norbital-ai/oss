<!--
	Structured MCQ (`single`), MRQ (`multiple`), and free-text (`text`) questionnaire for Norbius
	`question` reports inside an Improvement sheet. Interactive while the thread awaits an answer;
	read-only summary once answered or resumed.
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
		onSubmit: (formattedAnswer: string) => void;
		t: (key: string) => string;
	} = $props();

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

	const answerFor = (item: ReportQuestion, index: number): string => {
		const d = draftOf(index);
		if (item.kind === 'text') return d.text.trim();
		if (item.kind === 'single') {
			if (d.otherChecked) return d.text.trim();
			return d.single ?? '';
		}
		const chosen = [...d.multiple];
		const custom = d.otherChecked ? d.text.trim() : '';
		if (custom !== '') chosen.push(custom);
		return chosen.join(', ');
	};

	const allAnswered = $derived(
		questions.length > 0 && questions.every((item, index) => answerFor(item, index) !== '')
	);

	function submit(event: SubmitEvent) {
		event.preventDefault();
		if (!active || busy || !allAnswered) return;
		const only = questions.length === 1 ? questions[0] : undefined;
		const formatted = only
			? answerFor(only, 0)
			: questions
					.map((item, index) => `${index + 1}. ${item.prompt}\n${answerFor(item, index)}`)
					.join('\n\n');
		onSubmit(formatted);
	}
</script>

{#if active}
	<form class="mt-2 flex flex-col gap-3 border-t border-border/70 pt-2.5" onsubmit={submit}>
		{#each questions as item, index (`${id}-${index}`)}
			{@const d = draftOf(index)}
			{@const options = item.options ?? []}
			{@const allowOther = item.allow_other !== false}
			<fieldset disabled={busy} class="flex min-w-0 flex-col gap-1.5">
				<legend
					class="mb-1 flex flex-wrap items-baseline gap-1.5 text-xs font-medium text-foreground"
				>
					{#if questions.length > 1}
						<span class="tabular-nums text-muted-foreground">{index + 1}.</span>
					{/if}
					<span class="whitespace-pre-wrap break-words">{item.prompt}</span>
					{#if item.kind === 'multiple'}
						<span class="font-normal text-muted-foreground">({t('Select all that apply')})</span>
					{/if}
				</legend>
				{#if item.kind === 'single'}
					{#each options as option, optIndex (`${index}-${optIndex}-${option}`)}
						<label
							class="flex cursor-pointer items-start gap-2.5 rounded-md border border-border bg-background/80 px-2.5 py-1.5 text-xs transition-colors hover:bg-muted/50 has-[:checked]:border-brand/50 has-[:checked]:bg-brand-muted/50 has-[:checked]:text-brand-text"
						>
							<input
								type="radio"
								name="q-{id}-{index}"
								value={option}
								checked={!d.otherChecked && d.single === option}
								class="mt-0.5 accent-brand"
								onchange={() => patch(index, { single: option, otherChecked: false })}
							/>
							<span class="min-w-0 whitespace-pre-wrap break-words">{option}</span>
						</label>
					{/each}
					{#if allowOther}
						<label
							class="flex cursor-pointer items-start gap-2.5 rounded-md border border-border bg-background/80 px-2.5 py-1.5 text-xs transition-colors hover:bg-muted/50 has-[:checked]:border-brand/50 has-[:checked]:bg-brand-muted/50"
						>
							<input
								type="radio"
								name="q-{id}-{index}"
								value="__other__"
								checked={d.otherChecked}
								class="mt-1 accent-brand"
								onchange={() => patch(index, { single: null, otherChecked: true })}
							/>
							<div class="flex min-w-0 flex-1 flex-col gap-1">
								<span>{t('Other')}</span>
								{#if d.otherChecked}
									<Input
										value={d.text}
										placeholder={item.placeholder ?? t('Write your own answer…')}
										class="h-7 text-xs"
										oninput={(e) =>
											patch(index, {
												text: e.currentTarget.value,
												otherChecked: true,
												single: null
											})}
									/>
								{/if}
							</div>
						</label>
					{/if}
				{:else if item.kind === 'multiple'}
					{#each options as option, optIndex (`${index}-${optIndex}-${option}`)}
						{@const checked = d.multiple.includes(option)}
						<label
							class="flex cursor-pointer items-start gap-2.5 rounded-md border border-border bg-background/80 px-2.5 py-1.5 text-xs transition-colors hover:bg-muted/50 has-[:checked]:border-brand/50 has-[:checked]:bg-brand-muted/50 has-[:checked]:text-brand-text"
						>
							<input
								type="checkbox"
								value={option}
								{checked}
								class="mt-0.5 accent-brand"
								onchange={() =>
									patch(index, {
										multiple: checked
											? d.multiple.filter((v) => v !== option)
											: [...d.multiple, option]
									})}
							/>
							<span class="min-w-0 whitespace-pre-wrap break-words">{option}</span>
						</label>
					{/each}
					{#if allowOther}
						<label
							class="flex cursor-pointer items-start gap-2.5 rounded-md border border-border bg-background/80 px-2.5 py-1.5 text-xs transition-colors hover:bg-muted/50 has-[:checked]:border-brand/50 has-[:checked]:bg-brand-muted/50"
						>
							<input
								type="checkbox"
								checked={d.otherChecked}
								class="mt-1 accent-brand"
								onchange={(e) =>
									patch(index, {
										otherChecked: e.currentTarget.checked,
										...(e.currentTarget.checked ? {} : { text: '' })
									})}
							/>
							<div class="flex min-w-0 flex-1 flex-col gap-1">
								<span>{t('Other')}</span>
								{#if d.otherChecked}
									<Input
										value={d.text}
										placeholder={item.placeholder ?? t('Write your own answer…')}
										class="h-7 text-xs"
										oninput={(e) =>
											patch(index, { text: e.currentTarget.value, otherChecked: true })}
									/>
								{/if}
							</div>
						</label>
					{/if}
				{:else}
					<Textarea
						value={d.text}
						rows={2}
						placeholder={item.placeholder ?? t('Your answer…')}
						class="min-h-14 text-xs"
						oninput={(e) => patch(index, { text: e.currentTarget.value })}
					/>
				{/if}
			</fieldset>
		{/each}
		<div class="flex items-center justify-end gap-2 pt-0.5">
			<Button type="submit" class="h-7 px-3 text-xs" disabled={busy || !allAnswered}>
				{t('Answer & resume')}
			</Button>
		</div>
	</form>
{:else}
	<ol class="mt-2 flex flex-col gap-2 border-t border-border/70 pt-2">
		{#each questions as item, index (`${id}-ro-${index}`)}
			<li class="flex flex-col gap-1 text-xs">
				<span class="font-medium text-foreground">
					{#if questions.length > 1}
						<span class="mr-1 tabular-nums text-muted-foreground">{index + 1}.</span>
					{/if}
					{item.prompt}
				</span>
				{#if item.options && item.options.length > 0}
					<div class="flex flex-wrap gap-1">
						{#each item.options as opt (opt)}
							<Badge variant="outline">{opt}</Badge>
						{/each}
					</div>
				{/if}
			</li>
		{/each}
	</ol>
{/if}
