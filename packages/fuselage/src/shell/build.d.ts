// Set by the workspace entry `fuselage build` writes (fuselage-cli's `compiler/artifact/client.ts`, `globalThis.__FUSELAGE_BUILD__`), not a
// `define`: the shared platform layer cannot carry one workspace's versions. Read by the account menu.
declare const __FUSELAGE_BUILD__: {
	workspace: string | null;
	fuselage: string | null;
	/** Built on the local checkout's Fuselage (`env link`), not a published release. */
	local: boolean;
	node: string;
};
// ui's product mark, a URL the client build (vite) resolves; the access pages' header shows it.
declare module '@norbital-ai/ui/assets/logo.svg' {
	const url: string;
	export default url;
}
