<!-- @component The sheet that installs skills: where they are (a repository's address or a zip), what is there (a plugin
to pick, when it is a list of them), and what installing it brings, which nothing does before Install. -->
<script lang="ts" module>
	import type { SkillReview, SkillScope, SkillSource } from '@norbital-ai/host-api';

	type Marketplace = Extract<SkillReview, { kind: 'marketplace' }>;
	export type SkillsReview = Extract<SkillReview, { kind: 'skills' }>;
	export type InstallStep =
		| { readonly step: 'source' }
		| { readonly step: 'pick'; readonly source: SkillSource; readonly review: Marketplace }
		| { readonly step: 'review'; readonly source: SkillSource; readonly review: SkillsReview };
</script>

<script lang="ts">
	import { Effect } from 'effect';
	import { fork } from '@norbital-ai/ui/effect';
	import {
		Badge,
		Button,
		Combobox,
		Input,
		SegmentedControl,
		Sheet,
		Spinner,
		toast
	} from '@norbital-ai/ui';
	import { Stack } from '@norbital-ai/ui/layout';
	import type { ShellApi } from '../api-types.ts';
	import type { ShellFuselage } from '../runtime.ts';
	import { instanceMade } from '../integration/setup.ts';
	import SkillFiles from './SkillFiles.svelte';
	import { originText } from './skill-origin.ts';

	let {
		api,
		fuselage,
		t,
		scope = 'workspace',
		can_personal_mcp = false,
		actor_id = null,
		start,
		connected,
		on_installed,
		on_close
	}: {
		api: Pick<ShellApi, 'review_skills' | 'install_skills'>;
		fuselage: Pick<ShellFuselage, 'native_act'>;
		t: (key: string) => string;
		scope?: SkillScope;
		can_personal_mcp?: boolean;
		actor_id?: string | null;
		/** Where it opens: at the source, or at the review an update was found by. */
		start: InstallStep;
		/** The addresses of the scoped MCP servers already connected. */
		connected: ReadonlySet<string>;
		/** Re-reads what is installed; the sheet stays until it has. */
		on_installed: () => Effect.Effect<void>;
		on_close: () => void;
	} = $props();

	const uid = $props.id();
	/** What the host takes as one file. */
	const ZIP_MAX = 20 * 1024 * 1024;

	// svelte-ignore state_referenced_locally
	let at = $state.raw<InstallStep>(start);
	type Work =
		| { readonly status: 'idle' }
		| { readonly status: 'busy' }
		| { readonly status: 'failed'; readonly message: string };
	let work = $state.raw<Work>({ status: 'idle' });
	const busy = $derived(work.status === 'busy');

	let from = $state<'address' | 'zip'>('address');
	let address = $state({ repository: '', folder: '', ref: '' });
	let zip = $state.raw<File | null>(null);
	let picked = $state<string | null>(null);

	const attempt = <A,>(run: Effect.Effect<A, { readonly message: string }>) => {
		work = { status: 'busy' };
		fork(
			run.pipe(Effect.tap(() => Effect.sync(() => (work = { status: 'idle' })))),
			(error) => (work = { status: 'failed', message: error.message })
		);
	};
	const readZip = (file: File) =>
		file.size > ZIP_MAX
			? Effect.fail({ message: t('A zip added here is at most 20 MiB.') })
			: Effect.tryPromise({
					try: () =>
						new Promise<string>((resolve, reject) => {
							const reader = new FileReader();
							reader.onload = () => resolve(String(reader.result));
							reader.onerror = () => reject(reader.error);
							reader.readAsDataURL(file);
						}),
					catch: () => ({ message: t('The zip could not be read.') })
				}).pipe(
					Effect.map((url): SkillSource => ({
						kind: 'zip',
						name: file.name,
						base64: url.slice(url.indexOf(',') + 1)
					}))
				);
	const given = (): Effect.Effect<SkillSource, { readonly message: string }> => {
		if (from === 'zip')
			return zip === null ? Effect.fail({ message: t('Choose a zip.') }) : readZip(zip);
		const [repository, folder, ref] = [
			address.repository.trim(),
			address.folder.trim(),
			address.ref.trim()
		];
		return Effect.succeed({
			kind: 'git',
			repository,
			...(folder === '' ? {} : { folder }),
			...(ref === '' ? {} : { ref })
		});
	};
	const review = (source: SkillSource) =>
		api.review_skills(source, scope).pipe(
			Effect.tap((found) =>
				Effect.sync(() => {
					picked = null;
					at =
						found.kind === 'marketplace'
							? { step: 'pick', source, review: found }
							: { step: 'review', source, review: found };
				})
			)
		);
	const missing = (found: SkillsReview) => found.servers.filter(({ url }) => !connected.has(url));
	/** The skills first, then a connection for each server not here yet; a second try adds only what is still missing. */
	const install = Effect.fnUntraced(function* (source: SkillSource, found: SkillsReview) {
		const { origin, digest, plugin } = found;
		yield* api.install_skills(
			source.kind === 'zip'
				? { source, digest }
				: { source, digest, commit: origin.kind === 'git' ? origin.commit : '' },
			scope
		);
		const servers = missing(found);
		const canCreateServers =
			scope === 'workspace' || (scope === 'personal' && can_personal_mcp && actor_id !== null);
		if (servers.length > 0 && canCreateServers) {
			const outcome = yield* fuselage.native_act({
				'sys_integration.create': servers.map(({ name, url }) => ({
					integration: scope === 'workspace' ? 'mcp' : 'personal_mcp',
					name,
					owner: scope === 'workspace' ? null : actor_id,
					configuration: { url, ...(plugin === null ? {} : { plugin }) }
				}))
			});
			yield* instanceMade(outcome, t('The servers could not be added as connections.'));
		}
		yield* on_installed();
		toast.success(
			t('Installed'),
			servers.length === 0 || !canCreateServers
				? {}
				: { description: t('The new servers wait for their sign-in under Connections → MCP.') }
		);
		on_close();
	});
	/** What the skill's install changes, in a word. */
	const standing = ({ replaces }: SkillsReview['skills'][number]) =>
		replaces === null
			? 'New skill'
			: replaces.added.length + replaces.changed.length + replaces.removed.length === 0
				? 'No changes'
				: 'Replaces the installed one';
