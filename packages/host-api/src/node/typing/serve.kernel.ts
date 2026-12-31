// Pure zero-dependency kernel of the type service's process (`./serve.ts`): whether it goes on.
// Directly imported by both `serve.ts` and `serve.verify.tla.ts`.

/**
 * Whether the process goes on, asked every few seconds and again as each question arrives. It ends once the known socket
 * is another's, once nobody has asked for `idleLimitMs`, and once the folder it was started from is gone: whoever asked
 * first started it from their own, which a check of a copied workspace takes away as it ends, and a process without its
 * folder can start no compiler and read none of its own declarations.
 */
export const goesOn = (
	at: Readonly<{ ours: boolean; rooted: boolean; idleMs: number; idleLimitMs: number }>
): boolean => at.ours && at.rooted && at.idleMs <= at.idleLimitMs;
