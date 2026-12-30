// Page types and standalone helpers. The shell hands each component its own context.
import type { ViewNames } from '../decl/ctx.ts';
import type { Id } from '../decl/values.ts';
import type * as Own from '../shell/integration/setup.ts';
import type { PageContext, PolicyViewNames } from './types.ts';

export type {
	AdminPageContext,
	AppPageContext,
	ModelPageContext,
	ModelRecordView,
	PageContext,
	PageContextFor,
	PolicyViewNames,
	PublicPageContext,
	RecordView
} from './types.ts';
export type { PageFuselage } from './page-fuselage.ts';
export type { PageSnapshotHost } from './fuselage.ts';
export { PolicyRevokedError, type CapabilityReq } from './policy-narrowing.ts';
export { file_ref } from './file-ref.ts';
export { everyPage, type EveryPageResult, type PageRead } from './every-page.ts';
export { default as ConnectionBadge } from './ConnectionBadge.svelte';
export { default as Connections } from './Connections.svelte';
export { default as IntegrationSetup } from './IntegrationSetup.svelte';
export type { IntegrationOffer } from '../protocol/schema.ts';
export type { IntegrationSetupProps, IntegrationUi } from '../shell/integration/setup.ts';

/** The props of a definition's `+settings.svelte`: its connection's configuration, edited in place of the generated fields. */
export type IntegrationSettingsProps = Omit<Own.IntegrationSettingsProps, 'ctx' | 'connection'> & {
	ctx: PageContext<never>;
	connection: Id<'sys_integration'> | null;
};
/** The props of a definition's `+<name>.view.svelte`: a tab of its own, titled by the message `integrations.<integration>.views.<name>`. */
export type IntegrationViewProps = { ctx: PageContext<never>; connection: Id<'sys_integration'> };

// ui's views are typed by the same names: `of`, `columns`, `values`, `record` and ids per model,
// narrowed automatically when `ctx` carries a typed `PageContext<P>`.
declare module '@norbital-ai/ui' {
	interface Workspace {
		names: ViewNames;
		policies: PolicyViewNames;
	}
}
