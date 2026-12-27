<!--
	Settings → Organization → Access (`/workspace/organization/access`):
	1. Consolidated self sign-up switch (`setSignup`, moved out of People → Invitations), showing
	   declared verification channels, clickable assigned policy chips → Policy Inspector, and
	   bot-check status (or quiet Invite-only note).
	2. Session lifetime (`session_days`) presets + live plain-English preview + gentle warnings on 1d / 90d.
	3. Invitation expiry (`invitation_days`) presets + live example expiry date.
	4. Subtle destructive bottom row: "Sign out all members" (`endAllSessions`) with confirmation
	   dialog defaulting "Keep my current session signed in" checked.
-->
<script lang="ts">
	import { Effect } from 'effect';
	import { fork } from '@norbital-ai/ui/effect';
	import { create_switch, watch } from '@norbital-ai/ui/behaviors';
	import {
		Badge,
		Button,
		Checkbox,
		Dialog,
		Icon,
		Spinner,
		SteadyLabel,
		toast
	} from '@norbital-ai/ui';
	import { Cluster, Inline, Scroll, Stack } from '@norbital-ai/ui/layout';
	import type { Json } from '../../decl/values.ts';
	import type { AccessSettings } from '../../protocol/shell-schemas.ts';
	import type { ShellBoot, ShellManifest } from '../nav.ts';
	import type { Settings } from './data.ts';

	const SESSION_PRESETS = [1, 7, 14, 30, 90] as const;
	const INVITATION_PRESETS = [1, 3, 7, 14, 30] as const;
	const DAY_MS = 86_400_000;

	let {
		t,
		locale,
		workspace,
		manifest_workspace,
		settings,
		on_op,
		on_inspect_policy
	}: {
		t: (key: string) => string;
		locale: string;
		workspace: Pick<ShellBoot['workspace'], 'tz'>;
		manifest_workspace?: ShellManifest['workspace'] | undefined;
		settings: Pick<Settings, 'access' | 'signup' | 'policy_catalogue'>;
		on_op: (name: string, input: { [key: string]: Json | undefined }) => Effect.Effect<Json | undefined>;
		on_inspect_policy: (name: string) => void;
	} = $props();

	let sessionDays = $state(7);
	let invitationDays = $state(7);
	let dirtyTouched = $state(false);
	let savingAccess = $state(false);
	let togglingSignup = $state(false);

	watch(
		() => settings.access,
		(saved: AccessSettings) => {
			if (!dirtyTouched) {
				sessionDays = saved.session_days;
				invitationDays = saved.invitation_days;
			}
		}
	);

	const sessionOptions = $derived(
		[...new Set<number>([...SESSION_PRESETS, settings.access.session_days])].sort((a, b) => a - b)
	);
	const invitationOptions = $derived(
		[...new Set<number>([...INVITATION_PRESETS, settings.access.invitation_days])].sort(
			(a, b) => a - b
		)
	);
	const isDirty = $derived(
		sessionDays !== settings.access.session_days ||
			invitationDays !== settings.access.invitation_days
	);

	const dateFormatter = $derived(
		new Intl.DateTimeFormat(locale, {
			dateStyle: 'medium',
			timeZone: workspace.tz
		})
	);
	const daysLabel = (days: number) =>
		days === 1 ? t('1 day') : t('{n} days').replace('{n}', String(days));
	const exampleExpiryDate = $derived(
		dateFormatter.format(new Date(Date.now() + invitationDays * DAY_MS))
	);

	// Signup metadata: assigned policies from policy_catalogue (fallback to manifest), challenge flag from manifest.
	const signupPolicies = $derived.by(() => {
		const fromCatalogue = settings.policy_catalogue
			.filter((policy) => policy.used_by.signup)
			.map((policy) => policy.name);
		if (fromCatalogue.length > 0) return fromCatalogue;
		return manifest_workspace?.signup?.policies ?? [];
	});
	const signupChallenged = $derived(manifest_workspace?.signup?.challenge === true);
	const signupViaText = $derived(
		(settings.signup?.via ?? [])
			.map((via) => (via === 'email' ? t('Email') : t('Phone')))
			.join(' / ')
	);

	const signupSwitch = create_switch({
		checked: () => settings.signup?.open === true,
		disabled: () => togglingSignup || settings.signup === null,
		on_change: (next) => {
			if (togglingSignup) return;
			togglingSignup = true;
			fork(
				on_op('setSignup', { open: next }).pipe(
					Effect.ensuring(
						Effect.sync(() => {
							togglingSignup = false;
						})
					)
				)
			);
		}
	});

	function resetAccess(): void {
		dirtyTouched = false;
		sessionDays = settings.access.session_days;
		invitationDays = settings.access.invitation_days;
	}

	const saveAccess = Effect.fn('AccessSettings.save')(function* () {
		if (!isDirty || savingAccess) return;
		savingAccess = true;
		const res = yield* on_op('set_access', {
			invitation_days: invitationDays,
			session_days: sessionDays
		}).pipe(
			Effect.ensuring(
				Effect.sync(() => {
					savingAccess = false;
				})
			)
		);
		if (res !== undefined) {
			dirtyTouched = false;
			toast.success(t('Access settings saved.'));
		}
	});

	// ── Sign out all members dialog ──
	let signOutDialogOpen = $state(false);
	let keepCurrentSession = $state(true);
	let endingSessions = $state(false);

	const confirmEndAllSessions = Effect.fn('AccessSettings.endAllSessions')(function* () {
		if (endingSessions) return;
		endingSessions = true;
		const res = yield* on_op('endAllSessions', { keep_current: keepCurrentSession }).pipe(
			Effect.ensuring(
				Effect.sync(() => {
					endingSessions = false;
				})
			)
		);
		if (res !== undefined) {
			signOutDialogOpen = false;
			toast.success(
				keepCurrentSession
					? t('All other member sessions have been signed out.')
					: t('All member sessions have been signed out.')
			);
		}
	});
