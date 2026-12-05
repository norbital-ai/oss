// OpenCode model tool policy (`packages/core/src/tool/model-policy.ts`), matched 1-1:
// GPT-5+ models edit with `workspace_patch` (hiding `workspace_edit` and `workspace_write`);
// every other concrete model edits with `workspace_edit` and `workspace_write` (hiding `workspace_patch`).
// Abstract aliases (`default`, `strong`, `fast`) or unknown models hide none.
// MIT License, Copyright (c) 2025 opencode.

const ABSTRACT_MODELS: ReadonlySet<string> = new Set(['default', 'strong', 'fast']);
const EMPTY: ReadonlySet<string> = new Set();
const HIDE_EDIT_WRITE: ReadonlySet<string> = new Set(['workspace_edit', 'workspace_write']);
const HIDE_PATCH: ReadonlySet<string> = new Set(['workspace_patch']);

/** True iff `modelId` is a GPT-5+ model family that OpenCode routes to `patch` instead of `edit`/`write`. */
export function usesPatchModel(modelId: string): boolean {
	const id = modelId.toLowerCase();
	return id.includes('gpt-') && !id.includes('oss') && !id.includes('gpt-4');
}

/** Returns the workspace edit tools hidden for `modelId` under OpenCode's model policy. */
export function hiddenEditToolsForModel(modelId: string | undefined): ReadonlySet<string> {
	if (modelId === undefined) return EMPTY;
	const trimmed = modelId.trim();
	if (trimmed === '' || ABSTRACT_MODELS.has(trimmed.toLowerCase())) return EMPTY;
	return usesPatchModel(trimmed) ? HIDE_EDIT_WRITE : HIDE_PATCH;
}
