<script lang="ts">
	import { Combobox, Input } from '@norbital-ai/ui';
	import { Grid, Stack } from '@norbital-ai/ui/layout';
	import type { ImportStartInput, ProviderChoice } from '@norbital-ai/host-api';
	import { importDate } from './import-start.ts';
	import { sayOf } from './setup.ts';
	import SecretInput from '../SecretInput.svelte';

	let {
		provider,
		value,
		on_change,
		heading = true,
		busy = false,
		t,
		locale
	}: {
		provider: ProviderChoice;
		value: ImportStartInput;
		on_change: (value: ImportStartInput) => void;
		/** When nested inside a `<Field label="Import start">`, set `false` to avoid repeating the label. */
		heading?: boolean;
		busy?: boolean;
		t: (key: string) => string;
		locale?: string | undefined;
	} = $props();
	const uid = $props.id();
	const say = $derived(sayOf(t, locale));
	const timeZone = $derived(
		value.kind === 'now' || value.kind === 'since'
			? value.zone
			: Intl.DateTimeFormat().resolvedOptions().timeZone
	);
	function choose(kind: string | null): void {
		if (kind === 'all') on_change({ kind });
		else if (kind === 'now') on_change({ kind, zone: timeZone });
		else if (kind === 'since') {
			let date = new Date().toISOString().slice(0, 10);
			try {
				date = importDate(new Date().toISOString(), timeZone);
			} catch {
				// fuselage-check:allow empty-catch -- invalid or partial IANA timeZone falls back to UTC date until valid
			}
			on_change({ kind, date: value.kind === 'since' ? value.date : date, zone: timeZone });
		}
	}
	function native(name: string, content: string): void {
		if (value.kind === 'native')
			on_change({ ...value, values: { ...value.values, [name]: content } });
	}
</script>

{#if provider.import_start !== undefined}
	<fieldset class="flex min-w-0 flex-col gap-3" disabled={busy} data-import-start>
		{#if heading}
			<legend class="mb-2 text-sm font-medium">{t('Import start')}</legend>
		{/if}
		{#if provider.import_start.kind === 'timestamp'}
			<Stack gap="sm">
				<Combobox
					aria-label={t('Import start')}
					disabled={busy}
					value={value.kind}
					on_change={choose}
					options={[
						{ value: 'now', label: t('From now') },
						{ value: 'since', label: t('Since a chosen date') },
						{ value: 'all', label: t('All available history') }
					]}
				/>
				{#if value.kind === 'since' || value.kind === 'now'}
					<Grid minimum="compact" gap="sm">
						{#if value.kind === 'since'}
							<label class="flex flex-col gap-1 text-sm">
								<span class="text-label">{t('Start date')}</span>
								<Input
									type="date"
									name="import-start-date"
									required
									value={value.date}
									oninput={(event) =>
										value.kind === 'since' &&
										on_change({ ...value, date: event.currentTarget.value })}
								/>
							</label>
						{/if}
						<label class="flex flex-col gap-1 text-sm">
							<span class="text-label">{t('Time zone')}</span>
							<Input
								name="import-start-zone"
								required
								value={timeZone}
								oninput={(event) =>
									(value.kind === 'since' || value.kind === 'now') &&
									on_change({ ...value, zone: event.currentTarget.value })}
							/>
						</label>
					</Grid>
					<p class="text-meta">
						{value.kind === 'since'
							? t('Changes apply to future imports starting at midnight in this time zone.')
							: t('Changes apply to future imports starting from when you save.')}
					</p>
				{/if}
			</Stack>
		{:else if value.kind === 'native'}
			<Grid minimum="compact" gap="sm">
				{#each provider.import_start.fields as field (field.name)}
					{#if field.secret === true && field.options === undefined}
						{@const fieldId = `${uid}-${field.name}`}
						<div class="flex flex-col gap-1 text-sm">
							<label for={fieldId} class="text-label">{say(field.label)}</label>
							<SecretInput
								id={fieldId}
								name={field.name}
								autocomplete="off"
								required={field.optional !== true}
								disabled={busy}
								value={value.values[field.name] ?? ''}
								oninput={(event) => native(field.name, event.currentTarget.value)}
								{t}
							/>
							{#if field.hint !== undefined}<span class="text-meta">{say(field.hint)}</span>{/if}
						</div>
					{:else}
						<label class="flex flex-col gap-1 text-sm">
							<span class="text-label">{say(field.label)}</span>
							{#if field.options !== undefined}
								<Combobox
									disabled={busy}
									aria-label={say(field.label)}
									value={value.values[field.name] ?? field.options[0]?.value ?? null}
									on_change={(selected) => selected !== null && native(field.name, selected)}
									options={field.options.map((option) => ({
										value: option.value,
										label: say(option.label)
									}))}
								/>
							{:else}
								<Input
									name={field.name}
									type="text"
									required={field.optional !== true}
									value={value.values[field.name] ?? ''}
									oninput={(event) => native(field.name, event.currentTarget.value)}
								/>
							{/if}
							{#if field.hint !== undefined}<span class="text-meta">{say(field.hint)}</span>{/if}
						</label>
					{/if}
				{/each}
			</Grid>
		{/if}
	</fieldset>
{/if}
