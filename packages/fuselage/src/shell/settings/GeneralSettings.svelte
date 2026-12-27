<!--
	Settings → Organization → General (`/workspace/organization/general`):
	1. Unified single-save form for Display name (`sys_workspace.name`) + Logo uploader (256 KiB ceiling,
	   reactive logo update via `on_logo_change`, zero `location.reload()`).
	2. Workspace address card + guarded "Change workspace address…" dialog (only when host provides
	   `workspace.organization_rename_url`), with live availability check, 3-bullet impact summary,
	   typed confirmation, and top-level SSO redirect to `result.redirect`.
	3. Quiet read-only "Fixed in workspace source" card (Locale, Time zone, Default currency,
	   Compiled languages, Theme).
-->
<script lang="ts">
	import { Effect, Schema } from 'effect';
	import { fork } from '@norbital-ai/ui/effect';
	import { watch } from '@norbital-ai/ui/behaviors';
	import {
		Badge,
		Button,
		Dialog,
		FieldControl,
		Icon,
		Input,
		Spinner,
		SteadyLabel,
		toast
	} from '@norbital-ai/ui';
	import { Cluster, Grid, Inline, Scroll, Stack } from '@norbital-ai/ui/layout';
	import { WORKSPACE_SETTINGS_ID } from '../../system/settings.ts';
	import type { ShellBoot, ShellManifest } from '../nav.ts';
	import type { ShellFuselage } from '../runtime.ts';
	import type { ShellApi, WorkspaceRenameCheck } from '../api-types.ts';
	import { languageLabel } from '../i18n.ts';

	let {
		api,
		fuselage,
		t,
		workspace,
		manifest_workspace,
		on_logo_change
	}: {
		api: ShellApi;
		fuselage: ShellFuselage;
		t: (key: string) => string;
		workspace: ShellBoot['workspace'];
		manifest_workspace?: ShellManifest['workspace'] | undefined;
		on_logo_change?: ((logo: string | null) => void) | undefined;
	} = $props();

	const uid = $props.id();
	const displayNameId = `org-general-name-${uid}`;
	const logoInputId = `org-general-logo-${uid}`;
	const renameHandleId = `org-rename-handle-${uid}`;
	const renameConfirmId = `org-rename-confirm-${uid}`;

	const LOGO_MAX = 256 * 1024;
	const hasWorkspaceModel = $derived(fuselage.catalog['sys_workspace'] !== undefined);

	const WorkspaceRowAnswer = Schema.Struct({
		sys_workspace: Schema.Struct({
			rows: Schema.Array(
				Schema.Struct({
					id: Schema.String,
					revision: Schema.Number,
					name: Schema.NullOr(Schema.String)
				})
			),
			next: Schema.NullOr(Schema.String),
			total: Schema.Number
		})
	});

	const workspaceRow = $derived(
		hasWorkspaceModel
			? fuselage.native_query(
					{
						m: 'view',
						a: [
							{
								sys_workspace: {
									fields: ['id', 'revision', 'name'],
									limit: 1
								}
							}
						]
					},
					WorkspaceRowAnswer
				)
			: null
	);

	const savedRow = $derived(workspaceRow?.current?.sys_workspace.rows[0] ?? null);
	const savedName = $derived(savedRow?.name ?? '');
	const savedLogo = $derived(workspace.logo ?? null);

	let nameDraft = $state('');
	let nameTouched = $state(false);
	let logoDraft = $state<string | null>(null);
	let logoTouched = $state(false);

	watch(
		() => savedName,
		(next) => {
			if (!nameTouched) nameDraft = next;
		}
	);
	watch(
		() => savedLogo,
		(next) => {
			if (!logoTouched) logoDraft = next;
		}
	);

	const normalizedDraftName = $derived(nameDraft.trim());
	const nameDirty = $derived(hasWorkspaceModel && savedRow !== null && normalizedDraftName !== savedName);
	const logoDirty = $derived(workspace.organization === true && logoDraft !== savedLogo);
	const formDirty = $derived(nameDirty || logoDirty);

	type SaveState =
		| { readonly _tag: 'idle' }
		| { readonly _tag: 'saving' }
		| { readonly _tag: 'error'; readonly message: string };
	let saveState = $state<SaveState>({ _tag: 'idle' });

	function pickLogo(file: File | undefined): void {
		if (file === undefined) return;
		const reader = new FileReader();
		reader.onload = () => {
			const url = String(reader.result);
			if (!/^data:image\/(png|svg\+xml|webp|jpeg);base64,/.test(url) || url.length > LOGO_MAX) {
				saveState = {
					_tag: 'error',
					message: t('The logo must be a PNG, SVG, WebP or JPEG image of at most 256 KiB.')
				};
				return;
			}
			saveState = { _tag: 'idle' };
			logoTouched = true;
			logoDraft = url;
		};
		reader.readAsDataURL(file);
	}

	function resetGeneral(): void {
		nameDraft = savedName;
		nameTouched = false;
		logoDraft = savedLogo;
		logoTouched = false;
		saveState = { _tag: 'idle' };
	}

	const saveGeneral = Effect.fn('GeneralSettings.save')(function* () {
		if (!formDirty || saveState._tag === 'saving') return;
		saveState = { _tag: 'saving' };
		const nextName = normalizedDraftName === '' ? null : normalizedDraftName;
		const row = savedRow;
		const shouldSaveName = nameDirty && row !== null;
		const shouldSaveLogo = logoDirty;
		if (shouldSaveName) {
			const nameRes = yield* Effect.result(
				fuselage.native_act({
					'sys_workspace.update': [
						{
							target: { id: WORKSPACE_SETTINGS_ID, revision: row.revision },
							set: { name: nextName }
						}
					]
				})
			);
			if (nameRes._tag === 'Failure') {
				saveState = { _tag: 'error', message: nameRes.failure.message };
				return;
			}
			if (nameRes.success.kind !== 'committed') {
				saveState = {
					_tag: 'error',
					message: t('Workspace details could not be saved. Try again.')
				};
				return;
			}
			const refreshed = yield* Effect.result(fuselage.refresh());
			if (refreshed._tag === 'Failure') {
				yield* Effect.logWarning('GeneralSettings: failed to refresh workspace row', refreshed.failure);
			}
			nameTouched = false;
		}
		if (shouldSaveLogo) {
			const logoRes = yield* Effect.result(api.organization(logoDraft));
			if (logoRes._tag === 'Failure') {
				saveState = { _tag: 'error', message: logoRes.failure.message };
				return;
			}
			logoTouched = false;
			logoDraft = logoRes.success.logo;
			on_logo_change?.(logoRes.success.logo);
		}
		saveState = { _tag: 'idle' };
		toast.success(t('Workspace settings saved.'));
	});

	// ── Guarded workspace address rename dialog (Colony host-layer route) ──
	const renameUrl = $derived(workspace.organization_rename_url ?? null);
	const currentAddress = $derived.by(() => {
		if (typeof location !== 'undefined' && location.origin !== 'null') return location.origin;
		return workspace.handle ?? workspace.name;
	});

	type RenameCheckState =
		| { readonly _tag: 'idle' }
		| { readonly _tag: 'checking'; readonly handle: string }
		| { readonly _tag: 'checked'; readonly handle: string; readonly result: WorkspaceRenameCheck }
		| { readonly _tag: 'error'; readonly handle: string; readonly message: string };
	type RenameSubmitState =
		| { readonly _tag: 'idle' }
		| { readonly _tag: 'submitting' }
		| { readonly _tag: 'error'; readonly message: string };

	let renameOpen = $state(false);
	let renameHandle = $state('');
	let renameConfirm = $state('');
	let renameCheck = $state<RenameCheckState>({ _tag: 'idle' });
	let renameSubmit = $state<RenameSubmitState>({ _tag: 'idle' });

	const normalizedRenameHandle = $derived(renameHandle.trim().toLowerCase());
	const availableCheck = $derived(
		renameCheck._tag === 'checked' &&
			renameCheck.handle === normalizedRenameHandle &&
			renameCheck.result.available
			? renameCheck.result
			: null
	);
	const canSubmitRename = $derived(
		availableCheck !== null &&
			renameConfirm.trim().toLowerCase() === availableCheck.handle &&
			renameSubmit._tag !== 'submitting'
	);

	function openRenameDialog(): void {
		renameHandle = '';
		renameConfirm = '';
		renameCheck = { _tag: 'idle' };
		renameSubmit = { _tag: 'idle' };
		renameOpen = true;
	}

	function closeRenameDialog(): void {
		if (renameSubmit._tag === 'submitting') return;
		renameOpen = false;
	}

	$effect(() => {
		if (!renameOpen || renameUrl === null) return;
		const candidate = normalizedRenameHandle;
		if (candidate === '') {
			renameCheck = { _tag: 'idle' };
			return;
		}
		renameCheck = { _tag: 'checking', handle: candidate };
		let cancelled = false;
		const timer = setTimeout(() => {
			if (cancelled) return;
			fork(
				api.rename_workspace_check(renameUrl, candidate).pipe(
					Effect.match({
						onSuccess: (result) => {
							if (!cancelled && normalizedRenameHandle === candidate) {
								renameCheck = { _tag: 'checked', handle: candidate, result };
							}
						},
						onFailure: (error) => {
							if (!cancelled && normalizedRenameHandle === candidate) {
								renameCheck = { _tag: 'error', handle: candidate, message: error.message };
							}
						}
					})
				)
			);
		}, 250);
		return () => {
			cancelled = true;
			clearTimeout(timer);
		};
	});

	const submitRename = Effect.fn('GeneralSettings.rename')(function* () {
		if (renameUrl === null || availableCheck === null || !canSubmitRename) return;
		renameSubmit = { _tag: 'submitting' };
		const res = yield* Effect.result(
			api.rename_workspace(renameUrl, availableCheck.handle, workspace.handle)
		);
		if (res._tag === 'Failure') {
			renameSubmit = { _tag: 'error', message: res.failure.message };
			return;
		}
		location.assign(res.success.redirect);
	});

	// ── Read-only source metadata summary ──
	const compiledLanguages = $derived(
		(workspace.languages ?? manifest_workspace?.languages ?? [workspace.locale])
			.map((code) => languageLabel(code))
			.join(', ')
	);
	const themeSummary = $derived.by(() => {
		const theme = manifest_workspace?.theme;
		const palette = theme?.palette ?? 'warm';
		const accent = theme?.accent ?? 'orange';
		const radius = theme?.radius ?? 'default';
		const cap = (s: string) => (s.startsWith('#') ? s : s.charAt(0).toUpperCase() + s.slice(1));
		return `${t(cap(palette))} · ${cap(accent)} · ${t(cap(radius))}`;
	});
