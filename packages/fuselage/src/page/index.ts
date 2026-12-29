// Page types and standalone helpers. The shell hands each component its own context.
import type { ViewNames } from '../decl/ctx.ts';
import type { Id } from '../decl/values.ts';
import type { WorkspaceClient } from '../decl/workspace-client.ts';
import type { PageFuselage } from './page-fuselage.ts';
import type { ShellFuselage } from '../shell/runtime.ts';
import type { PublicClient } from '../shell/public/client.ts';
import type { UiContext } from '@norbital-ai/ui';
export type { PageFuselage } from './page-fuselage.ts';
export type { PageSnapshotHost } from './fuselage.ts';
export { file_ref } from './file-ref.ts';
export { everyPage, type EveryPageResult, type PageRead } from './every-page.ts';
export { default as ConnectionBadge } from './ConnectionBadge.svelte';
export { default as Connections } from './Connections.svelte';
export { default as IntegrationSetup } from './IntegrationSetup.svelte';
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
 * and queries it may read and write), the `device` it runs on, `href` to app pages, the workspace `org`, the agent panel,
 * integration instance controls, and the workspace's runs, log, audit trail and settings (`WorkspaceClient`). Its `ui` is what every `@norbital-ai/ui` view takes, so a
 * page passes `ctx` whole (`<Table {ctx} of="projects">`). Nothing else of the shell client is the page's.
 */
export interface PageContext
	extends
		PageFuselage,
		UiContext,
		WorkspaceClient,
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
			| 'personal_connections'
		> {}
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
	extends
		PageFuselage,
		UiContext,
		Pick<PublicClient, 'locale' | 'tz' | 'device' | 'href' | 'org' | 'location'> {}

// ui's views are typed by the same names: `of`, `columns`, `values`, `record` and ids per model.
declare module '@norbital-ai/ui' {
	interface Workspace {
		names: ViewNames;
	}
}
