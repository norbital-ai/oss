// A release's `HOST_API` export (its Fuselage's `build/host-api.js`) decoded as the version it declares. Only the shape is
// decoded: what its functions answer is the release's own, and each host decodes what it acts on.
import { Schema } from 'effect';
import type {
	CodeModeLinter,
	HostApiV2,
	HostApiV3,
	HostApiV4,
	HostApiV5,
	HostApiV6
} from '../host.ts';

const fn = <F>() => Schema.declare((u: unknown): u is F => typeof u === 'function');
const fields = {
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
	links: fn<HostApiV6['links']>()
};
const before_v4 = {
	...fields,
	guest_execution: Schema.Literal('source'),
	codeModeLinter: Schema.optionalKey(fn<CodeModeLinter>()),
	activate: fn<HostApiV3['activate']>(),
	branch: fn<HostApiV3['branch']>()
};
/** Decodes a `HOST_API` that declares version 2. */
export const host_api_v2: (raw: unknown) => HostApiV2 = Schema.decodeUnknownSync(
	Schema.Struct({ ...before_v4, version: Schema.Literal(2) })
);
/** Decodes a `HOST_API` that declares version 3. */
export const host_api_v3: (raw: unknown) => HostApiV3 = Schema.decodeUnknownSync(
	Schema.Struct({ ...before_v4, version: Schema.Literal(3) })
);
/** Decodes a `HOST_API` that declares version 4. */
export const host_api_v4: (raw: unknown) => HostApiV4 = Schema.decodeUnknownSync(
	Schema.Struct({
		...fields,
		version: Schema.Literal(4),
		activate: fn<HostApiV4['activate']>(),
		branch: fn<HostApiV4['branch']>()
	})
);
/** Decodes a `HOST_API` that declares version 5. */
export const host_api_v5: (raw: unknown) => HostApiV5 = Schema.decodeUnknownSync(
	Schema.Struct({
		...fields,
		version: Schema.Literal(5),
		activate: fn<HostApiV5['activate']>(),
		branch: fn<HostApiV5['branch']>()
	})
);
/** Decodes a `HOST_API` that declares version 6. */
export const host_api_v6: (raw: unknown) => HostApiV6 = Schema.decodeUnknownSync(
	Schema.Struct({
		...fields,
		version: Schema.Literal(6),
		activate: fn<HostApiV6['activate']>(),
		branch: fn<HostApiV6['branch']>()
	})
);
const declared = Schema.decodeUnknownOption(Schema.Struct({ version: Schema.Number }));
/** The version a `HOST_API` declares, read before the rest of it, so a host refuses another version by number. */
export const host_api_version = (raw: unknown): number | undefined => {
	const read = declared(raw);
	return read._tag === 'Some' ? read.value.version : undefined;
};
