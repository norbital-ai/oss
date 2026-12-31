<!-- The command center's People: administrators manage members and invitations; teams are edited in Settings, policies and approval routes belong to source. -->
<script lang="ts">
	import { fork, observe_once } from '@norbital-ai/ui/effect';
	import { Effect, Option, Schema } from 'effect';
	import { csv_delimiter, csv_rows, csv_text } from '../../engine/files/csv.ts';
	import { create_file_dropzone, watch } from '@norbital-ai/ui/behaviors';
	import {
		Button,
		Checkbox,
		Combobox,
		confirm_action,
		Dialog,
		format,
		Icon,
		Input,
		PhoneInput,
		SegmentedControl,
		Table,
		TableSkeleton,
		Tabs,
		toast,
		type UiContext
	} from '@norbital-ai/ui';
	import type { Json } from '../../decl/values.ts';
	import { based } from '../nav.ts';
	import type { ShellApi } from '../api-types.ts';
	import type { ShellFuselage } from '../runtime.ts';
	import type { Act } from '../Acts.svelte';
	import Acts from '../Acts.svelte';
	import DetailSheet from '../DetailSheet.svelte';
	import ChannelList from '../notifications/ChannelList.svelte';
	import type { NoticeChannel } from '../../decl/workspace-client.ts';
	import type { SystemUiIntent } from '../../protocol/system-ui.ts';

	let {
		ctx,
		api,
		fuselage,
		t,
		locale,
		sub = undefined,
		on_navigate,
		configuration = null
	}: {
		ctx: UiContext;
		api: Pick<
			ShellApi,
			'settings' | 'settings_op' | 'preview' | 'notification_channels' | 'workspace_settings'
		>;
		fuselage: ShellFuselage;
		t: (key: string) => string;
		locale: string;
		sub?: { readonly kind: 'members' | 'invitations'; readonly id?: string } | undefined;
		on_navigate?: (href: string, replace?: boolean) => void;
		configuration?: SystemUiIntent | null;
	} = $props();

	const read = observe_once(() => api.settings());
	// a re-read keeps the last answer on screen, so an open sheet stays mounted while it refreshes
	let s = $state<NonNullable<typeof read.current> | null>(null);
	watch(
		() => read.current,
		(next) => {
			if (next !== undefined) s = next;
		}
	);
	let mutationError = $state<string | null>(null);
	const error = $derived(mutationError ?? read.error?.message ?? null);
	/** One settings verb; the page re-reads after it. The answer's value is returned. */
	const op = (name: string, input: { [key: string]: Json | undefined }) =>
		Effect.gen(function* () {
			mutationError = null;
			const body = Object.fromEntries(
				Object.entries(input).flatMap(([key, value]): [string, Json][] =>
					value === undefined ? [] : [[key, value]]
				)
			);
			const result = yield* Effect.result(api.settings_op(name, body));
			yield* read.refetch();
			if (result._tag === 'Failure') {
				mutationError = result.failure.message;
				return undefined;
			}
			return result.success;
		});
	/** A member id, or `{ team }`. */
	const preview = Effect.fn('People.preview')(function* (target: string, impersonate = false) {
		const r = yield* Effect.result(
			api.preview(impersonate ? { user: target, impersonate: true } : target)
		);
		if (r._tag === 'Success') location.assign(based('/'));
		else mutationError = r.failure.message;
	});

	const when = (v: Json | undefined) =>
		typeof v === 'string' && v !== '' ? format({ kind: 'instant' }, v, { locale }) : '—';
	const teams = $derived((s?.teams ?? []).map((r) => ({ value: r.id, label: r.name })));
	const teamName = (id: string | null) => s?.teams.find((x) => x.id === id)?.name ?? '';
	const members = $derived(
		(s?.members ?? []).map((u) => ({
			id: u.id,
			revision: u.revision,
			name: u.name ?? '',
			email: u.email ?? '',
			pending_email: u.pending_email ?? null,
			phone: u.phone ?? '',
			telegram: u.telegram ?? '',
			slack: u.slack ?? '',
			discord: u.discord ?? '',
			kind: u.kind === 'external' ? t('External') : t('Staff'),
			kind_value: u.kind,
			external: u.kind === 'external',
			team: teamName(u.team),
			team_id: u.team || null,
			admin: u.admin,
			active: u.active,
			last_seen: u.last_seen || null
		}))
	);
	const invitations = $derived(
		(s?.invitations ?? []).map((i) => ({
			id: i.id,
			email: i.email || i.phone || '',
			team: teamName(i.team),
			external: i.external,
			status: t(i.status),
			state: i.status,
			expires_at: i.expires_at
		}))
	);
	type Member = (typeof members)[number];
	type Invitation = (typeof invitations)[number];
	const signOutEverywhere = Effect.fn('People.signOutEverywhere')(function* (u: Member) {
		const name = u.name || u.email;
		const confirmed = yield* confirm_action({
			title: t('Sign {name} out everywhere?').replace('{name}', name),
			body: t(
				'Every browser and app they are signed in to stops working within seconds, a lost one included. They stay a member and sign in again with a new code.'
			),
			confirm_label: t('Sign out everywhere'),
			cancel_label: t('Cancel'),
			destructive: true
		});
		if (!confirmed) return;
		if ((yield* op('endSessions', { id: u.id })) !== undefined)
			toast.success(t('{name} is signed out everywhere.').replace('{name}', name));
	});
	const memberActs = (u: Member): Act[] =>
		u.active
			? [
					{
						label: t('Sign out everywhere'),
						run: () => fork(signOutEverywhere(u)),
						variant: 'outline'
					}
				]
			: [];
	const invitationActs = (i: Invitation): Act[] => [
		...(i.state === 'open' || i.state === 'expired'
			? [{ label: t('Resend'), run: () => fork(op('resendInvitation', { id: i.id })) }]
			: []),
		...(i.state === 'open'
			? [{ label: t('Revoke'), run: () => fork(op('revokeInvitation', { id: i.id })) }]
			: [])
	];

	// ── the open row (one sheet at a time) and the invite dialog ──
	/** The open member's draft while Edit is on; Save applies only what changed in one `sys_user.update`. */
	type Draft = {
		name: string;
		kind: 'staff' | 'external';
		team: string | null;
		admin: boolean;
		active: boolean;
		phone: string | null;
		telegram: string;
		slack: string;
		discord: string;
	};
	type MemberMode =
		{ readonly _tag: 'view' } | { readonly _tag: 'edit'; draft: Draft; saving: boolean };
	type DetailState =
		| { readonly kind: 'member'; readonly id: string; mode: MemberMode }
		| { readonly kind: 'invitation'; readonly id: string };
	type EmailDialogState = null | {
		readonly memberId: string;
		readonly memberRevision: number;
		readonly memberName: string;
		readonly currentEmail: string;
		email: string;
		submitting: boolean;
		error: string | null;
	};
	let open = $state<DetailState | null>(null);
	let emailDialog = $state<EmailDialogState>(null);
	let emailNotice = $state<{ readonly memberId: string; readonly text: string } | null>(null);
	const memberKinds = $derived([
		{ value: 'staff', label: t('Staff') },
		{ value: 'external', label: t('External') }
	]);
	const updateUser = Effect.fn('People.updateUser')(function* (
		id: string,
		revision: number,
		set: { [key: string]: Json }
	) {
		mutationError = null;
		const res = yield* Effect.result(
			fuselage.native_act({ 'sys_user.update': [{ target: { id, revision }, set }] })
		);
		yield* read.refetch();
		if (res._tag === 'Failure') return { ok: false as const, message: res.failure.message };
		if (res.success.kind !== 'committed')
			return {
				ok: false as const,
				message: t('The member changed while you were editing. Please try again.')
			};
		return { ok: true as const };
	});
	const saveMember = Effect.fn('People.saveMember')(function* (u: Member, d: Draft) {
		const nextAdmin = d.kind === 'external' ? false : d.admin;
		const set: { [key: string]: Json } = {
			...(d.name.trim() !== u.name ? { name: d.name.trim() } : {}),
			...(d.kind !== u.kind_value ? { kind: d.kind } : {}),
			...(d.team !== u.team_id ? { team: d.team } : {}),
			...(nextAdmin !== u.admin && !(d.kind === 'external' && u.kind_value === 'staff')
				? { admin: nextAdmin }
				: {}),
			...(d.active !== u.active ? { active: d.active } : {}),
			...((d.phone ?? '') !== u.phone ? { phone: d.phone } : {}),
			...(d.telegram !== u.telegram ? { telegram: d.telegram } : {}),
			...(d.slack !== u.slack ? { slack: d.slack } : {}),
			...(d.discord !== u.discord ? { discord: d.discord } : {})
		};
		if (Object.keys(set).length > 0) {
			const res = yield* updateUser(u.id, u.revision, set);
			if (!res.ok) {
				mutationError = res.message;
				return;
			}
		}
		if (open?.kind === 'member' && open.id === u.id) open.mode = { _tag: 'view' };
	});
	const submitEmailChange = Effect.fn('People.submitEmailChange')(function* (
		memberId: string,
		revision: number,
		email: string
	) {
		const trimmed = email.trim();
		if (trimmed === '') return;
		const res = yield* updateUser(memberId, revision, { email: trimmed });
		if (!res.ok) {
			if (emailDialog !== null && emailDialog.memberId === memberId) {
				emailDialog.error = res.message;
			} else {
				mutationError = res.message;
			}
			return;
		}
		emailDialog = null;
		emailNotice = {
			memberId,
			text: t('Verification email sent to {email}.').replace('{email}', trimmed)
		};
	});
	const cancelEmail = Effect.fn('People.cancelEmail')(function* (
		memberId: string,
		revision: number
	) {
		const res = yield* updateUser(memberId, revision, { email: null });
		if (!res.ok) {
			mutationError = res.message;
			return;
		}
		emailNotice = null;
	});
	let memberScope = $state<'all' | 'email' | 'active_email'>('all');
	const memberWhere = $derived(
		memberScope === 'email'
			? { email: { is_null: false } }
			: memberScope === 'active_email'
				? { active: { eq: true }, email: { is_null: false } }
				: undefined
	);
	let localTab = $state<'members' | 'invitations'>('members');
	const activeTab = $derived(sub?.kind ?? localTab);
	watch(
		() => sub,
		(next) => {
			if (next === undefined) return;
			localTab = next.kind;
			if (next.id === undefined) {
				open = null;
			} else if (next.kind === 'members') {
				if (open?.kind !== 'member' || open.id !== next.id)
					open = { kind: 'member', id: next.id, mode: { _tag: 'view' } };
			} else if (open?.kind !== 'invitation' || open.id !== next.id) {
				open = { kind: 'invitation', id: next.id };
			}
		}
	);
	const setTab = (next: 'members' | 'invitations') => {
		localTab = next;
		on_navigate?.(`/workspace/command-center/people/${next}`);
	};
	const openMember = (id: string) => {
		open = { kind: 'member', id, mode: { _tag: 'view' } };
		on_navigate?.(`/workspace/command-center/people/members/${encodeURIComponent(id)}`);
	};
	const openInvitation = (id: string) => {
		open = { kind: 'invitation', id };
		on_navigate?.(`/workspace/command-center/people/invitations/${encodeURIComponent(id)}`);
	};
	// ── a member's notification channels: an administrator switches them as the member does in their own settings ──
	let memberChannels = $state<{
		readonly member: string;
		readonly channels: readonly NoticeChannel[];
	} | null>(null);
	let savingChannel = $state<string | null>(null);
	const sheetMember = $derived(
		open?.kind === 'member' ? members.find((x) => x.id === open?.id) : undefined
	);
	// read when a staff member's sheet opens, and again once their addresses are saved (their revision moves)
	watch(
		() =>
			sheetMember !== undefined && sheetMember.active && sheetMember.kind_value === 'staff'
				? `${sheetMember.id}:${sheetMember.revision}`
				: null,
		(key) => {
			if (key === null || sheetMember === undefined) {
				memberChannels = null;
				return;
			}
			const member = sheetMember.id;
			fork(
				api.notification_channels(member).pipe(
					Effect.tap(({ channels }) =>
						Effect.sync(() => {
							if (open?.kind === 'member' && open.id === member)
								memberChannels = { member, channels };
						})
					)
				),
				(error) => {
					mutationError = error.message;
				}
			);
		}
	);
	const toggleChannel = (member: string, channel: string, on: boolean) => {
		if (savingChannel !== null) return;
		savingChannel = channel;
		fork(
			api.workspace_settings.notifications({ member, channel, on }).pipe(
				Effect.tap(({ channels }) =>
					Effect.sync(() => {
						memberChannels = { member, channels };
					})
				),
				Effect.ensuring(
					Effect.sync(() => {
						savingChannel = null;
					})
				)
			),
			(error) => toast.error(t(error.message))
		);
	};

	const closeDetail = () => {
		const targetTab = open?.kind === 'invitation' ? 'invitations' : 'members';
		open = null;
		on_navigate?.(`/workspace/command-center/people/${targetTab}`);
	};
	let inviteDialog = $state<{ tab: 'one' | 'bulk'; submitting: boolean } | null>(null);
	let form = $state<{ email: string; phone: string | null; team: string; external: boolean }>({
		email: '',
		phone: null,
		team: '',
		external: false
	});
	let configured = $state<string | null>(null);
	watch([() => configuration, () => s], ([intent, settings]) => {
		if (intent === null || settings === null || configured === intent.key) return;
		configured = intent.key;
		if (intent.request.capability === 'member.invite') {
			setTab('invitations');
			inviteDialog = { tab: 'one', submitting: false };
		} else if (intent.request.capability === 'member.manage') {
			openMember(intent.request.record);
		}
	});

	// ── bulk: a CSV of `email, phone, team, external`, one invitation per row ──
	type Invite = { email?: string; phone?: string; team?: string; external: boolean };
	const MAX = 1000;
	const TEMPLATE = `data:text/csv;charset=utf-8,${encodeURIComponent('email,phone,team,external\nana@example.com,,,false\n,+60123456789,,false\n')}`;
	let csv = $state<{ name: string; rows: Invite[]; errors: string[] } | null>(null);
	const csvDrop = create_file_dropzone({
		accept: ['.csv', 'text/csv'],
		max_files: 1,
		on_files: ({ accepted }) => {
			const file = accepted[0];
			if (file !== undefined) fork(load(file));
		}
	});
	const line = (key: string, n: number, team = '') =>
		t(key).replace('{n}', String(n)).replace('{team}', team);
	function parse(name: string, text: string): void {
		const [head = [], ...lines] = csv_rows(text, csv_delimiter(text)).filter((r) =>
			r.some((c) => c.trim() !== '')
		);
		const col = (h: string) => head.findIndex((c) => c.trim().toLowerCase() === h);
		const [email, phone, team, external] = ['email', 'phone', 'team', 'external'].map(col);
		if (email === -1 && phone === -1)
			return void (csv = {
				name,
				rows: [],
				errors: [t('The header must name an email or phone column.')]
			});
		const errors: string[] = [];
		const rows = lines.flatMap((r, i): Invite[] => {
			const at = (c: number | undefined) =>
				c === undefined || c === -1 ? '' : (r[c] ?? '').trim();
			const n = i + 2;
			const [address, mobile, teamText] = [at(email), at(phone), at(team)];
			const teamId =
				teamText === ''
					? undefined
					: s?.teams.find(
							(x) => x.id === teamText || x.name.toLowerCase() === teamText.toLowerCase()
						)?.id;
			if (address === '' && mobile === '')
				errors.push(line('Line {n}: an email or a mobile number is required.', n));
			else if (mobile !== '' && !mobile.startsWith('+'))
				errors.push(line('Line {n}: a mobile number starts with + and its country code.', n));
			else if (teamText !== '' && teamId === undefined)
				errors.push(line('Line {n}: no team named {team}.', n, teamText));
			else
				return [
					{
						...(address === '' ? {} : { email: address }),
						...(mobile === '' ? {} : { phone: mobile }),
						...(teamId === undefined ? {} : { team: teamId }),
						external: /^(true|yes|y|1)$/i.test(at(external))
					}
				];
			return [];
		});
		if (rows.length > MAX) errors.push(t('At most 1000 rows.'));
		csv = { name, rows, errors };
	}
	const load = Effect.fn('People.loadCsv')(function* (file: File) {
		const bytes = yield* Effect.tryPromise({
			try: () => file.arrayBuffer(),
			catch: () => new Error(t('The file could not be read.'))
		}).pipe(
			Effect.catch((e) =>
				Effect.sync(() => void (csv = { name: file.name, rows: [], errors: [e.message] }))
			)
		);
		if (bytes !== undefined) parse(file.name, csv_text(new Uint8Array(bytes)));
	});

	/** `inviteMany` answers the invitations whose delivery failed (`invite` refuses instead). */
	const Invited = Schema.Struct({ failed: Schema.Array(Schema.String) });
	function openInvite(on: 'one' | 'bulk'): void {
		inviteDialog = { tab: on, submitting: false };
	}
	function closeDialog(): void {
		inviteDialog = null;
		csv = null;
		form = { ...form, email: '', phone: null };
	}
	const ready = $derived(
		inviteDialog?.tab === 'bulk'
			? csv !== null && csv.errors.length === 0 && csv.rows.length > 0
			: form.email.trim() !== '' || form.phone !== null
	);
	function invite(): void {
		if (inviteDialog === null || inviteDialog.submitting || !ready) return;
		const activeTab = inviteDialog.tab;
		inviteDialog.submitting = true;
		fork(
			Effect.gen(function* () {
				const v =
					activeTab === 'bulk'
						? yield* op('inviteMany', { invitations: csv?.rows ?? [] })
						: yield* op('invite', {
								email: form.email.trim() || undefined,
								phone: form.phone ?? undefined,
								team: form.team || undefined,
								external: form.external
							});
				if (v === undefined) return; // refused: the dialog stays with the page's error
				closeDialog();
				if (Option.exists(Schema.decodeUnknownOption(Invited)(v), (i) => i.failed.length > 0))
					mutationError = t(
						'Invitations were saved, but some could not be delivered. Resend them from Invitations.'
					);
			}).pipe(
				Effect.ensuring(
					Effect.sync(() => {
						if (inviteDialog !== null) inviteDialog.submitting = false;
					})
				)
			)
		);
	}
	// the toolbar's Actions: the same CSV import as the dialog's Bulk import tab
	const importAction = $derived({
		icon: 'lucide:upload',
		name: t('Import invitations'),
		description: t('Invite people from a CSV file.'),
		run: () => openInvite('bulk')
	});
