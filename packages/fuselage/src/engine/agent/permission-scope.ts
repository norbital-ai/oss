// What a confirmable call needs the person's permission for, as scope keys a session grant ("allow similar") can cover.
import { isJsonObject } from '@norbital-ai/store';
import type { Json } from '../../decl/values.ts';
import { sessionScoped } from '../../protocol/schema.ts';

/**
 * Derives the atomic permission-nature scopes required by a confirmable call.
 * Multi-callable `act` calls split into one atomic scope per callable (`act:a.create`, `act:b.update`)
 * so granting a compound batch also authorizes its individual callables later without leaking unrelated ones.
 */
export function permissionScopesOf(name: string, input: Json): readonly string[] {
	if (name === 'act' && isJsonObject(input) && isJsonObject(input['acts'])) {
		const callables = [...new Set(Object.keys(input['acts']))].sort();
		if (callables.length > 0) return callables.map((c) => `act:${c}`);
	}
	if (name === 'run' && isJsonObject(input) && typeof input['automation'] === 'string') {
		return [`run:${input['automation']}`];
	}
	if (name === 'decide' && isJsonObject(input) && typeof input['decision'] === 'string') {
		return [`decide:${input['decision']}`];
	}
	if (name === 'sync' && isJsonObject(input))
		return [`sync:${String(input['model'])}.${String(input['sync'])}`];
	if (name === 'settings' && isJsonObject(input) && typeof input['op'] === 'string')
		return [`settings:${input['op']}`];
	if (name === 'signed_in' && isJsonObject(input)) {
		const [, change] = Array.isArray(input['args']) ? input['args'] : [];
		if (isJsonObject(change) && typeof change['site'] === 'string')
			return [`browser:${change['site']}`];
	}
	if (name === 'mcp' && isJsonObject(input))
		return [`mcp:${String(input['server'])}.${String(input['tool'])}`];
	return [`tool:${name}`];
}

/** Derives a compact display/storage scope key for a confirmable call. */
export function permissionScopeOf(name: string, input: Json): string {
	const scopes = permissionScopesOf(name, input);
	if (scopes.length > 1 && scopes.every((s) => s.startsWith('act:'))) {
		return `act:${scopes.map((s) => s.slice(4)).join(',')}`;
	}
	return scopes[0] ?? `tool:${name}`;
}

/**
 * The atomic scope keys a session grant ("allow similar") of a stored scope string covers, a compound
 * `act:a.create,b.update` split. A scope `sessionScoped` refuses covers none: the person confirms each such call.
 */
export function expandPermissionScope(scope: string): readonly string[] {
	if (!sessionScoped(scope)) return [];
	if (scope.startsWith('act:')) {
		const parts = scope
			.slice(4)
			.split(',')
			.map((s) => s.trim())
			.filter((s) => s !== '');
		if (parts.length > 0) return parts.map((c) => `act:${c}`);
	}
	return [scope];
}

/** True iff every atomic scope required by `(name, input)` is present in `granted`. */
export function scopeMatches(granted: ReadonlySet<string>, name: string, input: Json): boolean {
	if (granted.size === 0) return false;
	return permissionScopesOf(name, input).every((s) => granted.has(s));
}