</script>

{#snippet foot()}
	<div class="ml-auto flex items-center gap-2">
		{#if at.step === 'source' || start.step !== 'source'}
			<Button variant="ghost" onclick={on_close}>{t('Cancel')}</Button>
		{:else}
			<Button
				variant="ghost"
				disabled={busy}
				onclick={() => {
					work = { status: 'idle' };
					at = { step: 'source' };
				}}>{t('Back')}</Button
			>
		{/if}
		{#if at.step === 'source'}
			<Button
				type="submit"
				form={`${uid}-source`}
				disabled={busy || (from === 'zip' ? zip === null : address.repository.trim() === '')}
			>
				{#if busy}<Spinner class="size-4" />{/if}{t('Review')}
			</Button>
		{:else if at.step === 'pick'}
			{@const { source } = at}
			<Button
				disabled={busy || picked === null}
				onclick={() => {
					if (picked !== null) attempt(review({ ...source, plugin: picked }));
				}}
			>
				{#if busy}<Spinner class="size-4" />{/if}{t('Review')}
			</Button>
		{:else}
			{@const { source, review: found } = at}
			<Button
				disabled={busy || found.skills.length + found.servers.length === 0}
				onclick={() => attempt(install(source, found))}
			>
				{#if busy}<Spinner class="size-4" />{/if}{t('Install')}
			</Button>
		{/if}
	</div>
{/snippet}

{#snippet leftOut(parts: readonly { readonly name: string; readonly why: string }[])}
	<ul class="divide-y text-sm">
		{#each parts as { name, why }, i (i)}
			<li class="flex min-w-0 flex-col gap-0.5 py-2" data-skill-skipped={name}>
				<span class="wrap-anywhere">{name}</span>
				<span class="text-meta">{t(why)}</span>
			</li>
		{/each}
	</ul>
{/snippet}

<Sheet
	open
	title={start.step === 'source' ? t('Add skill or plugin') : t('Update')}
	memory="settings-skill-install"
	on_open_change={(next) => {
		if (!next) on_close();
	}}
	footer={foot}
>
	<Stack gap="md" data-skill-install={at.step}>
		{#if at.step === 'source'}
			<p class="text-meta">
				{t(
					'A skill is a folder with a SKILL.md: how to do one kind of work. A plugin carries several. You see what it brings before anything is installed.'
				)}
			</p>
			<SegmentedControl
				label={t('Where it is')}
				options={[
					{ value: 'address', label: t('Web address') },
					{ value: 'zip', label: t('Zip file') }
				]}
				value={from}
				disabled={busy}
				on_change={(next) => {
					from = next;
					work = { status: 'idle' };
				}}
			/>
			<form
				id={`${uid}-source`}
				class="flex flex-col gap-3"
				onsubmit={(event) => {
					event.preventDefault();
					if (!busy) attempt(given().pipe(Effect.flatMap(review)));
				}}
			>
				{#if from === 'address'}
					<div class="flex flex-col gap-1 text-sm">
						<label class="text-label" for={`${uid}-repository`}>{t('Repository address')}</label>
						<Input
							id={`${uid}-repository`}
							aria-describedby={`${uid}-hint`}
							type="url"
							placeholder="https://github.com/"
							autocomplete="off"
							required
							disabled={busy}
							bind:value={address.repository}
						/>
						<p class="text-meta" id={`${uid}-hint`}>
							{t(
								'A public repository on GitHub, GitLab or Codeberg. For a private one, use a zip file.'
							)}
						</p>
					</div>
					<label class="flex flex-col gap-1 text-sm">
						<span class="text-label">{t('Folder (optional)')}</span>
						<Input autocomplete="off" disabled={busy} bind:value={address.folder} />
					</label>
					<label class="flex flex-col gap-1 text-sm">
						<span class="text-label">{t('Branch, tag or commit (optional)')}</span>
						<Input autocomplete="off" disabled={busy} bind:value={address.ref} />
					</label>
				{:else}
					<label class="flex flex-col gap-1 text-sm">
						<span class="text-label">{t('Zip file')}</span>
						<input
							type="file"
							accept=".zip,application/zip"
							disabled={busy}
							class="text-xs file:mr-2 file:rounded-sm file:border file:border-border file:bg-secondary file:px-2.5 file:py-1 file:text-xs file:font-medium file:text-foreground hover:file:bg-muted"
							onchange={(event) => (zip = event.currentTarget.files?.[0] ?? null)}
						/>
					</label>
				{/if}
			</form>
		{:else if at.step === 'pick'}
			{@const { plugins, name } = at.review}
			{@const unavailable = plugins.flatMap(({ name, why }) =>
				why === null ? [] : [{ name, why }]
			)}
			<div class="flex flex-col gap-1 text-sm">
				<span class="text-label">{t('Plugin')}</span>
				<Combobox
					aria-label={t('Plugin')}
					placeholder={t('Choose a plugin')}
					value={picked}
					disabled={busy}
					on_change={(next) => (picked = next)}
					options={plugins
						.filter(({ why }) => why === null)
						.map((plugin) => ({
							value: plugin.name,
							label: plugin.name,
							description: plugin.description
						}))}
				/>
				<p class="text-meta">
					{t('{name} is a list of plugins. Pick the one to look at.').replace('{name}', name)}
				</p>
			</div>
			{#if unavailable.length > 0}
				<Stack gap="xs">
					<h3 class="text-sm font-medium">{t('Cannot be installed')}</h3>
					{@render leftOut(unavailable)}
				</Stack>
			{/if}
		{:else}
			{@const { origin, plugin, skills, servers, skipped, removes } = at.review}
			<Stack gap="xs">
				{#if plugin !== null}
					<p class="text-sm font-medium">{t('Plugin {name}').replace('{name}', plugin)}</p>
				{/if}
				<p class="text-meta wrap-anywhere">{originText(origin)}</p>
				<p class="text-meta">
					{t('A skill tells Norbius how to work for everyone here. Install only what you trust.')}
				</p>
			</Stack>
			<Stack gap="xs">
				<h3 class="text-sm font-medium">{t('Skills')}</h3>
				<ul class="divide-y">
					{#each skills as skill (skill.name)}
						<li class="flex min-w-0 flex-col gap-1 py-2" data-skill-found={skill.name}>
							<span class="flex flex-wrap items-center gap-2">
								<span class="text-sm font-medium">{skill.name}</span>
								<Badge>{t(standing(skill))}</Badge>
							</span>
							<span class="text-sm text-muted-foreground wrap-anywhere">{skill.description}</span>
							<SkillFiles files={skill.files} replaces={skill.replaces} {t} />
						</li>
					{:else}
						<li class="text-meta">{t('It brings no skill.')}</li>
					{/each}
				</ul>
				{#if removes.length > 0}
					<p class="text-sm" data-skill-removes>
						{t('This version no longer has {names}: installing it removes them.').replace(
							'{names}',
							removes.join(', ')
						)}
					</p>
				{/if}
			</Stack>
			{#if servers.length > 0}
				<Stack gap="xs">
					<h3 class="text-sm font-medium">{t('MCP servers')}</h3>
					<p class="text-meta">
						{t(
							'Each is added as a connection. Norbius uses it once you have signed in and looked at its tools.'
						)}
					</p>
					<ul class="divide-y text-sm">
						{#each servers as server (server.name)}
							<li
								class="flex min-w-0 flex-wrap items-center gap-2 py-2"
								data-skill-server={server.name}
							>
								<span class="font-medium">{server.name}</span>
								<span class="min-w-0 text-meta wrap-anywhere">{server.url}</span>
								{#if connected.has(server.url)}
									<Badge>{t('Already connected')}</Badge>
								{/if}
							</li>
						{/each}
					</ul>
				</Stack>
			{/if}
			{#if skipped.length > 0}
				<Stack gap="xs">
					<h3 class="text-sm font-medium">{t('Left out')}</h3>
					{@render leftOut(skipped)}
				</Stack>
			{/if}
		{/if}
		{#if work.status === 'failed'}
			<p role="alert" class="text-sm text-destructive wrap-anywhere">{t(work.message)}</p>
		{/if}
	</Stack>
</Sheet>
