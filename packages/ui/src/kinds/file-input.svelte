<!--
@component
A `file` field's input, the height of a text input: "Add file(s)" when empty, else the files as chips (each opening its
preview, Download and Remove) and a "+" while there is room. Uploads go through the host first (accept and size checked;
the limits are the trigger's hint); files dropped anywhere on the field upload too.
-->
<script lang="ts" module>
	import type { UiContext } from '../client/contract.js';
	import { Array as Arr } from 'effect';
	import type { Value, KindOf } from './kind.js';

	/** A `file` field: bytes go to the host first (`fuselage.upload`, accept and max checked before), the draft holds refs. */
	export type FileInputProps = {
		/** The page context (`ctx`), passed whole. */
		ctx: UiContext;
		/** The `file` kind: its accept list and max size; `many` allows up to 20 files. */
		kind: KindOf<'file'>;
		/** The uploaded file ref, or a list of refs when `many`. */
		value: Value;
		/** Called with the next ref(s) once an upload finishes or a file is removed. */
		on_change(next: Value): void;
		/** Standalone request forms keep submit disabled while bytes are uploading. */
		on_pending_change?(pending: boolean): void;
		/** The field name the upload is checked against. */
		name: string;
		/** The id on the trigger, for `<label for>`; an enclosing `FieldControl` supplies one. */
		id?: string;
		/** Blocks uploads and removal. */
		disabled?: boolean;
		/** Marks the field invalid. */
		invalid?: boolean;
		/** Camera capture hint forwarded to `<input type="file">` on mobile (`'user'` front, `'environment'` rear). */
		capture?: 'user' | 'environment';
	};
</script>

<script lang="ts">
	import Icon from '../primitives/icon/iconify.svelte';
	import { Effect, FiberSet } from 'effect';
	import { create_file_dropzone, watch } from '../behaviors/index.js';
	import { attach, fork } from '../effect/index.js';
	import { claimFieldControl, cn, ui_text } from '../primitives/utils.js';
	import { use_form } from '../form/form-state.svelte.js';
	import FileList, { type PendingFile } from './file-list.svelte';
	import { fileProblem, isFile, MAX_FILES, type FileRef } from './kind.js';

	let {
		ctx,
		kind,
		value,
		on_change,
		on_pending_change,
		name,
		id = claimFieldControl(),
		disabled = false,
		invalid = false,
		capture
	}: FileInputProps = $props();
	const host = $derived(ctx.ui.kinds);
	// the upload target is `<model>.<field>`, or `<automation>.$input.<input>` in a start form; a submit of the
	// enclosing form waits for it
	const form = use_form();
	const target = $derived(
		form?.spec.target.of === 'model'
			? `${form.spec.target.model}.${name}`
			: form?.spec.target.of === 'automation'
				? `${form.spec.target.automation}.$input.${name}`
				: name
	);
	const t = ui_text();
	const refs = $derived(((v) => (Arr.isArray(v) ? v : [v]).filter(isFile))(value));
	const max = $derived(kind.many ? MAX_FILES : 1);
	let pending = $state<PendingFile[]>([]);
	let problems = $state<string[]>([]);
	watch(
		() => pending.some((file) => file.error === undefined),
		(busy) => on_pending_change?.(busy)
	);
	let seq = 0;
	const can = $derived(host.upload !== undefined && !disabled);
	const room = $derived(max - refs.length - pending.filter((p) => p.error === undefined).length);

	let uploads: FiberSet.FiberSet | undefined;
	const lifetime = attach(() =>
		Effect.gen(function* () {
			uploads = yield* FiberSet.make();
			yield* Effect.addFinalizer(() =>
				Effect.sync(() => {
					uploads = undefined;
				})
			);
			yield* Effect.never;
		})
	);
	const upload = (p: PendingFile): Effect.Effect<FileRef | null> =>
		Effect.suspend(() => {
			const send = host.upload;
			if (send === undefined) return Effect.succeed(null);
			return send(p.file, target).pipe(
				Effect.tap(() =>
					Effect.sync(() => {
						pending = pending.filter((x) => x.key !== p.key);
					})
				),
				Effect.catch((error) =>
					Effect.sync(() => {
						pending = pending.map((x) =>
							x.key === p.key
								? { ...x, error: error instanceof Error ? error.message : t('uploadFailed') }
								: x
						);
						return null;
					})
				)
			);
		});
	const add = (files: readonly File[]) =>
		Effect.gen(function* () {
			const take = files.slice(0, Math.max(room, 0));
			problems = take
				.map((file) => fileProblem(kind, file, t))
				.filter((problem): problem is string => problem !== null);
			const batch = take
				.filter((file) => fileProblem(kind, file, t) === null)
				.map((file) => ({ key: seq++, file }));
			pending = [...pending, ...batch];
			const done = (yield* Effect.forEach(batch, upload, { concurrency: 'unbounded' })).filter(
				(ref): ref is FileRef => ref !== null
			);
			const first = done[0];
			if (first !== undefined) on_change(kind.many ? [...refs, ...done] : first);
		});
	const retry = (p: PendingFile) =>
		Effect.gen(function* () {
			pending = pending.map((x) => (x.key === p.key ? { key: x.key, file: x.file } : x));
			const ref = yield* upload(p);
			if (ref !== null) on_change(kind.many ? [...refs, ref] : ref);
		});
	const launch = (work: Effect.Effect<void>) => {
		if (uploads !== undefined) fork(FiberSet.run(uploads, form?.track(work) ?? work));
	};
	const start = (files: readonly File[]) => {
		if (files.length > 0) launch(add(files));
	};
	const dropzone = create_file_dropzone({
		disabled: () => !can || room <= 0,
		on_files: ({ accepted }) => start(accepted)
	});
	const remove = (ref: FileRef) =>
		on_change(kind.many ? refs.filter((r) => r.id !== ref.id) : null);
	const size = $derived(kind.max.replace('iB', 'B'));
	const typeNames: Record<string, string> = {
		'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet': 'XLSX',
		'application/vnd.openxmlformats-officedocument.wordprocessingml.document': 'DOCX'
	};
	const types = $derived(
		kind.accept.includes('*/*')
			? ''
			: kind.accept
					.map(
						(a) =>
							typeNames[a] ??
							a
								.replace(/^[^/]+\/(?!\*)/, '')
								.replace('/*', '')
								.toUpperCase()
					)
					.join(', ')
	);
	const hintId = $props.id();
	const label = $derived(kind.many ? t('addFiles') : t('addFile'));
	const hint = $derived(
		[
			kind.many ? t('upToFiles').replace('{n}', String(MAX_FILES)) : '',
			kind.many ? t('sizeEach').replace('{size}', size) : size,
			types
		]
			.filter(Boolean)
			.join(' · ')
	);
</script>

<div class="grid min-w-0 gap-1" {@attach lifetime}>
	<div
		{@attach dropzone.zone}
		class={cn(
			'flex min-h-8 min-w-0 flex-wrap items-center gap-1 rounded-control border border-border-control bg-surface-input px-1 py-px transition-colors pointer-coarse:min-h-9',
			dropzone.dragging && 'border-brand bg-brand-muted/30',
			invalid && 'border-destructive',
			disabled && 'opacity-50'
		)}
		data-file-field
		data-over={dropzone.dragging || undefined}
		role="group"
	>
		<FileList
			{ctx}
			{refs}
			{pending}
			on_remove={can ? remove : undefined}
			on_retry={can ? (p) => launch(retry(p)) : undefined}
			on_dismiss={(p) => (pending = pending.filter((x) => x.key !== p.key))}
			{disabled}
		>
			{#if can && room > 0}
				{@const empty = refs.length + pending.length === 0}
				<label
					for={id}
					class={cn(
						'hit-expand inline-flex cursor-pointer items-center gap-1.5 rounded-sm text-sm text-muted-foreground hover:bg-muted hover:text-foreground active:bg-muted focus-within:ring-2 focus-within:ring-ring/50',
						empty ? 'h-7 px-2' : 'size-7 justify-center'
					)}
					title={hint}
					data-file-add
				>
					<Icon icon={empty ? 'lucide:upload' : 'lucide:plus'} class="size-4 shrink-0" />
					<span class={empty ? undefined : 'sr-only'}>{label}</span>
					<span id={hintId} class="sr-only">{hint}</span>
					<input
						{@attach dropzone.input}
						{id}
						type="file"
						class="sr-only"
						accept={kind.accept.join(',')}
						multiple={kind.many}
						{capture}
						aria-describedby={hint ? hintId : undefined}
						onchange={(e) => {
							start([...(e.currentTarget.files ?? [])]);
							e.currentTarget.value = '';
						}}
					/>
				</label>
			{:else if refs.length + pending.length === 0}
				<span class="px-2 text-sm text-muted-foreground">{t('none')}</span>
			{/if}
		</FileList>
	</div>
	{#each problems as p (p)}<p class="text-xs text-destructive">{p}</p>{/each}
</div>