</script>

{#snippet at({ value }: { row: object; value: unknown })}<time class="tabular-nums">
		{when(typeof value === 'string' ? value : null)}
	</time>{/snippet}
<!-- a live `sys_user` row carries its team's handle; the table shows the team's declared name -->
{#snippet teamCell({ value }: { row: object; value: unknown })}{teamName(
		typeof value === 'string' ? value : null
	)}{/snippet}
{#snippet invitationCell({ row }: { row: Invitation; value: unknown })}<Acts
		acts={invitationActs(row)}
		more={t('More actions')}
	/>{/snippet}

{#snippet memberScopeBar()}
	<SegmentedControl
		label={t('Filter members')}
		value={memberScope}
		options={[
			{ value: 'all', label: t('All') },
			{ value: 'email', label: t('With email') },
			{ value: 'active_email', label: t('Active logins') }
		]}
		on_change={(next) => (memberScope = next)}
	/>
{/snippet}

{#snippet membersTab()}
	{#key s}
		<Table
			{ctx}
			of="sys_user"
			key="members"
			chrome="integrated"
			{...memberWhere ? { hidden_where: memberWhere } : {}}
			on_open={(row) => {
				if (typeof row.id === 'string') openMember(row.id);
			}}
			toolbar={{
				title: t('Members'),
				controls: memberScopeBar,
				new: () => openInvite('one'),
				export: true,
				actions: [importAction]
			}}
			columns={[
				{ field: 'name', label: t('Name') },
				{ field: 'email', label: t('Email') },
				{ field: 'phone', label: t('Mobile number') },
				{ field: 'team', label: t('Team'), cell: teamCell },
				{ field: 'kind', label: t('Kind') },
				{ field: 'admin', label: t('Admin') },
				{ field: 'active', label: t('Active') },
				{ field: 'last_seen', label: t('Last seen'), cell: at }
			]}
		/>
	{/key}
{/snippet}
{#snippet invitationsTrailing()}
	<button
		type="button"
		onclick={() => on_navigate?.('/workspace/organization/access')}
		data-people-signup-link
		class="inline-flex h-8 shrink-0 items-center gap-1.5 rounded-sm border border-border bg-card px-2.5 text-xs text-muted-foreground transition-colors hover:bg-surface-hover hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-hidden"
	>
		<Icon name="lucide:shield-check" class="size-3.5 shrink-0" />
		<span>
			{#if s?.signup}
				{s.signup.open ? t('Self sign-up: Open') : t('Self sign-up: Closed')}
			{:else}
				{t('Invite-only')}
			{/if}
		</span>
		<Icon name="lucide:arrow-right" class="size-3 shrink-0" />
	</button>
{/snippet}
{#snippet invitationsTab()}
	<Table
		{ctx}
		of={invitations}
		key="invitations"
		chrome="integrated"
		on_open={(row) => openInvitation(row.id)}
		toolbar={{
			title: t('Invitations'),
			trailing: invitationsTrailing,
			new: () => openInvite('one'),
			export: true,
			actions: [importAction]
		}}
		columns={[
			{ field: 'email', label: t('Address') },
			{ field: 'team', label: t('Team') },
			{ field: 'status', label: t('Status') },
			{ field: 'external', label: t('External') },
			{ field: 'expires_at', label: t('Expires'), cell: at },
			{ field: 'id', label: t('Actions'), hide: 'narrow', cell: invitationCell }
		]}
	/>
{/snippet}

<div class="flex h-full min-h-0 flex-1 flex-col gap-3">
	{#if error !== null}<p
			role="alert"
			class="rounded-md border border-destructive/30 bg-destructive/5 px-3 py-2 text-sm text-destructive"
		>
			{error}
		</p>{/if}
	{#if s === null}
		<div role="status" aria-busy="true" aria-label={t('Loading…')}>
			<TableSkeleton />
		</div>
	{:else}
		<Tabs
			level={2}
			class="min-h-0 flex-1"
			orientation="horizontal"
			value={activeTab}
			on_value_change={(next) => {
				if (next === 'members' || next === 'invitations') setTab(next);
			}}
			tabs={[
				{ name: 'members', title: t('Members'), icon: 'lucide:users', body: membersTab },
				{
					name: 'invitations',
					title: t('Invitations'),
					icon: 'lucide:mail-plus',
					body: invitationsTab
				}
			]}
		/>
	{/if}
</div>

{#if open !== null && s !== null}
	{@const close = closeDetail}
	{#if open.kind === 'member'}
		{@const memberSheet = open}
		{@const u = members.find((x) => x.id === memberSheet.id)}
		{#if u !== undefined}
			{#snippet memberFoot()}
				{#if memberSheet.mode._tag === 'view'}
					{#if u.active}<Button variant="outline" onclick={() => fork(preview(u.id, true))}>
							{t('Act as member')}
						</Button>{/if}
					{#if u.active && !u.admin}<Button variant="outline" onclick={() => fork(preview(u.id))}>
							{t('Preview as')}
						</Button>{/if}
					<Button
						variant="outline"
						class="min-w-[4.25rem] justify-center"
						onclick={() =>
							(memberSheet.mode = {
								_tag: 'edit',
								saving: false,
								draft: {
									name: u.name,
									kind: u.kind_value,
									team: u.team_id,
									admin: u.admin,
									active: u.active,
									phone: u.phone || null,
									telegram: u.telegram,
									slack: u.slack,
									discord: u.discord
								}
							})}
					>
						{t('Edit')}
					</Button>
				{:else}
					{@const editMode = memberSheet.mode}
					<Button
						variant="ghost"
						disabled={editMode.saving}
						onclick={() => (memberSheet.mode = { _tag: 'view' })}
					>
						<Icon name="lucide:undo-2" class="size-3.5" />{t('Cancel')}
					</Button>
					<Button
						disabled={editMode.saving}
						onclick={() => {
							editMode.saving = true;
							fork(
								saveMember(u, editMode.draft).pipe(
									Effect.ensuring(
										Effect.sync(() => {
											if (memberSheet.mode._tag === 'edit') memberSheet.mode.saving = false;
										})
									)
								)
							);
						}}
						data-member-save
					>
						{t('Save')}
					</Button>
				{/if}
			{/snippet}
			<DetailSheet
				{ctx}
				memory="person"
				title={u.name || u.email}
				acts={memberSheet.mode._tag === 'view' ? memberActs(u) : []}
				on_close={close}
				footer={memberFoot}
				fields={[
					{ label: t('Email'), value: u.email },
					...(memberSheet.mode._tag === 'view'
						? [
								{ label: t('Mobile number'), value: u.phone },
								{ label: t('Kind'), value: u.kind },
								{ label: t('Last seen'), value: when(u.last_seen) },
								{ label: t('Team'), value: u.team },
								{ label: t('Admin'), value: u.admin ? t('Yes') : t('No') },
								{ label: t('Active'), value: u.active ? t('Yes') : t('No') },
								{ label: t('Telegram'), value: u.telegram },
								{ label: t('Slack'), value: u.slack },
								{ label: t('Discord'), value: u.discord }
							]
						: [{ label: t('Last seen'), value: when(u.last_seen) }])
				]}
			>
				{#if memberSheet.mode._tag === 'view'}
					<div class="flex flex-col gap-2 border-t pt-3 text-sm" data-member-email-widget>
						<div class="flex flex-wrap items-center justify-between gap-2">
							<div class="flex flex-col gap-0.5">
								<span class="font-medium">{t('Email address')}</span>
								<span class="text-meta">
									{t('Changing a member’s email sends a verification link to the new address.')}
								</span>
							</div>
							<Button
								variant="outline"
								onclick={() => {
									emailDialog = {
										memberId: u.id,
										memberRevision: u.revision,
										memberName: u.name || u.email,
										currentEmail: u.email,
										email: u.pending_email?.email ?? '',
										submitting: false,
										error: null
									};
								}}
								data-change-email
							>
								{u.email ? t('Change email') : t('Set email')}
							</Button>
						</div>
						{#if emailNotice !== null && emailNotice.memberId === u.id}
							<p
								role="status"
								class="rounded-md border border-border bg-muted/40 px-3 py-2 text-xs"
							>
								{emailNotice.text}
							</p>
						{/if}
						{#if u.pending_email !== null}
							{@const pendingEmail = u.pending_email}
							<div
								class="flex flex-wrap items-center justify-between gap-2 rounded-md border border-border bg-muted/30 px-3 py-2"
								data-pending-email
							>
								<div class="flex flex-col gap-0.5">
									<span class="text-xs font-medium">
										{t('Pending verification')}: {pendingEmail.email}
									</span>
									<span class="text-meta">
										{t('Expires')}: {when(pendingEmail.expires_at)}
									</span>
								</div>
								<div class="flex items-center gap-1.5">
									<Button
										variant="outline"
										onclick={() => fork(submitEmailChange(u.id, u.revision, pendingEmail.email))}
										data-resend-email-change
									>
										{t('Resend')}
									</Button>
									<Button
										variant="ghost"
										onclick={() => fork(cancelEmail(u.id, u.revision))}
										data-cancel-email-change
									>
										{t('Cancel')}
									</Button>
								</div>
							</div>
						{/if}
					</div>
					{#if memberChannels !== null && memberChannels.member === u.id}
						<div class="flex flex-col gap-2 border-t pt-3 text-xs" data-member-notifications>
							<span class="text-sm font-medium">{t('Notification channels')}</span>
							<ChannelList
								channels={memberChannels.channels}
								intro={t(
									'Every notification reaches this member in the app. Switch on where else it should reach them.'
								)}
								busy={savingChannel}
								on_toggle={(channel, on) => toggleChannel(u.id, channel, on)}
								{t}
							/>
						</div>
					{/if}
				{:else}
					{@const editDraft = memberSheet.mode.draft}
					<div class="flex flex-col gap-3 border-t pt-3 text-sm" data-member-edit>
						<label class="flex flex-col gap-1">
							<span class="text-meta">{t('Name')}</span>
							<Input class="h-8" aria-label={t('Name')} bind:value={editDraft.name} />
						</label>
						<label class="flex flex-col gap-1">
							<span class="text-meta">{t('Kind')}</span>
							<Combobox
								options={memberKinds}
								value={editDraft.kind}
								on_change={(next) => {
									if (next === 'staff' || next === 'external') {
										editDraft.kind = next;
										if (next === 'external') editDraft.admin = false;
									}
								}}
								aria-label={t('Kind')}
							/>
						</label>
						<label class="flex flex-col gap-1">
							<span class="text-meta">{t('Team')}</span>
							<Combobox
								clearable
								placeholder={t('No team')}
								options={teams}
								value={editDraft.team}
								on_change={(team) => {
									editDraft.team = team;
								}}
								aria-label={t('Team')}
							/>
						</label>
						<label class="flex items-center gap-2">
							<Checkbox bind:checked={editDraft.admin} disabled={editDraft.kind === 'external'} />
							{t('Admin')}
						</label>
						<label class="flex items-center gap-2">
							<Checkbox bind:checked={editDraft.active} />
							{t('Active')}
						</label>
						<label class="flex flex-col gap-1">
							<span class="text-meta">{t('Mobile number')}</span>
							<PhoneInput
								{ctx}
								value={editDraft.phone}
								on_change={(v) => {
									editDraft.phone = typeof v === 'string' ? v : null;
								}}
							/>
						</label>
						<label class="flex flex-col gap-1">
							<span class="text-meta">{t('Telegram')}</span>
							<Input
								class="h-8"
								placeholder="@handle"
								aria-label={t('Telegram')}
								bind:value={editDraft.telegram}
							/>
						</label>
						<label class="flex flex-col gap-1">
							<span class="text-meta">{t('Slack')}</span>
							<Input
								class="h-8"
								placeholder="U0123ABCD"
								aria-label={t('Slack')}
								bind:value={editDraft.slack}
							/>
						</label>
						<label class="flex flex-col gap-1">
							<span class="text-meta">{t('Discord')}</span>
							<Input
								class="h-8"
								placeholder="123456789012345678"
								aria-label={t('Discord')}
								bind:value={editDraft.discord}
							/>
						</label>
					</div>
				{/if}
			</DetailSheet>
		{/if}
	{:else}
		{@const i = invitations.find((x) => x.id === open?.id)}
		{#if i !== undefined}
			<DetailSheet
				{ctx}
				memory="person"
				title={i.email}
				acts={invitationActs(i)}
				on_close={close}
				fields={[
					{ label: t('Team'), value: i.team },
					{ label: t('Status'), value: i.status },
					{ label: t('External'), value: i.external ? t('Yes') : t('No') },
					{ label: t('Expires'), value: when(i.expires_at) }
				]}
			/>
		{/if}
	{/if}
{/if}

{#snippet one()}
	<div class="flex flex-col gap-3 pt-3">
		<Input
			class="h-8"
			type="email"
			placeholder={t('Email')}
			aria-label={t('Email')}
			bind:value={form.email}
		/>
		<PhoneInput
			{ctx}
			value={form.phone}
			on_change={(v) => (form.phone = typeof v === 'string' ? v : null)}
		/>
		<p class="text-meta">{t('Enter an email or a mobile number.')}</p>
		<Combobox
			clearable
			placeholder={t('No team')}
			aria-label={t('Team')}
			options={teams}
			value={form.team || null}
			on_change={(v) => (form.team = v ?? '')}
		/>
		<label class="flex items-center gap-2 text-sm">
			<Checkbox bind:checked={form.external} />
			{t('External')}
		</label>
	</div>
{/snippet}
{#snippet bulk()}
	<div class="flex flex-col gap-3 pt-3">
		<label
			class={[
				'flex cursor-pointer flex-col items-center justify-center gap-1 rounded-md border border-dashed px-4 py-8 text-center text-sm',
				csvDrop.dragging ? 'border-brand bg-brand-muted' : 'bg-muted/20'
			]}
			{@attach csvDrop.zone}
			data-invite-drop
		>
			<Icon name="lucide:upload" class="size-5 text-muted-foreground" />
			<span>{csv?.name ?? t('Drop a CSV file here, or click to choose one.')}</span>
			<input {@attach csvDrop.input} {...csvDrop.input_attrs()} class="sr-only" />
		</label>
		<p class="text-meta">
			{t(
				'Columns: email, phone, team, external. Each row needs an email or a mobile number; up to 1000 rows.'
			)}
			<a class="underline" href={TEMPLATE} download="invitations.csv">{t('Download template')}</a>
		</p>
		{#if csv !== null}
			{#if csv.errors.length > 0}
				<ul class="max-h-32 overflow-auto text-xs text-destructive" role="alert" data-invite-errors>
					{#each csv.errors as message (message)}<li>{message}</li>{/each}
				</ul>
			{:else}
				<p class="text-sm" role="status">
					{t('{n} people ready to invite').replace('{n}', String(csv.rows.length))}
				</p>
			{/if}
		{/if}
	</div>
{/snippet}

<Dialog.Root
	open={inviteDialog !== null}
	on_open_change={(o) => {
		if (!o) closeDialog();
	}}
>
	<Dialog.Content class="max-w-md">
		<Dialog.Header><Dialog.Title>{t('Invite')}</Dialog.Title></Dialog.Header>
		{#if s !== null && inviteDialog !== null}
			{@const dialog = inviteDialog}
			<form
				class="flex flex-col gap-3"
				onsubmit={(e) => {
					e.preventDefault();
					invite();
				}}
			>
				<Tabs
					level={2}
					orientation="horizontal"
					value={dialog.tab}
					on_value_change={(v) => (dialog.tab = v === 'bulk' ? 'bulk' : 'one')}
					tabs={[
						{ name: 'one', title: t('One person'), icon: 'lucide:user-plus', body: one },
						{ name: 'bulk', title: t('Bulk import'), icon: 'lucide:upload', body: bulk }
					]}
				/>
				{#if error !== null}<p role="alert" class="text-sm text-destructive">{error}</p>{/if}
				<Dialog.Footer>
					<Button variant="outline" onclick={closeDialog}>{t('Cancel')}</Button>
					<Button type="submit" disabled={dialog.submitting || !ready}>{t('Invite')}</Button>
				</Dialog.Footer>
			</form>
		{/if}
	</Dialog.Content>
</Dialog.Root>

<Dialog.Root
	open={emailDialog !== null}
	on_open_change={(o) => {
		if (!o) emailDialog = null;
	}}
>
	<Dialog.Content class="max-w-md">
		<Dialog.Header>
			<Dialog.Title>
				{emailDialog?.currentEmail ? t('Change email') : t('Set email')}
			</Dialog.Title>
		</Dialog.Header>
		{#if emailDialog !== null}
			{@const dialog = emailDialog}
			<form
				class="flex flex-col gap-3"
				onsubmit={(e) => {
					e.preventDefault();
					if (dialog.submitting || dialog.email.trim() === '') return;
					dialog.submitting = true;
					dialog.error = null;
					fork(
						submitEmailChange(dialog.memberId, dialog.memberRevision, dialog.email).pipe(
							Effect.ensuring(
								Effect.sync(() => {
									if (emailDialog !== null) emailDialog.submitting = false;
								})
							)
						)
					);
				}}
			>
				<p class="text-meta">
					{t(
						'We will send a verification link to the new email address. The change takes effect after it is confirmed.'
					)}
				</p>
				<label class="flex flex-col gap-1 text-sm">
					<span class="text-meta">{t('New email address')}</span>
					<Input
						class="h-8"
						type="email"
						placeholder="name@example.com"
						aria-label={t('New email address')}
						bind:value={dialog.email}
					/>
				</label>
				{#if dialog.error !== null}
					<p role="alert" class="text-sm text-destructive">{dialog.error}</p>
				{/if}
				<Dialog.Footer>
					<Button
						variant="outline"
						disabled={dialog.submitting}
						onclick={() => (emailDialog = null)}
					>
						{t('Cancel')}
					</Button>
					<Button
						type="submit"
						disabled={dialog.submitting || dialog.email.trim() === ''}
						data-email-change-submit
					>
						{t('Send verification')}
					</Button>
				</Dialog.Footer>
			</form>
		{/if}
	</Dialog.Content>
</Dialog.Root>
