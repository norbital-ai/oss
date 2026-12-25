<!-- @component The skills Norbius has for everyone here: the ones an administrator installed, each with where it came from
and whether it is on, then the platform's own. -->
<script lang="ts">
	import { Effect, Option, Schema } from 'effect';
	import { fork, observe_once } from '@norbital-ai/ui/effect';
	import {
		Button,
		Checkbox,
		confirm_action,
		EmptyState,
		format,
		Icon,
		TableSkeleton,
		toast,
		type UiContext
	} from '@norbital-ai/ui';
	import { Stack } from '@norbital-ai/ui/layout';
	import type { InstalledSkill } from '@norbital-ai/host-api';
	import type { ShellApi } from '../api-types.ts';
	import type { ShellFuselage } from '../runtime.ts';
	import type { Settings } from './data.ts';
	import Acts, { type Act } from '../Acts.svelte';
	import DetailSheet from '../DetailSheet.svelte';
	import SkillFiles from './SkillFiles.svelte';
	import SkillInstaller, { type InstallStep } from './SkillInstaller.svelte';
	import { originText, upToDate } from './skill-origin.ts';

	let {
		ctx,
		api,
		fuselage,
		t,
		settings,
		locale,
		reload
	}: {
		ctx: UiContext;
		api: Pick<
			ShellApi,
			| 'skills'
			| 'review_skills'
			| 'check_skill'
			| 'install_skills'
			| 'set_skill_active'
			| 'remove_skill'
		>;
		fuselage: Pick<ShellFuselage, 'native_act'>;
		t: (key: string) => string;
		settings: Pick<Settings, 'instances' | 'members'>;
		locale: string;
		/** Re-reads the settings: the connections, once one was added or deleted here. */
		reload: () => Effect.Effect<void>;
	} = $props();

	const skills = observe_once(() => api.skills());
	const installed = $derived(skills.current?.installed ?? []);
	type View =
		| { readonly kind: 'list' }
		| { readonly kind: 'open'; readonly name: string }
		| { readonly kind: 'install'; readonly start: InstallStep };
	let view = $state.raw<View>({ kind: 'list' });
	const opened = $derived.by(() => {
		if (view.kind !== 'open') return undefined;
		const { name } = view;
		return installed.find((skill) => skill.name === name);
	});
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
	/** The workspace's own MCP servers, each with its address and the plugin it came with. */
	const servers = $derived(
		settings.instances.flatMap(({ id, revision, name, integration, owner, configuration }) =>
			integration === 'mcp' && owner === null
				? Option.toArray(decodeServer(configuration)).map((own) => ({ id, revision, name, ...own }))
				: []
		)
	);
	const connected = $derived(new Set(servers.flatMap(({ url }) => (url === undefined ? [] : [url]))));

	/** One act on a skill at a time; the list is read again after it. */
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
	const check = Effect.fnUntraced(function* ({ name, origin }: InstalledSkill) {
		const review = yield* api.check_skill(name);
		if (origin.kind !== 'git') return;
		const { commit: _, sent_to: __, ...source } = origin;
		if (review.kind === 'marketplace')
			view = { kind: 'install', start: { step: 'pick', source, review } };
		else if (upToDate(review, origin, connected)) toast.success(t('{name} is up to date.').replace('{name}', name));
		else view = { kind: 'install', start: { step: 'review', source, review } };
	});
	const remove = Effect.fnUntraced(function* ({ name, plugin }: InstalledSkill) {
		const together = installed.filter((skill) => plugin !== null && skill.plugin === plugin);
		const sure = yield* confirm_action({
			title: (plugin === null ? t('Remove the skill {name}?') : t('Remove the plugin {name}?')).replace(
				'{name}',
				plugin ?? name
			),
			body:
				plugin === null
					? t('Norbius stops using it for everyone here.')
					: t('Norbius stops using all its skills for everyone here: {names}.').replace(
							'{names}',
							together.map((skill) => skill.name).join(', ')
						),
			confirm_label: t('Remove'),
			cancel_label: t('Cancel'),
			destructive: true
		});
		if (!sure) return;
		yield* api.remove_skill(name);
		view = { kind: 'list' };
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
	const acts = (skill: InstalledSkill): Act[] => [
		...(skill.origin.kind === 'git'
			? [{ label: t('Check for update'), run: () => attempt(skill.name, check(skill)) }]
			: []),
		{
			label: t('Remove'),
			run: () => attempt(skill.name, remove(skill)),
			variant: 'destructive' as const
		}
	];
	const by = (id: string) => {
		const member = settings.members.find((one) => one['id'] === id);
		return [member?.['name'], member?.['email']].find((value) => typeof value === 'string') ?? null;
	};
	const failure = $derived(work.status === 'failed' ? work.message : (skills.error?.message ?? null));
</script>

<Stack gap="lg" data-workspace-skills>
	<div class="flex flex-wrap items-center justify-between gap-3">
		<Stack gap="xs" class="min-w-0">
			<h3 class="text-sm font-medium text-foreground">{t('Installed skills')}</h3>
			<p class="text-meta">
				{t('What Norbius knows how to do for everyone who works here. Envoys and outside people never use them.')}
			</p>
		</Stack>
		<Button
			variant="outline"
			onclick={() => (view = { kind: 'install', start: { step: 'source' } })}
		>
			<Icon name="lucide:plus" class="size-4" />{t('Add skill or plugin')}
		</Button>
	</div>

	{#if failure !== null}
		<p role="alert" class="text-sm text-destructive wrap-anywhere">{t(failure)}</p>
	{/if}

	{#if skills.current === undefined}
		{#if skills.error === undefined}<TableSkeleton />{/if}
	{:else}
		{#if installed.length === 0}
			<EmptyState
				variant="inset"
				icon="file"
				title={t('No skills installed yet.')}
				hint={t('Add one from its web address or a zip.')}
			/>
		{:else}
			<ul class="divide-y rounded-control border border-border">
				{#each installed as skill (skill.name)}
					<li class="flex flex-wrap items-start gap-3 px-3 py-3" data-skill={skill.name}>
						<Checkbox
							class="mt-0.5"
							aria-label={t('Norbius uses {name}').replace('{name}', skill.name)}
							checked={skill.active}
							disabled={work.status === 'busy'}
							on_checked_change={(next) =>
								attempt(skill.name, api.set_skill_active(skill.name, next))}
						/>
						<button
							type="button"
							class="flex min-w-0 flex-1 basis-56 flex-col gap-0.5 rounded-control text-left outline-hidden focus-visible:ring-2 focus-visible:ring-ring"
							onclick={() => (view = { kind: 'open', name: skill.name })}
						>
							<span class="text-sm font-medium wrap-anywhere">{skill.name}</span>
							<span class="line-clamp-2 text-sm text-muted-foreground">{skill.description}</span>
							<span class="text-meta wrap-anywhere">
								{skill.plugin === null
									? originText(skill.origin)
									: `${t('Plugin {name}').replace('{name}', skill.plugin)} · ${originText(skill.origin)}`}
							</span>
						</button>
						<fieldset class="contents" disabled={work.status === 'busy'}>
							<Acts acts={acts(skill)} more={t('More actions')} />
						</fieldset>
					</li>
				{/each}
			</ul>
		{/if}

		<Stack gap="sm">
			<Stack gap="xs">
				<h3 class="text-sm font-medium text-foreground">{t('Comes with the platform')}</h3>
				<p class="text-meta">{t('Always there, and updated with the workspace’s release.')}</p>
			</Stack>
			<ul class="divide-y">
				{#each skills.current.platform as skill (skill.name)}
					<li class="flex min-w-0 flex-col gap-0.5 py-2" data-platform-skill={skill.name}>
						<span class="text-sm font-medium">{skill.name}</span>
						<span class="line-clamp-2 text-meta">{skill.description}</span>
					</li>
				{/each}
			</ul>
		</Stack>
	{/if}
</Stack>

{#if opened !== undefined}
	<DetailSheet
		{ctx}
		memory="setting"
		title={opened.name}
		acts={acts(opened)}
		on_close={() => (view = { kind: 'list' })}
		fields={[
			{ label: t('Source'), value: originText(opened.origin) },
			{ label: t('Plugin'), value: opened.plugin },
			{
				label: t('Installed'),
				value: format({ kind: 'instant' }, opened.installed_at, { locale })
			},
			{ label: t('Installed by'), value: by(opened.installed_by) },
			{ label: t('Status'), value: opened.active ? t('On') : t('Off') }
		]}
	>
		<p class="text-sm wrap-anywhere">{opened.description}</p>
		<SkillFiles files={opened.files} {t} />
		{#if failure !== null}
			<p role="alert" class="text-sm text-destructive wrap-anywhere">{t(failure)}</p>
		{/if}
	</DetailSheet>
{:else if view.kind === 'install'}
	{#key view}
		<SkillInstaller
			{api}
			{fuselage}
			{t}
			start={view.start}
			{connected}
			on_installed={() => Effect.all([skills.refetch(), reload()], { discard: true })}
			on_close={() => (view = { kind: 'list' })}
		/>
	{/key}
{/if}
