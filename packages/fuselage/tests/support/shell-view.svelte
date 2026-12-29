<script lang="ts">
	import type { UiContext } from '@norbital-ai/ui';
	import type { ShellApi } from '../../src/shell/api-types.ts';
	import type { ShellFuselage } from '../../src/shell/runtime.ts';
	import type { PersonalApprovalsSubRoute } from '../../src/shell/nav.ts';
	import { view_client } from '../../src/page/view-client.ts';
	import Runs from '../../src/shell/runs/Runs.svelte';
	import Audit from '../../src/shell/audit/Audit.svelte';
	import Inbox from '../../src/shell/inbox/Inbox.svelte';
	let {
		api,
		fuselage,
		t,
		view,
		on_request = () => {}
	}: {
		api: ShellApi;
		fuselage: ShellFuselage;
		t: (key: string) => string;
		view: 'runs' | 'audit' | 'inbox';
		on_request?: (id: string | null) => void;
	} = $props();
	// svelte-ignore state_referenced_locally
	const ui = view_client(fuselage, {}, {});
	const ctx: UiContext = {
		ui: {
			fuselage: ui,
			kinds: {
				locale: 'en',
				get zone() {
					return fuselage.tz;
				}
			}
		}
	};
	let inboxSub = $state<PersonalApprovalsSubRoute>({ kind: 'ongoing' });
	const navigateInbox = (href: string) => {
		const path = href.split('?')[0] ?? href;
		if (path === '/personal/approvals/completed') {
			inboxSub = { kind: 'completed' };
			on_request(null);
		} else if (path === '/personal/approvals/ongoing' || path === '/personal/approvals') {
			inboxSub = { kind: 'ongoing' };
			on_request(null);
		} else if (path.startsWith('/personal/approvals/')) {
			const id = decodeURIComponent(path.slice('/personal/approvals/'.length));
			inboxSub = { kind: 'request', id };
			on_request(id);
		}
	};
</script>

{#if view === 'runs'}
	<Runs {ctx} {api} {fuselage} {t} on_run={() => {}} />
{:else if view === 'audit'}
	<Audit {ctx} {api} {t} admin locale="en" catalog={fuselage.catalog} />
{:else}
	<Inbox {ctx} {fuselage} {t} sub={inboxSub} on_navigate={navigateInbox} />
{/if}
