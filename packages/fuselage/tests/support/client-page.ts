/** Every `client-page.svelte` mounted, by its path, with each client it was given while it stood. */
export const clients: { readonly path: string; readonly given: unknown[] }[] = [];
