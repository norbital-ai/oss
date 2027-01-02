<!--
@component
A mobile number proven on the page: the number and "Send code" side by side; the six-digit code opens in a popover
beneath them, and the sixth digit verifies. `session` sends and checks the code (a Fuselage page passes `fuselage.session`,
which signs the viewer in, signing a newcomer up where the workspace allows it, and reloads the page as them).
-->
<script lang="ts" module>
	import type { UiContext } from '../client/contract.js';
	import type { Effect as EffectType } from 'effect';
	type Said = EffectType.Effect<void, { readonly message: string }>;
	/** What sends a code to a number and proves it. */
	export type CodeSession = {
		send_code(address: string): Said;
		verify(address: string, code: string): Said;
	};
	/** The props of `PhoneVerify`. */
	export interface PhoneVerifyProps {
		/** The page context (`ctx`), passed whole. */
		ctx: UiContext;
		/** Sends the code and checks it; a Fuselage page passes `fuselage.session`. A failure's `message` shows under the field. */
		session: CodeSession;
		/** The number's label; the kit's "Mobile number" by default. */
		label?: string;
		/** The phone input's `id` (default `phone-verify`). */
		id?: string;
	}
</script>

<script lang="ts">
	import { Effect, FiberHandle } from 'effect';
	import { attach, fork } from '../effect/index.js';
	import { Cluster, Stack } from '../layout/index.js';
	import { Button, Label, Spinner } from '../primitives/index.js';
	import * as Popover from '../primitives/popover/index.js';
	import { ui_text } from '../primitives/utils.js';
	import PhoneInput from '../kinds/phone-input.svelte';
	import PinInput from './pin-input.svelte';

	let { ctx, session, label, id = 'phone-verify' }: PhoneVerifyProps = $props();
	const t = ui_text();

	type VerifyState =
		| {
				readonly phase: 'phone';
				readonly sending: boolean;
				readonly error: string | null;
		  }
		| {
				readonly phase: 'verify';
				readonly sent_to: string;
				readonly popover_open: boolean;
				readonly code: string;
				readonly busy: 'idle' | 'resending' | 'verifying';
				readonly error: string | null;
		  };

	let phone = $state<string | null>(null);
	let verifyState = $state<VerifyState>({ phase: 'phone', sending: false, error: null });
	let row = $state<HTMLElement | null>(null);

	const busy = $derived(
		verifyState.phase === 'phone' ? verifyState.sending : verifyState.busy !== 'idle'
	);
	const phoneError = $derived(verifyState.phase === 'phone' ? verifyState.error : null);
	const verifyError = $derived(verifyState.phase === 'verify' ? verifyState.error : null);
	const popoverOpen = $derived(verifyState.phase === 'verify' && verifyState.popover_open);

	let request: FiberHandle.FiberHandle | undefined;
	const lifetime = attach(() =>
		Effect.gen(function* () {
			request = yield* FiberHandle.make();
			yield* Effect.addFinalizer(() =>
				Effect.sync(() => {
					request = undefined;
				})
			);
			yield* Effect.never;
		})
	);
	const runRequest = (work: Said, onSuccess: () => void, onFailure: (message: string) => void) => {
		if (request === undefined) return;
		fork(
			FiberHandle.run(
				request,
				work.pipe(
					Effect.tap(() => Effect.sync(onSuccess)),
					Effect.catch((failure) => Effect.sync(() => onFailure(failure.message)))
				)
			)
		);
	};
	function send() {
		if (phone === null || request === undefined || busy) return;
		const target = phone;
		if (verifyState.phase === 'phone') {
			verifyState = { phase: 'phone', sending: true, error: null };
			runRequest(
				session.send_code(target),
				() => {
					verifyState = {
						phase: 'verify',
						sent_to: target,
						popover_open: true,
						code: '',
						busy: 'idle',
						error: null
					};
				},
				(message) => {
					verifyState = { phase: 'phone', sending: false, error: message };
				}
			);
		} else {
			const sentTo = verifyState.sent_to;
			verifyState = { ...verifyState, busy: 'resending', error: null };
			runRequest(
				session.send_code(sentTo),
				() => {
					verifyState = {
						phase: 'verify',
						sent_to: sentTo,
						popover_open: true,
						code: '',
						busy: 'idle',
						error: null
					};
				},
				(message) => {
					if (verifyState.phase === 'verify' && verifyState.sent_to === sentTo) {
						verifyState = { ...verifyState, busy: 'idle', error: message };
					}
				}
			);
		}
	}
	function verify(submitted?: string) {
		if (verifyState.phase !== 'verify' || verifyState.busy !== 'idle' || request === undefined)
			return;
		const submittedCode = submitted ?? verifyState.code;
		if (submittedCode.length !== 6) return;
		const sentTo = verifyState.sent_to;
		verifyState = { ...verifyState, code: submittedCode, busy: 'verifying', error: null };
		runRequest(
			session.verify(sentTo, submittedCode),
			() => {
				verifyState = { phase: 'phone', sending: false, error: null };
			},
			(message) => {
				if (verifyState.phase === 'verify' && verifyState.sent_to === sentTo) {
					verifyState = { ...verifyState, code: '', busy: 'idle', error: message };
				}
			}
		);
	}
