<!--
	Install on phone dialog opened from the sidebar account menu: shows a scannable QR code pointing to
	`/install` for this workspace, a zero-CLS Copy link button, and a direct link to the install guide.
-->
<script lang="ts">
	import { onMount } from 'svelte';
	import { Button, Dialog, Icon, Qr, cn } from '@norbital-ai/ui';
	import { Stack } from '@norbital-ai/ui/layout';

	type CopyState =
		{ readonly _tag: 'idle' } | { readonly _tag: 'copied' } | { readonly _tag: 'failed' };

	let {
		workspace,
		install_url,
		on_open_guide,
		on_close,
		t
	}: {
		workspace: string;
		install_url: string;
		on_open_guide: () => void;
		on_close: () => void;
		t: (key: string) => string;
	} = $props();

	let copyState = $state<CopyState>({ _tag: 'idle' });
	let copyTimer: ReturnType<typeof setTimeout> | undefined;

	onMount(() => {
		return () => {
			if (copyTimer !== undefined) clearTimeout(copyTimer);
		};
	});

	async function copyLink(): Promise<void> {
		if (copyTimer !== undefined) {
			clearTimeout(copyTimer);
			copyTimer = undefined;
		}
		let ok = false;
		if (typeof navigator !== 'undefined' && navigator.clipboard?.writeText !== undefined) {
			try {
				await navigator.clipboard.writeText(install_url);
				ok = true;
			} catch (error) {
				console.warn('[fuselage] Clipboard write failed:', error);
			}
		}
		copyState = ok ? { _tag: 'copied' } : { _tag: 'failed' };
		copyTimer = setTimeout(() => {
			copyState = { _tag: 'idle' };
			copyTimer = undefined;
		}, 2500);
	}
</script>

<Dialog.Root
	open
	on_open_change={(open) => {
		if (!open) on_close();
	}}
>
	<Dialog.Content class="max-w-sm">
		<Dialog.Header>
			<Dialog.Title>{t('Install on phone')}</Dialog.Title>
			<Dialog.Description>
				{t(
					'Scan with your phone camera to install this workspace as an app. Instructions adapt automatically for iPhone and Android.'
				)}
			</Dialog.Description>
		</Dialog.Header>
		<Stack gap="md" align="center" class="py-2 text-center">
			{#if workspace.trim() !== ''}
				<p class="max-w-full break-words text-xs font-medium text-foreground">{workspace}</p>
			{/if}
			<!-- Scanners need a white quiet zone, so the code stays on white in both themes. -->
			<div class="rounded-lg border border-border/60 bg-white p-3 shadow-xs">
				<Qr
					value={install_url}
					size={208}
					alt={t('QR code to install {workspace} on your phone').replace(
						'{workspace}',
						workspace.trim() || 'Norbital'
					)}
					class="block rounded-xs"
				/>
			</div>
			{#if copyState._tag === 'failed'}
				<p
					class="w-full select-all break-all rounded-md border border-border bg-muted/50 px-2.5 py-2 font-mono text-xs text-foreground"
				>
					{install_url}
				</p>
			{/if}
			<span class="sr-only" aria-live="polite">
				{#if copyState._tag === 'copied'}
					{t('Link copied')}
				{:else if copyState._tag === 'failed'}
					{t('Could not copy link')}
				{/if}
			</span>
		</Stack>
		<Dialog.Footer class="flex-col-reverse gap-2 sm:flex-row sm:justify-end">
			<Button
				type="button"
				variant="outline"
				class="min-h-11 touch-manipulation sm:min-h-9"
				onclick={() => void copyLink()}
				data-install-dialog-copy
			>
				<span class="grid place-items-center">
					<span
						class={cn(
							'col-start-1 row-start-1 inline-flex items-center justify-center gap-1.5',
							copyState._tag !== 'idle' && 'invisible'
						)}
						aria-hidden={copyState._tag !== 'idle'}
					>
						<Icon name="lucide:copy" class="size-3.5 shrink-0" />
						<span>{t('Copy link')}</span>
					</span>
					<span
						class={cn(
							'col-start-1 row-start-1 inline-flex items-center justify-center gap-1.5',
							copyState._tag !== 'copied' && 'invisible'
						)}
						aria-hidden={copyState._tag !== 'copied'}
					>
						<Icon name="lucide:check" class="size-3.5 shrink-0 text-success" />
						<span>{t('Link copied')}</span>
					</span>
					<span
						class={cn(
							'col-start-1 row-start-1 inline-flex items-center justify-center gap-1.5',
							copyState._tag !== 'failed' && 'invisible'
						)}
						aria-hidden={copyState._tag !== 'failed'}
					>
						<Icon name="lucide:info" class="size-3.5 shrink-0 text-destructive" />
						<span>{t('Could not copy link')}</span>
					</span>
				</span>
			</Button>
			<Button
				type="button"
				class="min-h-11 touch-manipulation sm:min-h-9"
				onclick={() => {
					on_close();
					on_open_guide();
				}}
				data-install-dialog-guide
			>
				<Icon name="lucide:smartphone" class="size-3.5 shrink-0" />
				<span>{t('Open install guide')}</span>
			</Button>
		</Dialog.Footer>
	</Dialog.Content>
</Dialog.Root>
