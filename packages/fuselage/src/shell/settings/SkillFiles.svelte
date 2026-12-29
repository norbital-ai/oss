<!-- @component A skill's files, folded under how many there are: each with its size and whether Norbius can run it, and,
when it replaces an installed one, what became of it. -->
<script lang="ts">
	import { Badge, format_file_size } from '@norbital-ai/ui';
	import type { ReviewedSkill, SkillFile } from '@norbital-ai/host-api';

	let {
		files,
		replaces = null,
		t
	}: {
		files: readonly SkillFile[];
		replaces?: ReviewedSkill['replaces'];
		t: (key: string) => string;
	} = $props();

	const change = (path: string) =>
		replaces?.added.includes(path) === true
			? 'Added'
			: replaces?.changed.includes(path) === true
				? 'Changed'
				: null;
	/** What changed comes first, then the rest as they are kept. */
	const rows = $derived(
		files
			.map((file) => ({ ...file, change: change(file.path) }))
			.toSorted((a, b) => Number(a.change === null) - Number(b.change === null))
	);
	const count = $derived(
		t('{count} files, {runs} that Norbius can run')
			.replace('{count}', String(files.length))
			.replace('{runs}', String(files.filter(({ runs }) => runs).length))
	);
</script>

<details class="min-w-0 text-sm" data-skill-files>
	<summary class="cursor-pointer text-meta">{count}</summary>
	<ul class="mt-2 max-h-80 divide-y overflow-auto">
		{#each rows as file (file.path)}
			<li
				class="flex min-w-0 flex-wrap items-center gap-x-3 gap-y-1 py-1.5"
				data-skill-file={file.path}
			>
				<span class="min-w-0 flex-1 basis-48 font-mono text-xs wrap-anywhere">{file.path}</span>
				{#if file.change !== null}<Badge>{t(file.change)}</Badge>{/if}
				<span class="text-meta tabular-nums">{format_file_size(file.bytes)}</span>
				<span class="text-meta">
					{file.runs ? t('Norbius can run it') : t('Norbius can read it, not run it')}
				</span>
			</li>
		{/each}
		{#each replaces?.removed ?? [] as path (path)}
			<li class="flex min-w-0 flex-wrap items-center gap-x-3 gap-y-1 py-1.5" data-skill-file={path}>
				<span class="min-w-0 flex-1 basis-48 font-mono text-xs line-through wrap-anywhere"
					>{path}</span
				>
				<Badge>{t('Removed')}</Badge>
			</li>
		{/each}
	</ul>
</details>