</script>

<Stack gap="sm">
	<Label for={id}>{label ?? t('mobileNumber')}</Label>
	<!-- a phone narrower than the number and its button puts the button beneath -->
	<div bind:this={row} {@attach lifetime}>
		<Cluster gap="sm" align="center">
			<div class="min-w-[min(100%,16rem)] flex-1">
				<PhoneInput
					{ctx}
					{id}
					value={phone}
					disabled={busy}
					invalid={phoneError !== null}
					on_change={(v) => {
						phone = typeof v === 'string' ? v : null;
						verifyState = { phase: 'phone', sending: false, error: null };
					}}
				/>
			</div>
			<Button
				disabled={phone === null || busy}
				onclick={() => {
					if (verifyState.phase === 'verify') verifyState = { ...verifyState, popover_open: true };
					else send();
				}}
			>
				{#if verifyState.phase === 'phone' && verifyState.sending}<Spinner
						class="h-4 w-4"
					/>{/if}{verifyState.phase === 'verify' ? t('enterCode') : t('send_code')}
			</Button>
		</Cluster>
	</div>
	{#if phoneError !== null}<p role="alert" class="text-sm text-destructive">{phoneError}</p>{/if}
</Stack>

<Popover.Root
	open={popoverOpen}
	on_open_change={(next) => {
		if (verifyState.phase === 'verify') verifyState = { ...verifyState, popover_open: next };
	}}
>
	<Popover.Content custom_anchor={row} side="bottom" align="start" same_width side_offset={8}>
		<Stack gap="md">
			<Stack gap="xs">
				<p class="text-sm font-semibold">{t('enterCode')}</p>
				<p class="text-caption">
					{t('codeSent').replace(
						'{phone}',
						verifyState.phase === 'verify' ? verifyState.sent_to : ''
					)}
				</p>
			</Stack>
			<PinInput
				aria-label={t('code')}
				value={verifyState.phase === 'verify' ? verifyState.code : ''}
				on_value_change={(next) => {
					if (verifyState.phase === 'verify') verifyState = { ...verifyState, code: next };
				}}
				disabled={busy}
				aria-invalid={verifyError !== null}
				on_complete={verify}
			/>
			{#if verifyError !== null}<p role="alert" class="text-sm text-destructive">
					{verifyError}
				</p>{/if}
			<Button
				class="w-full"
				disabled={verifyState.phase !== 'verify' || verifyState.code.length !== 6 || busy}
				onclick={() => verify()}
			>
				{#if busy}<Spinner class="h-4 w-4" />{/if}{t('verify')}
			</Button>
			<Cluster gap="md" justify="between">
				<button
					type="button"
					disabled={busy}
					class="inline-flex items-center text-sm text-muted-foreground underline underline-offset-4 hover:text-foreground active:text-foreground pointer-coarse:min-h-11"
					onclick={send}
				>
					{t('resendCode')}
				</button>
				<button
					type="button"
					disabled={busy}
					class="inline-flex items-center text-sm text-muted-foreground underline underline-offset-4 hover:text-foreground active:text-foreground pointer-coarse:min-h-11"
					onclick={() => {
						verifyState = { phase: 'phone', sending: false, error: null };
					}}
				>
					{t('changeNumber')}
				</button>
			</Cluster>
		</Stack>
	</Popover.Content>
</Popover.Root>
