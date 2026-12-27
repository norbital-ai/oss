// A release's `HOST_API` export (its Fuselage's `build/host-api.js`) decoded as the version it declares. Only the shape is
// decoded: what its functions answer is the release's own, and each host decodes what it acts on.
import { Schema } from 'effect';
import type { HostApiV6, HostApiV7 } from '../host.ts';

const fn = <F>() => Schema.declare((u: unknown): u is F => typeof u === 'function');
const hostApiFields = {
	contract: Schema.String,
	cookies: Schema.Struct({ session: Schema.String, preview: Schema.String }),
	cookie_site: fn<HostApiV6['cookie_site']>(),
	needs_guest: fn<HostApiV6['needs_guest']>(),
	verify: fn<HostApiV6['verify']>(),
	describe: fn<HostApiV6['describe']>(),
	frame_policy: fn<HostApiV6['frame_policy']>(),
	schema: Schema.Struct({
		slice: fn<HostApiV6['schema']['slice']>(),
		destructive: fn<HostApiV6['schema']['destructive']>(),
		carry: fn<HostApiV6['schema']['carry']>()
	}),
	activate: fn<HostApiV6['activate']>(),
	branch: fn<HostApiV6['branch']>(),
	links: fn<HostApiV6['links']>()
};
/** Decodes a `HOST_API` that declares version 6. */
export const host_api_v6: (raw: unknown) => HostApiV6 = Schema.decodeUnknownSync(
	Schema.Struct({
		version: Schema.Literal(6),
		...hostApiFields
	})
);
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
