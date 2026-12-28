// A release's `HOST_API` export (its Fuselage's `build/host-api.js`) decoded as the version it declares. Only the shape is
// decoded: what its functions answer is the release's own, and each host decodes what it acts on.
import { Schema } from 'effect';
import type { HostApiV7 } from '../host.ts';

const fn = <F>() => Schema.declare((u: unknown): u is F => typeof u === 'function');
const hostApiFields = {
	contract: Schema.String,
	cookies: Schema.Struct({ session: Schema.String, preview: Schema.String }),
	cookie_site: fn<HostApiV7['cookie_site']>(),
	needs_guest: fn<HostApiV7['needs_guest']>(),
	verify: fn<HostApiV7['verify']>(),
	describe: fn<HostApiV7['describe']>(),
	frame_policy: fn<HostApiV7['frame_policy']>(),
	schema: Schema.Struct({
		slice: fn<HostApiV7['schema']['slice']>(),
		destructive: fn<HostApiV7['schema']['destructive']>(),
		carry: fn<HostApiV7['schema']['carry']>()
	}),
	activate: fn<HostApiV7['activate']>(),
	branch: fn<HostApiV7['branch']>(),
	links: fn<HostApiV7['links']>()
};
/** Decodes a `HOST_API` that declares version 7. */
export const host_api_v7: (raw: unknown) => HostApiV7 = Schema.decodeUnknownSync(
	Schema.Struct({
		version: Schema.Literal(7),
		...hostApiFields
	})
);
const declared = Schema.decodeUnknownOption(Schema.Struct({ version: Schema.Number }));
/** The version a `HOST_API` declares, read before the rest of it, so a host refuses another version by number. */
export const host_api_version = (raw: unknown): number | undefined => {
	const read = declared(raw);
	return read._tag === 'Some' ? read.value.version : undefined;
};
