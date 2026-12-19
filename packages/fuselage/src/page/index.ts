// Page types and standalone helpers. The shell hands each component its own context.
import type { ViewNames } from '../decl/ctx.ts';
import type { AutomationName, Is } from '../decl/names.ts';
import type { Id } from '../decl/values.ts';
import type { StartInput } from '../decl/runtime/facilities.ts';
import type { RunState } from '../protocol/shell-schemas.ts';
import type { PageFuselage } from './page-fuselage.ts';
import type { ShellFuselage } from '../shell/runtime.ts';
import type { PublicClient } from '../shell/public/client.ts';
import type { UiContext } from '@norbital-ai/ui';
export type { PageFuselage } from './page-fuselage.ts';
export type { PageSnapshotHost } from './fuselage.ts';
export { file_ref } from './file-ref.ts';
export { default as Connections } from './Connections.svelte';
export { default as IntegrationCard } from './IntegrationCard.svelte';
export { default as IntegrationSetup } from './IntegrationSetup.svelte';
export {
	decodeStoredStatus,
	resolveConnectionState,
	type ConnectionAction,
	type ConnectionCta,
	type ConnectionFsmInput,
	type ConnectionPhase,
	type ConnectionSnapshot,
	type ConnectionTone,
	type StoredStatus
} from './connection-fsm.ts';
export type { IntegrationOffer } from '../protocol/schema.ts';
export type { IntegrationSetupProps, IntegrationUi } from '../shell/integration/setup.ts';
import type * as Own from '../shell/integration/setup.ts';
/** The props of a definition's `+settings.svelte`: its connection's configuration, edited in place of the generated fields. */
export type IntegrationSettingsProps = Omit<Own.IntegrationSettingsProps, 'ctx' | 'connection'> & {
	ctx: PageContext;
	connection: Id<'sys_integration'> | null;
};
/** The props of a definition's `+<name>.view.svelte`: a tab of its own, titled by the message `integrations.<integration>.views.<name>`. */
export type IntegrationViewProps = { ctx: PageContext; connection: Id<'sys_integration'> };

/**
 * A page's `ctx`: the typed page operations (`PageFuselage`), the page's locale and zone, the viewer's `catalog` (the models
 * and outputs it may read and write), the `device` it runs on, `href` to app pages, the workspace `org`, the agent panel,
 * integration instance controls and the run ledger (`runs`). Its `ui` is what every `@norbital-ai/ui` view takes, so a
 * page passes `ctx` whole (`<Table {ctx} of="projects">`). Nothing else of the shell client is the page's.
 */
export interface PageContext
	extends PageFuselage,
		UiContext,
		Pick<
			ShellFuselage,
			| 'locale'
			| 'tz'
			| 'catalog'
			| 'device'
			| 'href'
			| 'org'
			| 'agent'
			| 'integration'
			| 'integration_offers'
			| 'integration_ui'
			| 'integration_sync_health'
			| 'integration_log'
			| 'personal_connections'
		> {
	/**
	 * The run ledger, live: the newest `limit` runs of `automation` the viewer may see that `where` matches, newest first.
	 * The host filters before it counts, and an `input` condition matches only a run whose input the viewer may read.
	 * `stop(id)` stops one.
	 */
	runs: (<const A extends string>(
		automation: Is<A, AutomationName>,
		options: NoInfer<{ readonly where?: RunsWhere<A>; readonly limit: number }>
	) => ReturnType<ShellFuselage['runs']>) &
		Pick<ShellFuselage['runs'], 'stop'>;
}
/** `ctx.runs`' `where`: equality on a run's `id`, its `status` or the whole input automation `A` declares. */
type RunsWhere<A> = {
	readonly id?: { readonly eq: string };
	readonly status?: { readonly eq: RunState };
	readonly input?: { readonly eq: StartInput<A> };
};
/**
 * A public page's `ctx`: `PageContext`'s counterpart for apps whose audience is not members, over the public client.
 *
 * The page renders on the server: Svelte renders synchronously, the engine resolves the reads that render used (as the
 * caller, metered by the guest's CPU, heap, crossing and read-byte limits) and renders again with their answers, then
 * the browser hydrates from those answers and the same queries go live. Read initial data with `ctx.query`, filter by
 * `ctx.location` (workspace-relative pathname and search), and start writes and device work on mount. Each route
 * loads only its own browser graph; navigation is a document request.
 */
export interface PublicPageContext
	extends PageFuselage,
		UiContext,
		Pick<PublicClient, 'locale' | 'tz' | 'device' | 'href' | 'org' | 'location'> {}

// ui's views are typed by the same names: `of`, `columns`, `values`, `record` and ids per model.
declare module '@norbital-ai/ui' {
	interface Workspace {
		names: ViewNames;
	}
}
