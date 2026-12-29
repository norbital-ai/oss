<!--
	The in-app agent panel: one conversation per tab, the transcript with each reply's receipts,
	a confirmation card for a held call, and the running turn's text as it streams. Posting answers at once; the turn
	runs after it, and everything it writes (the reply growing flush by flush, each tool call running then finished) is
	rows of the conversation's live transcript, patched in over the page's one live stream; the conversation list, each
	one's status and plan are a live read too. These reads share one stream. Enter sends (under a coarse
	pointer it is a new line and the Send button sends), Shift+Enter is a new line, Cmd/Ctrl+Enter sends now; the timer schedules a time and Send after task waits for completion,
	and what is scheduled lists above the composer (edit, remove). With triage each triaged row carries its state: "reading…"
	while pending (with respond-now), "responding" once admitted and its turn runs; every message that came in is
	shown, and consecutive ones not for the agent fold into one quiet block, collapsed to its count and last message; on a
	channel thread each reply names the messages it answers ("Replying to"). Files are attached with the paperclip, by paste
	or by drop (at most 8 files); each uploads to `/__fuselage/files/sys_conversation.inputs` as it is attached.
	The selector's footer switches conversation views (newest first): the member's own (Web UI) and one per envoy
	whose channel conversations they may read (automations' inference transcripts are the command center's); dots switch views, and Cmd/Ctrl+Right Arrow advances while search is focused;
	search filters every view at once (each count follows its matches). Only Web UI conversations are writable; delegated sub-agents live in the session rail (their tasks, live steps and answers),
	several working at once, one level deep; a message sent while a turn runs steers it, waiting in the queue until the step ends (edit, reorder, remove); the context meter reads the
	last reply's usage; the transcript follows its tail unless the reader scrolled up ("Latest" returns); a running turn
	stops (asked first) and a stopped one resumes; a draft plan is a collapsed card above the prompt (execute, delete), an
	executed plan a strip above the transcript (revise, delete), and a
	checkpoint one line across the transcript, opening to its summary. The session rail (the
	header's panel button, or the context meter) shows input, outputs, sub-agents and disclosures for the context, what the conversation changed,
	the work it left running in the background (its sub-agents and automation runs, each stoppable while it runs), and the connected MCP servers. The composer has no box: one top border.
	While a turn runs the accretion disc is the orb and an empty reply counts its seconds;
	what the model no longer reads (summarized into the latest checkpoint, or before an executed plan) is dimmed; the orb names the conversation's state; reasoning streams above the reply and stays on it, folded; a
	cut reply that no turn continues is marked interrupted; a divider names the model where it changed. Consecutive
	tool calls, sub-agent messages and reasoning fold into one "Worked for Ns" group whose rows (each event's own icon, what it did, on what,
	how long) open to tabs: the code it carried, highlighted, its input and its output (`Steps`); a failed row's icon is the alert, so the call that failed reads at a glance. Code blocks copy. The open conversation is the shell's `?agent=` (`on_conversation` reports a switch). The
	envoy tab heads its direct messages and each group chat by its name. For an administrator, a scale mark closes each triaged batch of messages; it opens to the
	decider's matrix (each message, its answer and verdict, the wait) and says when a decided reply is still to come. An
	envoy's channel conversation or an automation's transcript is read-only here: its transcript, a "Read-only —"
	notice where the composer was, and no controls at all.
-->
<script lang="ts">
	import { watch } from '@norbital-ai/ui/behaviors';
	import { getContext, onDestroy, type Snippet } from 'svelte';
	import AskFirst from './AskFirst.svelte';
	import { Chat } from './chat.svelte.ts';
	import Composer from './Composer.svelte';
	import { envoy_name } from './conversations.ts';
	import LiveVoiceStage from './LiveVoiceStage.svelte';
	import PanelHead from './PanelHead.svelte';
	import PlanCards from './PlanCards.svelte';
	import PreviewPane from './PreviewPane.svelte';
	import type { AgentProps } from './props.ts';
	import SessionRail from './SessionRail.svelte';
	import { SidePanel } from './side-panel.svelte.ts';
	import Transcript from './Transcript.svelte';
	import { VoiceSession, voice_host_from_chat } from './voice.svelte.ts';

	const props: AgentProps = $props();
	const { t } = $derived(props);
	// svelte-ignore state_referenced_locally
	const chat = new Chat(props);
	// svelte-ignore state_referenced_locally
	const ownedVoice = props.voice === undefined;
	// svelte-ignore state_referenced_locally
	const voice = props.voice ?? new VoiceSession(voice_host_from_chat(chat));
	onDestroy(voice.attach_chat(chat));
	if (ownedVoice) {
		onDestroy(() => void voice.stop());
	}
	const side = new SidePanel(chat);
	const { open } = chat;
	const lifetime = chat.acts.lifetime(chat.models.read);
	/** The plan that runs or ran, over the transcript; a draft waits in the composer's dock. */
	const plan = $derived(open.writable && !chat.drafting ? (open.current?.plan ?? null) : null);
	let dock_height = $state(0);

	// inside the shell's sheet the panel's header is the sheet's (one header: mark, title, conversations); the
	// sheet adds full screen and close, and its left edge resizes it
	const sheet = getContext<((header: Snippet | null) => void) | undefined>(
		Symbol.for('ui.sheet.header')
	);
	watch(
		() => sheet,
		(claim) => {
			claim?.(head);
			return () => claim?.(null);
		}
	);
</script>

{#snippet head()}
	<PanelHead {chat} {side} {voice} in_sheet={sheet !== undefined} />
{/snippet}

<!-- the panel is one card surface edge to edge (the sheet's body padding given back); the transcript and the composer
	share one responsive conversation column -->
<div
	{@attach lifetime}
	{@attach side.studio.follow}
	class="-m-4 flex h-[calc(100%+2rem)] min-h-0 flex-col bg-card"
	style:background-color="var(--card)"
	data-agent-panel
>
	{#if sheet === undefined}<div class="shrink-0 border-b px-4 py-2">{@render head()}</div>{/if}
	<div class="@container relative flex min-h-0 flex-1 overflow-x-clip" {@attach side.measure}>
		<div class="relative flex min-w-0 flex-1 flex-col" inert={side.covers} data-agent-chat>
			<div class="relative flex min-h-0 w-full flex-1 flex-col">
				<div class="flex h-full min-h-0 w-full flex-col">
					{#if plan !== null}<PlanCards
							{plan}
							place="current"
							starting={chat.plan_act === 'executing'}
							empty={chat.draft.empty}
							running={open.status === 'running'}
							on_revise={() => chat.draft.edit({ mode: 'plan' })}
							on_execute={() => chat.plan('executing')}
							on_discard={() =>
								open.status === 'running'
									? (chat.asking = { kind: 'plan' })
									: chat.plan('discarding')}
							{t}
						/>{/if}
					<Transcript
						{chat}
						{side}
						bind:port={open.port}
						bind:pinned={open.pinned}
						{dock_height}
						has_top_plan={plan !== null}
					/>
				</div>
			</div>
			{#if open.writable}
				<Composer {chat} {side} bind:dock_height />
			{:else}
				<p
					class="shrink-0 border-t border-border px-4 py-3 text-center text-xs text-muted-foreground"
					data-agent-read-only
				>
					{#if open.window.access === 'automation'}
						{t("Read-only — an automation run's transcript, recorded as it ran.")}
					{:else if open.window.access === 'inspecting'}
						{t("Read-only — another member's conversation.")}
					{:else}
						{t('Read-only — {envoy} answers this channel conversation.').replace(
							'{envoy}',
							open.current === undefined ? t('its envoy') : envoy_name(open.current, props)
						)}
					{/if}
				</p>
			{/if}
			<LiveVoiceStage {voice} {t} />
		</div>
		<SessionRail {chat} {side} />
		{#if side.studio.showing}<PreviewPane {side} zone={props.zone} {t} />{/if}
	</div>
</div>

<AskFirst {chat} />

<style>
	[data-agent-chat] {
		--agent-column-width: 68rem;
	}
</style>
