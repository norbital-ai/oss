<!--
@component
3-tier dual-scope Skills manager (`/workspace/connection/skills/{system,external,custom}` and
`/personal/connection/skills/{system,external,custom}`):
nested `level={2}` tabs (`System` | `External` | `Custom`) with uniform `<Table>` → Level-1
Representation Sheet (`Overview` rendered `SKILL.md` + linked plugin MCP servers, `Files` table)
→ Level-2 file viewer (and inline `SKILL.md` authoring for Personal Custom skills).
-->
<script lang="ts">
	import { Effect, Option, Schema } from 'effect';
	import { fork, observe_once } from '@norbital-ai/ui/effect';
	import { create_clipboard, watch } from '@norbital-ai/ui/behaviors';
	import {
		Badge,
		Button,
		Checkbox,
		confirm_action,
		Dialog,
		EmptyState,
		format,
		format_file_size,
		Icon,
		Input,
		ReadonlyMarkdown,
		Sheet,
		Spinner,
		Table,
		TableSkeleton,
		Tabs,
		Textarea,
		toast,
		type UiContext
	} from '@norbital-ai/ui';
	import { Inline, Scroll, Stack } from '@norbital-ai/ui/layout';
	import type { InstalledSkill, SkillScope } from '@norbital-ai/host-api';
	import type { CustomSkillEntry, ShellApi, SystemSkill } from '../api-types.ts';
	import type { SkillPanel, SkillRoute, SkillTier } from '../nav.ts';
	import type { ShellFuselage } from '../runtime.ts';
	import type { Settings } from './data.ts';
	import Acts, { type Act } from '../Acts.svelte';
	import SkillInstaller, { type InstallStep } from './SkillInstaller.svelte';
	import { originText, upToDate } from './skill-origin.ts';

	let {
		ctx,
		api,
		fuselage,
		t,
		scope = 'workspace',
		at = undefined,
		on_navigate = undefined,
		can_personal_mcp = false,
		actor_id = null,
		settings = undefined,
		mcp_servers = undefined,
		locale,
		reload = () => Effect.void
	}: {
		ctx: UiContext;
		api: Pick<
			ShellApi,
			| 'skills'
			| 'skill_file'
			| 'review_skills'
			| 'check_skill'
			| 'install_skills'
			| 'set_skill_active'
			| 'remove_skill'
			| 'save_personal_skill'
			| 'set_personal_skill_active'
			| 'remove_personal_skill'
		>;
		fuselage: Pick<ShellFuselage, 'native_act'>;
		t: (key: string) => string;
		scope?: SkillScope;
		at?: SkillRoute | undefined;
		on_navigate?: ((href: string, replace?: boolean) => void) | undefined;
		can_personal_mcp?: boolean;
		actor_id?: string | null;
		settings?: Pick<Settings, 'instances' | 'members'> | undefined;
		/** Optional explicit list of scoped MCP servers (used in personal scope where Settings is not loaded). */
		mcp_servers?:
			| readonly {
					readonly id: string;
					readonly revision: number;
					readonly name: string;
					readonly url?: string;
					readonly plugin?: string;
			  }[]
			| undefined;
		locale: string;
		reload?: () => Effect.Effect<void>;
	} = $props();

	const basePath = $derived(`/${scope}/connection/skills`);
	const mcpBasePath = $derived(`/${scope}/connection/mcp`);

	const skills = observe_once(() => api.skills(scope));
	const systemList = $derived(skills.current?.system ?? []);
	const externalList = $derived(skills.current?.external ?? []);
	const customList = $derived(skills.current?.custom ?? []);

	let localTier = $state<SkillTier>('system');
	let localItem = $state<{
		readonly tier: SkillTier;
		readonly name: string;
		readonly panel: SkillPanel;
	} | null>(null);
	const activeTier = $derived<SkillTier>(at?.tier ?? localTier);
	const openedItem = $derived<{
		readonly tier: SkillTier;
		readonly name: string;
		readonly panel: SkillPanel;
	} | null>(
		on_navigate !== undefined
			? at?.item !== undefined
				? { tier: at.tier, name: at.item.name, panel: at.item.panel ?? 'overview' }
				: null
			: localItem
	);

	const goTier = (tier: SkillTier) => {
		localTier = tier;
		localItem = null;
		viewingFile = null;
		on_navigate?.(`${basePath}/${tier}`);
	};
	const goSkill = (tier: SkillTier, name: string | null, panel: SkillPanel = 'overview') => {
		viewingFile = null;
		if (on_navigate !== undefined) {
			on_navigate(
				name === null
					? `${basePath}/${tier}`
					: `${basePath}/${tier}/${encodeURIComponent(name)}/${panel}`
			);
		} else {
			localTier = tier;
			localItem = name === null ? null : { tier, name, panel };
		}
	};

	let installStep = $state.raw<InstallStep | null>(null);
	let createPersonalOpen = $state(false);
	let newSkill = $state({ name: '', description: '', body: '' });
	let editingBody = $state<string | null>(null);
	let viewingFile = $state<string | null>(null);

	type Work =
		| { readonly status: 'idle' }
		| { readonly status: 'busy'; readonly name: string }
		| { readonly status: 'failed'; readonly message: string };
	let work = $state.raw<Work>({ status: 'idle' });

	const decodeServer = Schema.decodeUnknownOption(
		Schema.Struct({
			url: Schema.optionalKey(Schema.String),
			plugin: Schema.optionalKey(Schema.String)
		})
	);
	const servers = $derived.by(() => {
		if (mcp_servers !== undefined) return mcp_servers;
		return (settings?.instances ?? []).flatMap(
			({ id, revision, name, integration, owner, configuration }) =>
				integration === (scope === 'workspace' ? 'mcp' : 'personal_mcp') &&
				(scope === 'workspace' ? owner === null : owner === actor_id)
					? Option.toArray(decodeServer(configuration)).map((own) => ({
							id,
							revision,
							name,
							...own
						}))
					: []
		);
	});
	const connectedUrls = $derived(
		new Set(servers.flatMap(({ url }) => (url === undefined ? [] : [url])))
	);

	const attempt = (name: string, run: Effect.Effect<void, { readonly message: string }>) => {
		work = { status: 'busy', name };
		fork(
			run.pipe(
				Effect.tap(() => Effect.sync(() => (work = { status: 'idle' }))),
				Effect.ensuring(skills.refetch())
			),
			(error) => (work = { status: 'failed', message: error.message })
		);
	};

	const checkExternal = Effect.fnUntraced(function* (skill: InstalledSkill) {
		const review = yield* api.check_skill(skill.name, scope);
		if (skill.origin.kind !== 'git') return;
		const { commit: _, sent_to: __, ...source } = skill.origin;
		if (review.kind === 'marketplace') installStep = { step: 'pick', source, review };
		else if (upToDate(review, skill.origin, connectedUrls))
			toast.success(t('{name} is up to date.').replace('{name}', skill.name));
		else installStep = { step: 'review', source, review };
	});

	const removeExternal = Effect.fnUntraced(function* ({ name, plugin }: InstalledSkill) {
		const together = externalList.filter((skill) => plugin !== null && skill.plugin === plugin);
		const sure = yield* confirm_action({
			title: (plugin === null
				? t('Remove the skill {name}?')
				: t('Remove the plugin {name}?')
			).replace('{name}', plugin ?? name),
			body:
				plugin === null
					? t('Norbius stops using it at once.')
					: t('Norbius stops using all its skills: {names}.').replace(
							'{names}',
							together.map((skill) => skill.name).join(', ')
						),
			confirm_label: t('Remove'),
			cancel_label: t('Cancel'),
			destructive: true
		});
		if (!sure) return;
		yield* api.remove_skill(name, scope);
		goSkill('external', null);
		const brought = servers.filter((server) => plugin !== null && server.plugin === plugin);
		if (plugin === null || brought.length === 0) return;
		const also = yield* confirm_action({
			title: t('Delete the connections {name} came with too?').replace('{name}', plugin),
			body: t('{names}: their sign-ins are deleted with them.').replace(
				'{names}',
				brought.map((server) => server.name).join(', ')
			),
			confirm_label: t('Delete'),
			cancel_label: t('Keep them'),
			destructive: true
		});
		if (!also) return;
		const outcome = yield* fuselage.native_act({
			'sys_integration.delete': brought.map(({ id, revision }) => ({ target: { id, revision } }))
		});
		yield* reload();
		if (outcome.kind !== 'committed')
			return yield* Effect.fail({ message: t('The connections could not be deleted.') });
	});

	const removeCustom = Effect.fnUntraced(function* (name: string) {
		const sure = yield* confirm_action({
			title: t('Remove the skill {name}?').replace('{name}', name),
			body: t('This deletes your personal skill and its files.'),
			confirm_label: t('Remove'),
			cancel_label: t('Cancel'),
			destructive: true
		});
		if (!sure) return;
		yield* api.remove_personal_skill(name);
		goSkill('custom', null);
	});

	const externalActs = (skill: InstalledSkill): Act[] => [
		...(skill.origin.kind === 'git'
			? [{ label: t('Check for update'), run: () => attempt(skill.name, checkExternal(skill)) }]
			: []),
		{
			label: t('Remove'),
			run: () => attempt(skill.name, removeExternal(skill)),
			variant: 'destructive' as const
		}
	];

	const byMember = (id: string) => {
		const member = settings?.members.find((one) => one['id'] === id);
		return [member?.['name'], member?.['email']].find((value) => typeof value === 'string') ?? null;
	};

	// ── Opened skill lookup & file reads ──
	const openedSystem = $derived<SystemSkill | undefined>(
		openedItem?.tier === 'system' ? systemList.find((s) => s.name === openedItem.name) : undefined
	);
	const openedExternal = $derived<InstalledSkill | undefined>(
		openedItem?.tier === 'external'
			? externalList.find((s) => s.name === openedItem.name)
			: undefined
	);
	const openedCustom = $derived<CustomSkillEntry | undefined>(
		openedItem?.tier === 'custom' ? customList.find((s) => s.name === openedItem.name) : undefined
	);
	const hasOpened = $derived(
		openedSystem !== undefined || openedExternal !== undefined || openedCustom !== undefined
	);

	// Read SKILL.md for overview panel
	const overviewFile = observe_once(() => {
		if (openedItem === null || !hasOpened || openedItem.panel !== 'overview') return null;
		return api.skill_file({
			scope,
			tier: openedItem.tier,
			name: openedItem.name,
			path: 'SKILL.md'
		});
	});
	// Read selected file for Level-2 file viewer
	const inspectedFile = observe_once(() => {
		if (openedItem === null || !hasOpened || viewingFile === null) return null;
		return api.skill_file({
			scope,
			tier: openedItem.tier,
			name: openedItem.name,
			path: viewingFile
		});
	});
	watch(
		() => [openedItem?.tier, openedItem?.name] as const,
		() => {
			editingBody = null;
			viewingFile = null;
		}
	);

	const clipboard = create_clipboard({
		text: () => inspectedFile.current?.content ?? '',
		on_copy: (ok) => {
			if (ok) toast.success(t('Copied'));
		}
	});

	const saveNewPersonalSkill = () => {
		const name = newSkill.name.trim();
		const description = newSkill.description.trim();
		const body = newSkill.body.trim();
		if (name === '' || body === '') return;
		const content = body.startsWith('---')
			? body
			: `---\nname: ${name}\ndescription: ${description || name}\n---\n\n${body}\n`;
		attempt(
			name,
			api.save_personal_skill(name, content).pipe(
				Effect.tap(() =>
					Effect.sync(() => {
						createPersonalOpen = false;
						newSkill = { name: '', description: '', body: '' };
						goSkill('custom', name, 'overview');
					})
				)
			)
		);
	};

	const saveEditedPersonalSkill = (name: string, content: string) => {
		attempt(
			name,
			api.save_personal_skill(name, content).pipe(
				Effect.tap(() =>
					Effect.sync(() => {
						editingBody = null;
						toast.success(t('Saved'));
					})
				),
				Effect.andThen(overviewFile.refetch())
			)
		);
	};

	const linkedServers = $derived(
		openedExternal?.plugin != null ? servers.filter((s) => s.plugin === openedExternal.plugin) : []
	);
	const failure = $derived(
		work.status === 'failed' ? work.message : (skills.error?.message ?? null)
	);

	// Table row projections
	const systemRows = $derived(
		systemList.map((s) => ({
			id: s.name,
			name: s.name,
			category: t(s.category === 'platform' ? 'Platform' : 'Authoring'),
			description: s.description,
			files: s.files.length
		}))
	);
	const externalRows = $derived(
		externalList.map((s) => ({
			id: s.name,
			name: s.name,
			description: s.description,
			plugin: s.plugin ?? '—',
			origin: originText(s.origin),
			active: s.active,
			raw: s
		}))
	);
	const customRows = $derived(
		customList.map((s) =>
			s.kind === 'workspace'
				? {
						id: s.name,
						name: s.name,
						description: s.description,
						origin: s.path,
						active: true,
						updated: '—',
						files: s.files.length,
						raw: s
					}
				: {
						id: s.name,
						name: s.name,
						description: s.description,
						origin: t(s.origin === 'authored' ? 'Authored' : 'Learned'),
						active: s.active,
						updated: format({ kind: 'instant' }, s.updated_at, { locale }),
						files: s.files.length,
						raw: s
					}
		)
	);
	const openedFiles = $derived.by(() => {
		if (openedExternal !== undefined) {
			return openedExternal.files.map((f) => ({
				id: f.path,
				path: f.path,
				size: format_file_size(f.bytes),
				runs: f.runs ? t('Executable') : t('Read-only')
			}));
		}
		const paths = openedSystem?.files ?? openedCustom?.files ?? [];
		return paths.map((p) => ({ id: p, path: p, size: '—', runs: t('Read-only') }));
	});
