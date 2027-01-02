<!--
	The work between two messages, folded to one line: what is being done now, or how long it took. It opens to its steps;
	an approval it waits on and the files it made stay outside the fold, the pictures it looked at small on its line.
-->
<script lang="ts">
	import { Duration } from 'effect';
	import { Icon } from '@norbital-ai/ui';
	import type { Attachment } from 'svelte/attachments';
	import type { SvelteSet } from 'svelte/reactivity';
	import type { AgentRow } from '../../protocol/wire.ts';
	import Attachments from './Attachments.svelte';
	import type { Chat } from './chat.svelte.ts';
	import Chevron from './Chevron.svelte';
	import Shimmer from './Shimmer.svelte';
	import type { SidePanel } from './side-panel.svelte.ts';
	import { doingOf, failedVerbs, stepping } from './steps.ts';
	import Steps from './Steps.svelte';
	import StudioApproval from './StudioApproval.svelte';
	import { LIVE_DOT } from './view.ts';

	let {
		chat,
		side,
		id,
		steps,
		latest,
		outside,
		asking,
		opened,
		measure
	}: {
		chat: Chat;
		side: SidePanel;
		id: string;
		steps: readonly AgentRow[];
		/** Nothing follows it. */
		latest: boolean;
		/** The model no longer reads any of it. */
		outside: boolean;
		/** The steps that carry an approval's card: the first that asked for each. */
		asking: ReadonlySet<string>;
		opened: SvelteSet<string>;
		measure: Attachment<HTMLElement>;
	} = $props();
	const { ctx, t } = $derived(chat.props);

	const working = $derived(chat.open.status === 'running' && (latest || steps.some(stepping)));
	/** Its first step's start to its last step's end (a call's `ms`), in whole seconds, as `4m 22s`. */
	const took = $derived.by(() => {
		const from = steps[0]?.at,
			last = steps.at(-1);
		if (from === undefined || last?.at === undefined) return '';
		const ms = Date.parse(last.at) + (last.tool?.ms ?? 0) - Date.parse(from);
		const { days, hours, minutes, seconds } = Duration.parts(
			Duration.seconds(Math.max(1, Math.round(ms / 1000)))
		);
		return new Intl.DurationFormat(chat.props.fuselage.locale, { style: 'narrow' }).format({
			days,
			hours,
			minutes,
			seconds
		});
	});
	// its reasoning opens with the steps but is no step of its own
	const calls = $derived(steps.filter((step) => step.tool !== undefined).length);
	const failures = $derived(failedVerbs(steps));
	const failed = $derived(
		`${failures.length} ${t(failures.length === 1 ? 'step failed' : 'steps failed')}: ${failures.map(t).join(', ')}`
	);
	const files = $derived(steps.flatMap((step) => step.files ?? []));
	const made = $derived(files.filter((file) => file.seen === undefined));
	const seen = $derived(files.filter((file) => file.seen));
	const open = $derived(opened.has(id));
</script>

<li
	{@attach measure}
	data-role="steps"
	data-outside-context={outside || undefined}
	data-failed={failures.length > 0 || undefined}
>
	<details
		class="min-w-0 w-full"
		{open}
		ontoggle={(event) => (event.currentTarget.open ? opened.add(id) : opened.delete(id))}
	>
		<summary
			class="inline-flex min-h-7 w-fit max-w-full pointer-coarse:min-h-9 cursor-pointer list-none items-center gap-1.5 rounded-md -ml-1 px-1 py-0.5 text-left text-xs text-muted-foreground transition-colors hover:bg-muted/50 hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none [&::-webkit-details-marker]:hidden"
			data-working={working || undefined}
		>
			{#if working}
				<span class={LIVE_DOT}></span>
				<Shimmer class="min-w-0 truncate font-medium">{doingOf(steps, t)}</Shimmer>
			{:else}
				<span class="shrink-0 font-medium tabular-nums">{t('Worked for')} {took}</span>
			{/if}
			{#if calls > 0}
				<span class="shrink-0 opacity-70 tabular-nums">
					· {`${calls} ${t(calls === 1 ? 'step' : 'steps')}`}
				</span>
			{/if}
			{#if failures.length > 0}<span
					class="inline-flex min-w-0 items-center gap-1 rounded bg-destructive/10 px-1.5 py-0 text-[11px] font-medium text-destructive"
					aria-label={failed}
					title={failed}
					data-failed-steps
				>
					<Icon name="lucide:circle-alert" class="size-3 shrink-0" /><span class="truncate">
						{failures.length}
						{t('failed')}
					</span>
				</span>{/if}
			<Chevron class="size-3 opacity-60" />
			<!-- open, each picture is on its own step's line -->
			{#if !open && seen.length > 0}<Attachments
					files={seen}
					file_href={chat.file_href}
					{t}
					look="thumbnail"
				/>{/if}
		</summary>
		{#if open}<Steps
				{ctx}
				{steps}
				{t}
				{working}
				file_href={chat.file_href}
				{opened}
				on_open_subagent={(agent) => side.open_agent(agent)}
			/>{/if}
	</details>
	{#each steps.filter((step) => asking.has(step.id)) as step (step.id)}
		<!-- a live change the host holds for the person: at the call that asked for it -->
		<div class="my-2">
			{#key step.tool?.approval}<StudioApproval
					api={chat.props.api}
					studio={side.studio.view}
					{step}
					{t}
					zone={chat.props.zone}
				/>{/key}
		</div>
	{/each}
	{#if made.length > 0}<Attachments files={made} file_href={chat.file_href} {t} />{/if}
</li>