</script>

<form
	class="flex h-full min-h-0 flex-1 flex-col gap-3"
	data-general-settings
	onsubmit={(event) => {
		event.preventDefault();
		fork(saveGeneral());
	}}
>
	<Scroll name="general-settings" size="fill" layout="stack" gap="md">
		<div class="flex max-w-3xl flex-col gap-4">
			<!-- Identity & Branding (unified single-save) -->
			<section class="flex flex-col gap-4 rounded-lg border border-border bg-card p-4">
				<div class="flex flex-col gap-0.5">
					<h3 class="text-sm font-medium text-foreground">{t('Identity & branding')}</h3>
					<p class="text-meta">
						{t('Shown in the sidebar, page titles, and emails. Changes take effect immediately.')}
					</p>
				</div>

				{#if hasWorkspaceModel}
					{#if workspaceRow?.error !== undefined}
						<p role="alert" class="text-sm text-destructive">{workspaceRow.error.message}</p>
					{/if}
					<FieldControl
						id={displayNameId}
						label={t('Display name')}
						help={t('Leave blank to display the workspace handle.')}
					>
						<Input
							id={displayNameId}
							class="h-8 max-w-md"
							value={nameDraft}
							placeholder={workspace.handle ?? workspace.name}
							disabled={saveState._tag === 'saving' || workspaceRow?.loading === true}
							oninput={(event) => {
								nameTouched = true;
								nameDraft = event.currentTarget.value;
							}}
							data-general-display-name
						/>
					</FieldControl>
				{/if}

				{#if workspace.organization === true}
					<div class="flex flex-col gap-1.5 text-sm">
						<span class="text-label">{t('Logo')}</span>
						<p class="text-meta">{t('PNG, SVG, WebP or JPEG up to 256 KiB.')}</p>
						<div class="flex flex-wrap items-center gap-3 pt-1">
							{#if logoDraft !== null}
								<img
									src={logoDraft}
									alt={t('Logo')}
									class="size-10 shrink-0 rounded-md border border-border bg-background object-contain p-1"
									data-general-logo-preview
								/>
							{:else}
								<div
									class="grid size-10 shrink-0 place-items-center rounded-md border border-dashed border-border text-muted-foreground"
								>
									<Icon name="lucide:image" class="size-4" />
								</div>
							{/if}
							<input
								id={logoInputId}
								type="file"
								accept="image/png,image/svg+xml,image/webp,image/jpeg"
								aria-label={t('Logo')}
								disabled={saveState._tag === 'saving'}
								class="text-xs file:mr-2 file:rounded-md file:border file:border-border file:bg-secondary file:px-2.5 file:py-1 file:text-xs file:font-medium file:text-foreground hover:file:bg-muted"
								onchange={(event) => pickLogo(event.currentTarget.files?.[0])}
							/>
							{#if logoDraft !== null}
								<Button
									type="button"
									variant="ghost"
									disabled={saveState._tag === 'saving'}
									onclick={() => {
										logoTouched = true;
										logoDraft = null;
									}}
								>
									{t('Remove logo')}
								</Button>
							{/if}
						</div>
					</div>
				{/if}

				{#if saveState._tag === 'error'}
					<p role="alert" class="text-sm text-destructive">{saveState.message}</p>
				{/if}
			</section>

			<!-- Workspace address (handle) -->
			<section
				class="flex flex-col gap-3 rounded-lg border border-border bg-card p-4"
				data-workspace-address
			>
				<div class="flex flex-wrap items-start justify-between gap-3">
					<div class="min-w-0 flex-1">
						<h3 class="text-sm font-medium text-foreground">{t('Workspace address')}</h3>
						<p class="mt-1 font-mono text-xs text-foreground [overflow-wrap:break-word]">
							{currentAddress}
						</p>
						<p class="mt-1 text-meta">
							{t('The handle used in workspace URLs, webhook endpoints, and member sign-in.')}
						</p>
					</div>
					{#if renameUrl !== null}
						<Button
							type="button"
							variant="outline"
							class="shrink-0"
							onclick={openRenameDialog}
							data-open-rename-dialog
						>
							{t('Change workspace address…')}
						</Button>
					{/if}
				</div>
			</section>

			<!-- Fixed in workspace source -->
			<section
				class="flex flex-col gap-3 rounded-lg border border-border bg-muted/20 p-4"
				data-fixed-in-source
			>
				<div class="flex flex-wrap items-center justify-between gap-2">
					<h3 class="text-sm font-medium text-foreground">{t('Fixed in workspace source')}</h3>
					<Badge variant="outline">{t('Read-only from source')}</Badge>
				</div>
				<p class="text-meta">
					{t(
						'Defined in workspace source because dates, financial records, translations, and visual tokens depend on them.'
					)}
				</p>
				<Grid minimum="compact" gap="md" class="pt-1">
					<div class="flex min-w-0 flex-col gap-0.5 text-sm">
						<span class="text-meta">{t('Locale')}</span>
						<span class="font-mono text-xs text-foreground">{workspace.locale}</span>
					</div>
					<div class="flex min-w-0 flex-col gap-0.5 text-sm">
						<span class="text-meta">{t('Time zone')}</span>
						<span class="font-mono text-xs text-foreground">{workspace.tz}</span>
					</div>
					<div class="flex min-w-0 flex-col gap-0.5 text-sm">
						<span class="text-meta">{t('Default currency')}</span>
						<span class="font-mono text-xs text-foreground">
							{manifest_workspace?.currency ?? '—'}
						</span>
					</div>
					<div class="flex min-w-0 flex-col gap-0.5 text-sm">
						<span class="text-meta">{t('Compiled languages')}</span>
						<span class="text-xs text-foreground">{compiledLanguages}</span>
					</div>
					<div class="flex min-w-0 flex-col gap-0.5 text-sm">
						<span class="text-meta">{t('Theme')}</span>
						<span class="text-xs text-foreground">{themeSummary}</span>
					</div>
				</Grid>
			</section>
		</div>
	</Scroll>

	{#if hasWorkspaceModel || workspace.organization === true}
		<Cluster gap="sm" justify="end" class="shrink-0 border-t border-border pt-3">
			{#if formDirty}
				<Button
					type="button"
					variant="ghost"
					disabled={saveState._tag === 'saving'}
					onclick={resetGeneral}
				>
					{t('Reset')}
				</Button>
			{/if}
			<Button type="submit" disabled={!formDirty || saveState._tag === 'saving'} data-general-save>
				{#if saveState._tag === 'saving'}<Spinner class="size-3.5" />{/if}
				<SteadyLabel
					text={saveState._tag === 'saving' ? t('Saving…') : t('Save')}
					other={saveState._tag === 'saving' ? t('Save') : t('Saving…')}
				/>
			</Button>
		</Cluster>
	{/if}
</form>

<!-- Guarded Change workspace address dialog -->
<Dialog.Root
	open={renameOpen}
	on_open_change={(next) => {
		if (!next) closeRenameDialog();
	}}
>
	<Dialog.Content class="max-w-lg" data-rename-workspace-dialog>
		<Dialog.Header>
			<Dialog.Title>{t('Change workspace address')}</Dialog.Title>
			<Dialog.Description>
				{t('Choose a new handle for this workspace. Review the effects before confirming.')}
			</Dialog.Description>
		</Dialog.Header>
		<form
			class="flex flex-col gap-4"
			onsubmit={(event) => {
				event.preventDefault();
				fork(submitRename());
			}}
		>
			<Stack gap="sm">
				<FieldControl id={renameHandleId} label={t('New workspace handle')} required>
					<Input
						id={renameHandleId}
						class="h-8 font-mono"
						autocomplete="off"
						autocapitalize="none"
						autocorrect="off"
						placeholder={t('e.g. acme-ops')}
						disabled={renameSubmit._tag === 'submitting'}
						bind:value={renameHandle}
						data-rename-handle-input
					/>
				</FieldControl>
				<div class="min-h-5 text-xs" role="status" data-rename-availability>
					{#if renameCheck._tag === 'checking'}
						<Inline gap="xs" align="center" class="text-muted-foreground">
							<Spinner class="size-3" />
							<span>{t('Checking availability…')}</span>
						</Inline>
					{:else if renameCheck._tag === 'error'}
						<span class="text-destructive">{renameCheck.message}</span>
					{:else if renameCheck._tag === 'checked' && renameCheck.handle === normalizedRenameHandle}
						{#if renameCheck.result.available}
							<span class="text-tone-success-text">
								{t('Available: {url}').replace('{url}', renameCheck.result.url)}
							</span>
						{:else if renameCheck.result.reason === 'unchanged'}
							<span class="text-muted-foreground">
								{t('This is already the workspace’s current handle.')}
							</span>
						{:else if renameCheck.result.reason === 'taken'}
							<span class="text-destructive">
								{t('That handle is already in use.')}
							</span>
						{:else}
							<span class="text-destructive">
								{t('Use lowercase letters, numbers, and single hyphens.')}
							</span>
						{/if}
					{/if}
				</div>
			</Stack>

			<div class="rounded-md border border-border bg-muted/30 p-3 text-xs">
				<p class="font-medium text-foreground">{t('What happens when you rename')}</p>
				<ul class="mt-2 list-disc space-y-1 pl-4 text-muted-foreground">
					<li>{t('Old URL, API keys, and webhooks keep forwarding for 7 days.')}</li>
					<li>{t('Connected OAuth integrations stay paired automatically.')}</li>
					<li>{t('Active sessions switch to the new workspace address.')}</li>
				</ul>
			</div>

			{#if availableCheck !== null}
				<FieldControl
					id={renameConfirmId}
					label={t('Type {handle} to confirm').replace('{handle}', availableCheck.handle)}
					required
				>
					<Input
						id={renameConfirmId}
						class="h-8 font-mono"
						autocomplete="off"
						autocapitalize="none"
						autocorrect="off"
						placeholder={availableCheck.handle}
						disabled={renameSubmit._tag === 'submitting'}
						bind:value={renameConfirm}
						data-rename-confirm-input
					/>
				</FieldControl>
			{/if}

			{#if renameSubmit._tag === 'error'}
				<p role="alert" class="text-sm text-destructive">{renameSubmit.message}</p>
			{/if}

			<Dialog.Footer>
				<Button
					type="button"
					variant="outline"
					disabled={renameSubmit._tag === 'submitting'}
					onclick={closeRenameDialog}
				>
					{t('Cancel')}
				</Button>
				<Button type="submit" disabled={!canSubmitRename} data-rename-submit>
					{#if renameSubmit._tag === 'submitting'}<Spinner class="size-3.5" />{/if}
					<SteadyLabel
						text={renameSubmit._tag === 'submitting'
							? t('Renaming…')
							: t('Change address')}
						other={renameSubmit._tag === 'submitting'
							? t('Change address')
							: t('Renaming…')}
					/>
				</Button>
			</Dialog.Footer>
		</form>
	</Dialog.Content>
</Dialog.Root>
