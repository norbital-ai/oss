<!--
	The device wall (`requires` on an app): until every permission the app declares is granted on this device, the app's
	pages are replaced by what is missing, why, and the one way to allow it — the browser's prompt, or the phone's
	settings once refused. Rechecked every few seconds and whenever the page comes back, so returning from Settings opens
	the app without a reload.
-->
<script lang="ts">
	import { Effect, Schedule, Stream } from 'effect';
	import { attach, fork } from '@norbital-ai/ui/effect';
	import type { Snippet } from 'svelte';
	import { Badge, Button, Icon, toast } from '@norbital-ai/ui';
	import { Center, Inline, Scroll, Stack } from '@norbital-ai/ui/layout';
	import type { DeviceRequirement } from '../decl/runtime/app.ts';
	import type { DeviceAccess, DeviceAccessState } from './device-access.ts';

	let {
		requires,
		access,
		native,
		t,
		children
	}: {
		requires: readonly DeviceRequirement[];
		access: DeviceAccess;
		native: boolean;
		t: (key: string) => string;
		children: Snippet;
	} = $props();

	const COPY: { [R in DeviceRequirement]: { icon: string; label: string; why: string } } = $derived(
		{
			location: {
				icon: 'lucide:map-pin',
				label: 'Location',
				why: 'This app uses where you are while it is open.'
			},
			'location:background': {
				icon: 'lucide:navigation',
				label: 'Location, always',
				why: native
					? 'Choose “Always” (iOS) or “Allow all the time” (Android) so your position is shared while the app is in the background.'
					: 'Your position is shared while this page stays open. Install the app to share it in the background.'
			},
			notifications: {
				icon: 'lucide:bell',
				label: 'Notifications',
				why: 'New assignments and changes reach you even when the app is closed.'
			},
			camera: {
				icon: 'lucide:camera',
				label: 'Camera',
				why: 'This app takes photos or recognises faces with the camera.'
			}
		}
	);

	let states = $state<Partial<Record<DeviceRequirement, DeviceAccessState>>>({});
	let busy = $state<DeviceRequirement | null>(null);
	const refresh = Effect.gen(function* () {
		const pairs = yield* Effect.forEach(requires, (requirement) =>
			access.check(requirement).pipe(Effect.map((state) => [requirement, state] as const))
		);
		states = Object.fromEntries(pairs);
	});
	const missing = $derived(
		requires.filter((requirement) => states[requirement]?.state !== 'granted')
	);
	const checked = $derived(requires.every((requirement) => states[requirement] !== undefined));
	const checkDevice = attach(() =>
		Effect.all(
			[
				refresh.pipe(Effect.repeat(Schedule.spaced('3 seconds'))),
				Stream.fromEventListener(document, 'visibilitychange').pipe(
					Stream.runForEach(() => (document.visibilityState === 'visible' ? refresh : Effect.void))
				)
			],
			{ concurrency: 'unbounded', discard: true }
		)
	);
	function allow(requirement: DeviceRequirement): void {
		busy = requirement;
		const state = states[requirement];
		fork(
			(state?.state === 'denied' && state.settings
				? access.open_settings(requirement)
				: access.request(requirement)
			).pipe(
				Effect.catchTag('DeviceAccessFailure', (error) =>
					Effect.sync(() => {
						toast.error(error.message);
					})
				),
				Effect.ensuring(
					Effect.sync(() => {
						busy = null;
					})
				),
				Effect.andThen(refresh)
			)
		);
	}
</script>

<span hidden {@attach checkDevice}></span>

{#if checked && missing.length === 0}
	{@render children()}
{:else if checked}
	<Scroll name={t('Allow access to continue')} size="fill">
		<Center class="min-h-full p-6" data-device-wall>
			<Stack gap="lg" class="w-full max-w-md rounded-lg border bg-card p-6">
				<Stack gap="xs">
					<h2 class="text-subhead">{t('Allow access to continue')}</h2>
					<p class="text-sm text-muted-foreground">
						{t('This app needs the following on this device. It opens as soon as each is allowed.')}
					</p>
				</Stack>
				<Stack as="ul" gap="md">
					{#each requires as r (r)}
						{@const s = states[r]}
						<li data-requirement={r} data-state={s?.state}>
							<Inline gap="sm" align="start">
								<span class="grid size-9 shrink-0 place-items-center rounded-lg bg-muted"
									><Icon name={COPY[r].icon} class="size-4" /></span
								>
								<Stack gap="xs" size="fill">
									<Inline gap="xs" justify="between">
										<p class="text-sm font-medium">{t(COPY[r].label)}</p>
										{#if s?.state === 'granted'}<Badge variant="success">{t('Allowed')}</Badge>
										{:else if s?.state === 'unsupported'}<Badge variant="outline"
												>{t('Not available here')}</Badge
											>
										{:else}<Badge variant="warning">{t('Needed')}</Badge>{/if}
									</Inline>
									<p class="text-xs text-muted-foreground">{t(COPY[r].why)}</p>
									{#if s?.state === 'prompt' || (s?.state === 'denied' && s.settings)}
										<Button class="self-start" disabled={busy !== null} onclick={() => allow(r)}>
											{t(s.state === 'denied' ? 'Open settings' : 'Allow')}
										</Button>
									{:else if s?.state === 'denied'}
										<p class="text-xs">
											{t(
												'Blocked in this browser. Allow it in the site settings (the icon beside the address), then return here.'
											)}
										</p>
									{:else if s?.state === 'unsupported'}
										<p class="text-xs">
											{t(
												'This browser cannot provide it. Open this app on a phone or in another browser.'
											)}
										</p>
									{/if}
								</Stack>
							</Inline>
						</li>
					{/each}
				</Stack>
			</Stack>
		</Center>
	</Scroll>
{/if}
