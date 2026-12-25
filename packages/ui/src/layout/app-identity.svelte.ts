import { getContext, setContext, type Snippet } from 'svelte';

/**
 * What an open page tells the shell above it: its header actions, and its identity. The hero is the app's own, from the
 * manifest; only a page with no app in the viewer's navigation (a visitor's) shows this identity there.
 */
export type AppIdentity = {
	readonly title?: string | undefined;
	readonly description?: string | null | undefined;
	readonly icon?: string | undefined;
	readonly banner?: string | null | undefined;
	readonly thumbnail?: string | null | undefined;
	readonly actions?: Snippet | undefined;
};

/**
 * Where an `AppShell` tells the chrome above it, for as long as it is mounted. A page left stays mounted until the next is
 * ready, so there can be two: the one opened last speaks, and a page gone back to before it went speaks again.
 */
export type AppIdentitySlot = {
	/** `page` is read live; the returned function takes it back. */
	readonly publish: (page: AppIdentity) => () => void;
};

const APP_IDENTITY_KEY = Symbol.for('norbital.ui.app-identity');

/** Opens the slot for everything rendered beneath the shell. */
export const set_app_identity_slot = (slot: AppIdentitySlot): AppIdentitySlot =>
	setContext(APP_IDENTITY_KEY, slot);

/**
 * `null` when no shell is above this component — an app mounted standalone in a test or a story.
 * Callers fall back to static metadata in that case rather than dropping identity on the floor.
 */
export const get_app_identity_slot = (): AppIdentitySlot | null =>
	getContext<AppIdentitySlot | undefined>(APP_IDENTITY_KEY) ?? null;