</script>

<form
	class="flex h-full min-h-0 flex-1 flex-col gap-3"
	data-access-settings
	onsubmit={(event) => {
		event.preventDefault();
		fork(saveAccess());
	}}
>
	<Scroll name="access-settings" size="fill" layout="stack" gap="md">
		<div class="flex max-w-3xl flex-col gap-4">
			<!-- Self sign-up admission -->
			<section
				class="flex flex-col gap-3 rounded-lg border border-border bg-card p-4"
				data-access-signup
			>
				{#if settings.signup !== null}
					<div class="flex flex-wrap items-start justify-between gap-3">
						<div class="min-w-0 flex-1">
							<h3 class="text-sm font-medium text-foreground">{t('Self sign-up')}</h3>
							<p class="mt-0.5 text-meta">
								{t('Allow newcomers to join this workspace without an invitation.')}
							</p>
						</div>
						<button
							{...signupSwitch.attrs()}
							aria-label={t('Newcomers may sign up')}
							disabled={togglingSignup}
							data-access-signup-switch
							class="inline-flex shrink-0 items-center gap-2 rounded-md text-xs font-medium text-foreground outline-hidden focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-50"
						>
							<span
								class={[
									'relative inline-flex h-5 w-9 shrink-0 items-center rounded-full transition-colors',
									settings.signup.open ? 'bg-primary' : 'bg-muted-foreground/30'
								]}
							>
								<span
									class={[
										'inline-block size-3.5 rounded-full bg-background transition-transform',
										settings.signup.open ? 'translate-x-4.5' : 'translate-x-1'
									]}
								></span>
							</span>
							<span class="min-w-[2rem] text-left">
								{settings.signup.open ? t('Open') : t('Closed')}
							</span>
						</button>
					</div>
					<div class="flex flex-wrap items-center gap-x-4 gap-y-2 border-t border-border/60 pt-3 text-xs">
						<Inline gap="xs" align="center">
							<span class="text-muted-foreground">{t('Via')}:</span>
							<span class="font-medium text-foreground">{signupViaText}</span>
						</Inline>
						{#if signupPolicies.length > 0}
							<Inline gap="xs" align="center" class="flex-wrap">
								<span class="text-muted-foreground">{t('Policies')}:</span>
								{#each signupPolicies as policy (policy)}
									<button
										type="button"
										onclick={() => on_inspect_policy(policy)}
										data-policy-chip={policy}
										class="inline-flex items-center gap-1 rounded-badge border border-border bg-muted/50 px-2 py-0.5 font-mono text-micro text-foreground transition-colors hover:border-border-active hover:bg-surface-hover focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-hidden"
									>
										{policy}
									</button>
								{/each}
							</Inline>
						{/if}
						{#if signupChallenged}
							<Badge variant="outline" class="gap-1 text-micro">
								<Icon name="lucide:shield-check" class="size-3" />
								{t('Bot check: Active')}
							</Badge>
						{/if}
					</div>
				{:else}
					<div class="flex items-start gap-3">
						<span class="grid size-8 shrink-0 place-items-center rounded-md border border-border bg-muted/40 text-muted-foreground">
							<Icon name="lucide:lock" class="size-4" />
						</span>
						<div class="min-w-0 flex-1">
							<h3 class="text-sm font-medium text-foreground">{t('Invite-only')}</h3>
							<p class="mt-0.5 text-meta">
								{t(
									'Self sign-up is not declared in workspace source. Only invited members may join this workspace.'
								)}
							</p>
						</div>
					</div>
				{/if}
			</section>

			<!-- Session lifetime -->
			<section
				class="flex flex-col gap-3 rounded-lg border border-border bg-card p-4"
				data-access-sessions
			>
				<Stack gap="xs">
					<h3 class="text-sm font-medium text-foreground">{t('Session duration')}</h3>
					<div class="flex flex-wrap gap-1.5" role="group" aria-label={t('Session duration')}>
						{#each sessionOptions as days (days)}
							{@const active = sessionDays === days}
							<button
								type="button"
								aria-pressed={active}
								data-session-preset={days}
								onclick={() => {
									dirtyTouched = true;
									sessionDays = days;
								}}
								class="min-h-8 rounded-md border px-3 text-xs font-medium tabular-nums transition-colors outline-hidden focus-visible:ring-2 focus-visible:ring-ring pointer-coarse:min-h-11 {active
									? 'border-primary bg-primary text-primary-foreground'
									: 'border-border-control bg-background text-foreground hover:bg-surface-hover'}"
							>
								{daysLabel(days)}
							</button>
						{/each}
					</div>
				</Stack>
				<p class="text-meta" data-session-preview>
					{t(
						'Active members stay signed in automatically. Anyone inactive for {days} is signed out. Applies to new sessions and existing sessions on their next daily refresh.'
					).replace('{days}', daysLabel(sessionDays))}
				</p>
				{#if sessionDays === 1}
					<div
						role="status"
						class="flex items-start gap-2 rounded-md border border-tone-warning-border bg-tone-warning-bg px-3 py-2 text-xs text-tone-warning-text"
						data-session-warning
					>
						<Icon name="lucide:triangle-alert" class="mt-0.5 size-4 shrink-0" />
						<span>{t('Frequent sign-ins: members will be asked to verify again after 1 day away.')}</span>
					</div>
				{:else if sessionDays >= 90}
					<div
						role="status"
						class="flex items-start gap-2 rounded-md border border-tone-warning-border bg-tone-warning-bg px-3 py-2 text-xs text-tone-warning-text"
						data-session-warning
					>
						<Icon name="lucide:triangle-alert" class="mt-0.5 size-4 shrink-0" />
						<span>
							{t(
								'Long-lived sessions on unattended devices remain signed in for up to {days} without activity.'
							).replace('{days}', daysLabel(sessionDays))}
						</span>
					</div>
				{/if}
			</section>

			<!-- Invitation expiry -->
			<section
				class="flex flex-col gap-3 rounded-lg border border-border bg-card p-4"
				data-access-invitations
			>
				<Stack gap="xs">
					<h3 class="text-sm font-medium text-foreground">{t('Invitation expiry')}</h3>
					<div class="flex flex-wrap gap-1.5" role="group" aria-label={t('Invitation expiry')}>
						{#each invitationOptions as days (days)}
							{@const active = invitationDays === days}
							<button
								type="button"
								aria-pressed={active}
								data-invitation-preset={days}
								onclick={() => {
									dirtyTouched = true;
									invitationDays = days;
								}}
								class="min-h-8 rounded-md border px-3 text-xs font-medium tabular-nums transition-colors outline-hidden focus-visible:ring-2 focus-visible:ring-ring pointer-coarse:min-h-11 {active
									? 'border-primary bg-primary text-primary-foreground'
									: 'border-border-control bg-background text-foreground hover:bg-surface-hover'}"
							>
								{daysLabel(days)}
							</button>
						{/each}
					</div>
				</Stack>
				<p class="text-meta tabular-nums" data-invitation-preview>
					{t('An invitation sent now expires on {date}.').replace('{date}', exampleExpiryDate)}
				</p>
			</section>

			<!-- Emergency sign-out -->
			<section
				class="flex flex-wrap items-center justify-between gap-3 rounded-lg border border-border bg-muted/20 p-4"
				data-access-sign-out-all
			>
				<div class="min-w-0 flex-1">
					<h3 class="text-sm font-medium text-foreground">{t('Active member sessions')}</h3>
					<p class="mt-0.5 text-meta">
						{t('Revoke workspace sessions across all browsers and apps. Members sign in again with a fresh code.')}
					</p>
				</div>
				<Button
					type="button"
					variant="outline"
					class="shrink-0 text-destructive hover:bg-tone-destructive-bg hover:text-tone-destructive-text"
					onclick={() => {
						keepCurrentSession = true;
						signOutDialogOpen = true;
					}}
					data-open-sign-out-all
				>
					{t('Sign out all members')}
				</Button>
			</section>
		</div>
	</Scroll>

	<Cluster gap="sm" justify="end" class="shrink-0 border-t border-border pt-3">
		{#if isDirty}
			<Button type="button" variant="ghost" disabled={savingAccess} onclick={resetAccess}>
				{t('Reset')}
			</Button>
		{/if}
		<Button type="submit" disabled={!isDirty || savingAccess} data-access-save>
			{#if savingAccess}<Spinner class="size-3.5" />{/if}
			<SteadyLabel
				text={savingAccess ? t('Saving…') : t('Save')}
				other={savingAccess ? t('Save') : t('Saving…')}
			/>
		</Button>
	</Cluster>
</form>

<!-- Sign out all members confirmation dialog -->
<Dialog.Root
	open={signOutDialogOpen}
	on_open_change={(next) => {
		if (!next && !endingSessions) signOutDialogOpen = false;
	}}
>
	<Dialog.Content class="max-w-md" data-sign-out-all-dialog>
		<Dialog.Header>
			<Dialog.Title>{t('Sign out all members?')}</Dialog.Title>
			<Dialog.Description>
				{t(
					'Every signed-in browser and device for this workspace will stop working within seconds. Members remain active and can sign back in with a new code.'
				)}
			</Dialog.Description>
		</Dialog.Header>
		<label class="flex items-start gap-2.5 text-sm">
			<Checkbox bind:checked={keepCurrentSession} disabled={endingSessions} />
			<span>{t('Keep my current session signed in')}</span>
		</label>
		<Dialog.Footer>
			<Button
				type="button"
				variant="outline"
				disabled={endingSessions}
				onclick={() => (signOutDialogOpen = false)}
			>
				{t('Cancel')}
			</Button>
			<Button
				type="button"
				variant="destructive"
				disabled={endingSessions}
				onclick={() => fork(confirmEndAllSessions())}
				data-confirm-sign-out-all
			>
				{#if endingSessions}<Spinner class="size-3.5" />{/if}
				{t('Sign out all members')}
			</Button>
		</Dialog.Footer>
	</Dialog.Content>
</Dialog.Root>
