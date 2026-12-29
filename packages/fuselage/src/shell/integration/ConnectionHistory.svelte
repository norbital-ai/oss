<!--
	Built-in message & delivery history for any conversation connection (`sys_message`),
	rendered via `@norbital-ai/ui/logs` `<LogViewer>` with local `ViewPopover` filtering
	on direction, status, kind, timestamp, and peer, and structured delivery timeline in `<LogInspector>`.
-->
<script lang="ts">
	import { Effect } from 'effect';
	import { fork, observe_once } from '@norbital-ai/ui/effect';
	import { watch } from '@norbital-ai/ui/behaviors';
	import {
		EmptyState,
		format_handle,
		viewState,
		type Catalog,
		type Offer,
		type UiContext
	} from '@norbital-ai/ui';
	import { LogViewer, type LogTone, type LogViewerEntry } from '@norbital-ai/ui/logs';
	import type { InstanceMessage } from '../../protocol/schema.ts';
	import {
		applyPivotFilter,
		BACKEND_FILTER_CAPABILITIES,
		fieldOffers,
		instantRangeOffers
	} from '../logs/entries.ts';

	let {
		ctx,
		driver,
		instance,
		load,
		locale,
		t
	}: {
		ctx: UiContext;
		driver: string;
		instance: string;
		load: (
			before?: string
		) => Effect.Effect<readonly InstanceMessage[], { readonly message: string }>;
		locale: string;
		t: (key: string) => string;
	} = $props();

	const scope = $derived({ instance, load });
	let request = $state.raw<{ scope: typeof scope; before?: string } | undefined>();
	let window = $state.raw<
		{ scope: typeof scope; rows: InstanceMessage[]; more: boolean } | undefined
	>();
	const log = $derived(window?.scope === scope ? window : undefined);

	const messages = observe_once(() => {
		const current = scope;
		const before = request?.scope === current ? request.before : undefined;
		return current.instance === ''
			? null
			: current.load(before).pipe(Effect.map((rows) => ({ scope: current, before, rows })));
	});

	watch(
		() => messages.current,
		(answer) => {
			if (answer === undefined) return;
			window = {
				scope: answer.scope,
				rows:
					answer.before === undefined ? [...answer.rows] : [...(log?.rows ?? []), ...answer.rows],
				more: answer.rows.length === 100
			};
		}
	);

	const readLog = (older = false) => {
		if (messages.loading) return;
		const before = older ? log?.rows.at(-1)?.seq : undefined;
		if (older && before === undefined) return;
		request = { scope, ...(before === undefined ? {} : { before }) };
		if (!older) fork(messages.refetch());
	};

	const msgCatalog: Catalog = {
		$messages: {
			label: ['peer'],
			fields: {
				direction: { kind: 'enum', values: ['inbound', 'outbound'] },
				status: { kind: 'enum', values: ['queued', 'sent', 'delivered', 'failed', 'skipped'] },
				kind: { kind: 'enum', values: ['dm', 'group'] },
				at: { kind: 'instant' },
				peer: { kind: 'text' }
			},
			relations: {}
		}
	};
	const msgOffers = $derived<readonly Offer[]>([
		...fieldOffers(
			'direction',
			t('Direction'),
			'enum',
			[{ op: 'eq', opLabel: t('is') }],
			[
				{ value: 'inbound', label: t('Inbound') },
				{ value: 'outbound', label: t('Outbound') }
			]
		),
		...fieldOffers(
			'status',
			t('Status'),
			'enum',
			[
				{ op: 'in', opLabel: t('is any of') },
				{ op: 'eq', opLabel: t('is') }
			],
			['queued', 'sent', 'delivered', 'failed', 'skipped'].map((s) => ({ value: s, label: t(s) }))
		),
		...fieldOffers(
			'kind',
			t('Kind'),
			'enum',
			[{ op: 'eq', opLabel: t('is') }],
			[
				{ value: 'dm', label: t('Direct message') },
				{ value: 'group', label: t('Group') }
			]
		),
		...instantRangeOffers(t('Time'), t),
		...fieldOffers('peer', t('Peer'), 'text', [{ op: 'like', opLabel: t('contains') }])
	]);
	const view = viewState(() => ctx, {
		key: () => 'conn-messages',
		model: () => '$messages',
		catalog: () => msgCatalog,
		offers: () => msgOffers,
		initial_filter: () => undefined,
		persist: () => false
	});

	const toneFor = (x: InstanceMessage): LogTone => {
		if (x.status === 'failed' || (x.error !== null && x.status !== 'skipped')) return 'error';
		if (x.status === 'skipped' || x.status === 'queued') return 'warn';
		if (x.status === 'delivered' || x.status === 'sent') return 'good';
		return 'info';
	};

	const entries = $derived<readonly LogViewerEntry[]>(
		(log?.rows ?? []).map((x) => {
			const peer =
				x.direction === 'inbound'
					? format_handle(driver, x.sender ?? '', x.sender_name)
					: x.kind === 'group'
						? (x.title ?? x.thread ?? '')
						: format_handle(driver, x.thread ?? '');
			const thread =
				x.kind === 'group' ? (x.title ?? x.thread ?? '') : format_handle(driver, x.thread ?? '');
			const fileNote = x.files > 0 ? ` · ${x.files} ${t(x.files === 1 ? 'file' : 'files')}` : '';
			const body = `${x.text ?? ''}${fileNote}`.trim() || (x.error ?? '—');
			const tag =
				x.direction === 'inbound'
					? 'IN'
					: x.status === 'failed'
						? 'FAIL'
						: x.status === 'skipped'
							? 'SKIP'
							: 'OUT';
			const kindValue = x.kind ?? 'dm';
			return {
				id: x.id,
				at: x.at,
				level: toneFor(x) === 'error' ? 'error' : toneFor(x) === 'warn' ? 'warn' : 'info',
				tone: toneFor(x),
				tag,
				source: peer,
				event: x.status ?? x.direction,
				message: body,
				columns: {
					peer,
					thread
				},
				meta: [
					{
						key: 'direction',
						label: t('Direction'),
						value: x.direction,
						pivot: { field: 'direction', op: 'eq' as const, value: x.direction }
					},
					...(x.status !== null
						? [
								{
									key: 'status',
									label: t('Status'),
									value: x.status,
									pivot: { field: 'status', op: 'eq' as const, value: x.status }
								}
							]
						: []),
					{
						key: 'kind',
						label: t('Kind'),
						value: kindValue,
						pivot: { field: 'kind', op: 'eq' as const, value: kindValue }
					},
					...(peer !== ''
						? [
								{
									key: 'peer',
									label: t('Peer'),
									value: peer,
									copy: peer,
									pivot: { field: 'peer', op: 'like' as const, value: peer }
								}
							]
						: []),
					...(thread !== ''
						? [{ key: 'thread', label: t('Thread'), value: thread, copy: thread }]
						: []),
					...(x.error !== null && x.error !== ''
						? [{ key: 'error', label: t('Error'), value: x.error }]
						: [])
				],
				payload: {
					id: x.id,
					direction: x.direction,
					kind: x.kind,
					status: x.status,
					sender: x.sender,
					sender_name: x.sender_name,
					thread: x.thread,
					title: x.title,
					files: x.files,
					...(x.error ? { error: x.error } : {}),
					delivery: x.delivery
				},
				fields: {
					direction: x.direction,
					status: x.status ?? null,
					kind: x.kind,
					at: x.at,
					peer
				},
				raw: {
					id: x.id,
					at: x.at,
					direction: x.direction,
					kind: x.kind,
					status: x.status,
					peer,
					thread,
					text: x.text,
					error: x.error,
					files: x.files,
					delivery: x.delivery
				}
			};
		})
	);
</script>

<div class="flex h-full min-h-0 min-w-0 flex-1 flex-col" data-instance-messages>
	<LogViewer
		{ctx}
		rows={entries}
		columns={[
			{ key: 'peer', label: t('Peer'), width: '10rem', hide_narrow: true },
			{ key: 'thread', label: t('Thread'), width: '10rem', hide_narrow: true }
		]}
		filter={{
			view,
			catalog: msgCatalog,
			model: '$messages',
			capabilities: BACKEND_FILTER_CAPABILITIES,
			local: true
		}}
		on_refresh={() => readLog(false)}
		loading={messages.loading && log === undefined}
		has_more={log?.more === true}
		loading_more={messages.loading && log !== undefined}
		on_load_more={() => readLog(true)}
		histogram={false}
		on_pivot={(pivot) => applyPivotFilter(view, pivot)}
		error={messages.error?.message ?? null}
		export_name={`messages-${instance}`}
		class="min-h-0 flex-1"
	>
		{#snippet empty()}
			<EmptyState
				variant="inset"
				icon="history"
				title={t('No messages yet')}
				hint={t('Messages and delivery events on this connection will appear here.')}
			/>
		{/snippet}
	</LogViewer>
</div>
