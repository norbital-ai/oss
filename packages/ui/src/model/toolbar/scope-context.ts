// Lightweight context shared between `ViewToolbar` and `ScopeBar` so `ViewToolbar` lets a
// nested `ScopeBar` manage its own per-item overflow compaction instead of collapsing the slot wholesale.
import { getContext, setContext } from 'svelte';

const KEY = Symbol('norbital:ui:toolbar-scope');

export type ToolbarScopeHost = {
	readonly register: () => () => void;
};

export function provide_toolbar_scope(host: ToolbarScopeHost): void {
	setContext(KEY, host);
}

export function use_toolbar_scope(): ToolbarScopeHost | undefined {
	return getContext<ToolbarScopeHost | undefined>(KEY);
}
