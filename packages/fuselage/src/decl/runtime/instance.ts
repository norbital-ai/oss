// A read `sys_integration` row as an instance of its definition. A module of its own: a script starts with it (`VALUES`).
import type { InstanceId, IntegrationName, Is } from '../names.ts';
import type { Id } from '../values.ts';

/**
 * Checks the definition of a read integration instance before using its id in a definition-pinned ref (`ctx.send`,
 * `ctx.request`, a notice's `via`), without a cast; throws `RangeError` for another definition's instance.
 * @example
 * const sys_integration = yield* ctx.query.sys_integration({ name: 'default', where: { name: { eq: 'Hotline' } }, limit: 1 });
 * yield* ctx.send(instance_id('whatsapp', sys_integration.rows[0]), { to, text });
 */
export function instance_id<const D extends string>(
	definition: Is<D, IntegrationName>,
	instance: { readonly id: Id<'sys_integration'>; readonly integration: string }
): InstanceId<D> {
	if (!is_instance<D>(definition, instance))
		throw new RangeError(`Expected an instance of '${definition}', got '${instance.integration}'`);
	return instance.id;
}
/** Narrows a read instance and its id by its declared integration definition. */
export function is_instance<const D extends string>(
	definition: Is<D, IntegrationName>,
	instance: { readonly id: Id<'sys_integration'>; readonly integration: string }
): instance is { readonly id: InstanceId<D>; readonly integration: D } {
	return instance.integration === definition;
}