</script>

{#snippet monoCell({ value }: { row: object; value: unknown })}
	<code class="font-mono text-xs">{String(value ?? '')}</code>
{/snippet}
{#snippet externalActiveCell({ row }: { row: (typeof externalRows)[number]; value: unknown })}
	<div
		onclick={(e) => e.stopPropagation()}
		onkeydown={(e) => e.stopPropagation()}
		role="presentation"
	>
		<Checkbox
			aria-label={t('Norbius uses {name}').replace('{name}', row.name)}
			checked={row.active}
			disabled={work.status === 'busy'}
			on_checked_change={(next) => attempt(row.name, api.set_skill_active(row.name, next, scope))}
		/>
	</div>
{/snippet}
{#snippet externalActsCell({ row }: { row: (typeof externalRows)[number]; value: unknown })}
	<div
		onclick={(e) => e.stopPropagation()}
		onkeydown={(e) => e.stopPropagation()}
		role="presentation"
	>
		<Acts acts={externalActs(row.raw)} more={t('More actions')} />
	</div>
{/snippet}
{#snippet customActiveCell({ row }: { row: (typeof customRows)[number]; value: unknown })}
	{#if row.raw.kind === 'personal'}
		<div
			onclick={(e) => e.stopPropagation()}
			onkeydown={(e) => e.stopPropagation()}
			role="presentation"
		>
			<Checkbox
				aria-label={t('Norbius uses {name}').replace('{name}', row.name)}
				checked={row.active}
				disabled={work.status === 'busy'}
				on_checked_change={(next) =>
					attempt(row.name, api.set_personal_skill_active(row.name, next))}
			/>
		</div>
	{:else}
		<Badge variant="outline">{t('Always on')}</Badge>
	{/if}
{/snippet}

{#snippet systemTab()}
	<Table
		{ctx}
		of={systemRows}
		key={`skills-${scope}-system`}
		chrome="integrated"
		on_open={(row) => goSkill('system', row.name)}
		toolbar={{
			title: t('System skills'),
			description: t('Built-in platform and Fuselage authoring skills shipped with the release.')
		}}
		columns={[
			{ field: 'name', label: t('Name'), cell: monoCell },
			{ field: 'category', label: t('Category') },
			{ field: 'description', label: t('Description') },
			{ field: 'files', label: t('Files') }
		]}
	>
		{#snippet empty()}
			<EmptyState variant="inset" icon="file" title={t('No system skills')} />
		{/snippet}
	</Table>
{/snippet}

{#snippet externalTab()}
	<Table
		{ctx}
		of={externalRows}
		key={`skills-${scope}-external`}
		chrome="integrated"
		on_open={(row) => goSkill('external', row.name)}
		toolbar={{
			title: t('External skills'),
			description:
				scope === 'workspace'
					? t('Installed from Git repositories or zip archives for everyone in this workspace.')
					: t(
							'Installed from Git repositories or zip archives for your personal Norbius sessions.'
						),
			new: () => (installStep = { step: 'source' })
		}}
		columns={[
			{ field: 'name', label: t('Name'), cell: monoCell },
			{ field: 'description', label: t('Description') },
			{ field: 'plugin', label: t('Plugin') },
			{ field: 'origin', label: t('Origin') },
			{ field: 'active', label: t('On'), cell: externalActiveCell },
			{ field: 'id', label: t('Actions'), hide: 'narrow', cell: externalActsCell }
		]}
	>
		{#snippet empty()}
			<EmptyState
				variant="inset"
				icon="file"
				title={t('No external skills installed')}
				hint={t('Add a skill or plugin from a Git repository or zip archive.')}
			>
				<Button variant="outline" onclick={() => (installStep = { step: 'source' })}>
					<Icon name="lucide:plus" class="size-4" />{t('Add skill or plugin')}
				</Button>
			</EmptyState>
		{/snippet}
	</Table>
{/snippet}

{#snippet customTab()}
	<Table
		{ctx}
		of={customRows}
		key={`skills-${scope}-custom`}
		chrome="integrated"
		on_open={(row) => goSkill('custom', row.name)}
		toolbar={{
			title: t('Custom skills'),
			description:
				scope === 'workspace'
					? t('Skills authored in this workspace’s source at src/agent/skill/<name>/+skill.md.')
					: t('Skills you authored or Norbius learned for your personal workflows.'),
			...(scope === 'personal'
				? { new: () => (createPersonalOpen = true) }
				: {
						actions: [
							{
								icon: 'lucide:code-2',
								name: t('Create in Foundry'),
								description: t(
									'Author a workspace skill at src/agent/skill/<name>/+skill.md in Foundry.'
								),
								run: () => on_navigate?.('/workspace/foundry')
							}
						]
					})
		}}
		columns={scope === 'workspace'
			? [
					{ field: 'name', label: t('Name'), cell: monoCell },
					{ field: 'description', label: t('Description') },
					{ field: 'origin', label: t('Source path'), cell: monoCell },
					{ field: 'files', label: t('Files') }
				]
			: [
					{ field: 'name', label: t('Name'), cell: monoCell },
					{ field: 'description', label: t('Description') },
					{ field: 'origin', label: t('Origin') },
					{ field: 'updated', label: t('Updated') },
					{ field: 'active', label: t('On'), cell: customActiveCell }
				]}
	>
		{#snippet empty()}
			<EmptyState
				variant="inset"
				icon="file"
				title={t('No custom skills yet')}
				hint={scope === 'workspace'
					? t('Create a workspace skill at src/agent/skill/<name>/+skill.md in Foundry.')
					: t('Create a personal skill, or ask Norbius to remember a repeatable workflow.')}
			>
				{#if scope === 'personal'}
					<Button variant="outline" onclick={() => (createPersonalOpen = true)}>
						<Icon name="lucide:plus" class="size-4" />{t('New skill')}
					</Button>
				{:else}
					<Button variant="outline" onclick={() => on_navigate?.('/workspace/foundry')}>
						<Icon name="lucide:code-2" class="size-4" />{t('Create in Foundry')}
					</Button>
				{/if}
			</EmptyState>
		{/snippet}
	</Table>
{/snippet}

<Stack gap="md" size="fill" data-skills-scope={scope}>
	{#if failure !== null}
		<p role="alert" class="text-sm text-destructive wrap-anywhere">{t(failure)}</p>
	{/if}

	{#if skills.current === undefined}
		{#if skills.error === undefined}<TableSkeleton />{/if}
	{:else}
		<Tabs
			level={2}
			class="min-h-0 flex-1"
			value={activeTier}
			on_value_change={(next) => {
				if (next === 'system' || next === 'external' || next === 'custom') goTier(next);
			}}
			tabs={[
				{ name: 'system', title: t('System'), icon: 'lucide:cpu', body: systemTab },
				{ name: 'external', title: t('External'), icon: 'lucide:package', body: externalTab },
				{ name: 'custom', title: t('Custom'), icon: 'lucide:sparkles', body: customTab }
			]}
		/>
	{/if}
</Stack>

<!-- Level-1 Skill Representation Sheet + Level-2 File Inspector -->
<Sheet
	open={openedItem !== null && hasOpened}
	on_open_change={(next) => {
		if (!next && openedItem !== null) goSkill(openedItem.tier, null);
	}}
	title={openedItem?.name ?? t('Skill')}
	memory="skill-detail"
>
	{#if openedItem !== null && hasOpened}
		{@const activeSkill = openedItem}
		{#if viewingFile !== null}
			{@const filePath = viewingFile}
			<div class="flex h-full min-h-0 flex-1 flex-col gap-3" data-skill-file-viewer={filePath}>
				<div class="flex items-center justify-between gap-2 border-b border-border pb-2">
					<Button
						variant="ghost"
						class="-ml-2 h-8 px-2 text-xs"
						onclick={() => (viewingFile = null)}
					>
						<Icon name="lucide:arrow-left" class="size-3.5" />
						{t('Back')}: {activeSkill.name}
					</Button>
					<Inline gap="xs" align="center">
						<code class="font-mono text-xs text-muted-foreground">{filePath}</code>
						{#if inspectedFile.current !== undefined}
							<Button variant="outline" onclick={() => void clipboard.copy()}>
								<Icon name="lucide:copy" class="size-3.5" />{t('Copy')}
							</Button>
						{/if}
					</Inline>
				</div>
				{#if inspectedFile.error !== undefined}
					<p role="alert" class="text-sm text-destructive">{inspectedFile.error.message}</p>
				{:else if inspectedFile.current === undefined}
					<div class="flex items-center gap-2 py-6 text-xs text-muted-foreground" role="status">
						<Spinner class="size-3.5" />{t('Loading…')}
					</div>
				{:else}
					<Scroll name="skill-file-content" size="fill">
						<pre
							class="overflow-x-auto rounded-md border border-border bg-muted/30 p-3 font-mono text-xs leading-relaxed text-foreground"><code
								>{inspectedFile.current.content}</code
							></pre>
					</Scroll>
				{/if}
			</div>
		{:else}
			{#snippet overviewTab()}
				<Scroll name="skill-overview" size="fill" layout="stack" gap="md">
					<Stack gap="sm">
						{#if openedExternal !== undefined}
							<dl
								class="grid grid-cols-2 gap-2 rounded-md border border-border bg-muted/20 p-3 text-xs"
							>
								<div>
									<dt class="text-meta">{t('Origin')}</dt>
									<dd class="font-mono wrap-anywhere">{originText(openedExternal.origin)}</dd>
								</div>
								<div>
									<dt class="text-meta">{t('Installed')}</dt>
									<dd class="tabular-nums">
										{format({ kind: 'instant' }, openedExternal.installed_at, { locale })}
									</dd>
								</div>
								{#if openedExternal.plugin !== null}
									<div>
										<dt class="text-meta">{t('Plugin')}</dt>
										<dd>{openedExternal.plugin}</dd>
									</div>
								{/if}
								{#if byMember(openedExternal.installed_by) !== null}
									<div>
										<dt class="text-meta">{t('Installed by')}</dt>
										<dd>{byMember(openedExternal.installed_by)}</dd>
									</div>
								{/if}
							</dl>
							<Inline gap="xs" align="center">
								<Acts all acts={externalActs(openedExternal)} more={t('More actions')} />
							</Inline>
						{:else if openedCustom?.kind === 'personal'}
							<Inline gap="sm" align="center" justify="between">
								<Inline gap="xs" align="center">
									<Badge variant="outline">
										{t(openedCustom.origin === 'authored' ? 'Authored' : 'Learned')}
									</Badge>
									<span class="text-meta tabular-nums">
										{format({ kind: 'instant' }, openedCustom.updated_at, { locale })}
									</span>
								</Inline>
								<Inline gap="xs" align="center">
									{#if editingBody === null && overviewFile.current !== undefined}
										<Button
											variant="outline"
											onclick={() => (editingBody = overviewFile.current?.content ?? '')}
										>
											{t('Edit')}
										</Button>
									{/if}
									<Button
										variant="ghost"
										class="text-destructive"
										onclick={() => attempt(activeSkill.name, removeCustom(activeSkill.name))}
									>
										{t('Remove')}
									</Button>
								</Inline>
							</Inline>
						{/if}

						{#if linkedServers.length > 0}
							<Stack gap="xs">
								<p class="text-label">{t('Linked MCP servers')}</p>
								<Inline gap="xs" class="flex-wrap">
									{#each linkedServers as srv (srv.id)}
										<Button
											variant="outline"
											onclick={() => on_navigate?.(`${mcpBasePath}/${encodeURIComponent(srv.id)}`)}
										>
											<Icon name="lucide:plug-zap" class="size-3.5" />{srv.name}
										</Button>
									{/each}
								</Inline>
							</Stack>
						{/if}

						{#if editingBody !== null && openedCustom?.kind === 'personal'}
							<Stack gap="sm">
								<Textarea
									rows={16}
									class="font-mono text-xs"
									bind:value={editingBody}
									aria-label="SKILL.md"
								/>
								<Inline gap="xs" justify="end">
									<Button variant="ghost" onclick={() => (editingBody = null)}>{t('Cancel')}</Button
									>
									<Button
										disabled={work.status === 'busy' || editingBody.trim() === ''}
										onclick={() => saveEditedPersonalSkill(activeSkill.name, editingBody ?? '')}
									>
										{t('Save')}
									</Button>
								</Inline>
							</Stack>
						{:else if overviewFile.error !== undefined}
							<p class="text-sm text-muted-foreground">
								{openedSystem?.description ??
									openedExternal?.description ??
									openedCustom?.description ??
									''}
							</p>
						{:else if overviewFile.current === undefined}
							<div class="flex items-center gap-2 py-4 text-xs text-muted-foreground" role="status">
								<Spinner class="size-3.5" />{t('Loading…')}
							</div>
						{:else}
							<div class="rounded-md border border-border bg-card p-4">
								<ReadonlyMarkdown value={overviewFile.current.content} />
							</div>
						{/if}
					</Stack>
				</Scroll>
			{/snippet}

			{#snippet filesTab()}
				<Table
					{ctx}
					of={openedFiles}
					key={`skill-files-${activeSkill.name}`}
					on_open={(row) => (viewingFile = row.path)}
					toolbar={{ title: t('Files') }}
					columns={[
						{ field: 'path', label: t('Path'), cell: monoCell },
						{ field: 'size', label: t('Size') },
						{ field: 'runs', label: t('Mode') }
					]}
				>
					{#snippet empty()}
						<EmptyState variant="inset" icon="file" title={t('No files')} />
					{/snippet}
				</Table>
			{/snippet}

			<Tabs
				class="min-h-0 flex-1"
				value={activeSkill.panel}
				on_value_change={(next) => {
					if (next === 'overview' || next === 'files')
						goSkill(activeSkill.tier, activeSkill.name, next);
				}}
				tabs={[
					{ name: 'overview', title: t('Overview'), icon: 'lucide:file-text', body: overviewTab },
					{ name: 'files', title: t('Files'), icon: 'lucide:folder-open', body: filesTab }
				]}
			/>
		{/if}
	{/if}
</Sheet>

{#if installStep !== null}
	{#key installStep}
		<SkillInstaller
			{api}
			{fuselage}
			{t}
			{scope}
			{can_personal_mcp}
			{actor_id}
			start={installStep}
			connected={connectedUrls}
			on_installed={() => Effect.all([skills.refetch(), reload()], { discard: true })}
			on_close={() => (installStep = null)}
		/>
	{/key}
{/if}

<!-- New Personal Custom Skill Dialog -->
<Dialog.Root
	open={createPersonalOpen}
	on_open_change={(next) => {
		if (!next) createPersonalOpen = false;
	}}
>
	<Dialog.Content class="max-w-lg">
		<Dialog.Header>
			<Dialog.Title>{t('New personal skill')}</Dialog.Title>
			<Dialog.Description>
				{t('Author a Markdown skill that Norbius loads in your personal sessions.')}
			</Dialog.Description>
		</Dialog.Header>
		<form
			class="flex flex-col gap-3"
			onsubmit={(e) => {
				e.preventDefault();
				saveNewPersonalSkill();
			}}
		>
			<label class="flex flex-col gap-1 text-xs">
				<span class="text-label">{t('Name')}</span>
				<Input required placeholder="weekly-digest" bind:value={newSkill.name} />
			</label>
			<label class="flex flex-col gap-1 text-xs">
				<span class="text-label">{t('Description')}</span>
				<Input
					placeholder={t('When Norbius should use this skill')}
					bind:value={newSkill.description}
				/>
			</label>
			<label class="flex flex-col gap-1 text-xs">
				<span class="text-label">{t('Instructions (Markdown)')}</span>
				<Textarea
					required
					rows={8}
					class="font-mono text-xs"
					placeholder={t('Step-by-step instructions for Norbius…')}
					bind:value={newSkill.body}
				/>
			</label>
			<Dialog.Footer>
				<Button type="button" variant="ghost" onclick={() => (createPersonalOpen = false)}>
					{t('Cancel')}
				</Button>
				<Button
					type="submit"
					disabled={work.status === 'busy' ||
						newSkill.name.trim() === '' ||
						newSkill.body.trim() === ''}
				>
					{t('Create skill')}
				</Button>
			</Dialog.Footer>
		</form>
	</Dialog.Content>
</Dialog.Root>
