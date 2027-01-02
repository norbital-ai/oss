import { Effect, Option } from 'effect';
import type * as HttpServerRequest from 'effect/http/HttpServerRequest';
import type { Authority } from '../../engine/contracts.ts';
import type { EngineManifest } from '../../engine/manifest.ts';
import { Identity } from '../../engine/services.ts';
import { audience_of, can_open_kiosk, kiosk_of, kiosk_policies } from '../nav.ts';
import { HEADERS } from '../../protocol/wire.ts';
import type { FuselageError } from '../../protocol/errors.ts';

export const KIOSK_PATH = /^[a-z][a-z0-9_]*(?:\/[a-z][a-z0-9_]*)*$/;

export const requestKiosk = (
	request: HttpServerRequest.HttpServerRequest,
	query: boolean
): Option.Option<string> => {
	const value =
		request.headers[HEADERS.kiosk.toLowerCase()] ??
		(query ? new URL(request.url, 'http://fuselage.local').searchParams.get('kiosk') : null);
	return value !== null && value !== undefined && KIOSK_PATH.test(value)
		? Option.some(value)
		: Option.none();
};
export const kioskAuthority = Effect.fn('shell.kioskAuthority')(function* (
	manifest: EngineManifest,
	name: string,
	member: Authority | null,
	visitor: { readonly id: string; readonly anonymous: boolean }
) {
	const spec = kiosk_of(manifest, name);
	if (spec === undefined) return Option.none<Authority>();
	const isPublic = audience_of(spec) === 'public';
	const policies = kiosk_policies(spec);
	if (
		policies === undefined ||
		policies.length === 0 ||
		policies.some((policy) => manifest.policies[policy] === undefined) ||
		(member === null ? !isPublic : !can_open_kiosk(spec, member, name))
	)
		return Option.none<Authority>();
	const identity = yield* Identity;
	const visitorActor = {
		kind: 'visitor' as const,
		app: name,
		visitor: visitor.id,
		...(visitor.anonymous ? { anonymous: true as const } : {})
	};
	const authority = yield* identity.authority(
		isPublic
			? {
					actor: visitorActor,
					policies,
					admin: false,
					kiosk: name
				}
			: {
					actor: member?.actor ?? visitorActor,
					policies,
					admin: false,
					kiosk: name,
					...(member?.teamTree === undefined ? {} : { teamTree: member.teamTree })
				},
		`kiosk:${name}:${isPublic || member === null ? `visitor:${visitor.id}:${visitor.anonymous}` : member.key}`
	);
	return Option.some({ ...authority, kiosk: name });
});
type KioskBoot =
	| { readonly _tag: 'Unknown' }
	| { readonly _tag: 'SignIn' }
	| { readonly _tag: 'Closed'; readonly message: string }
	| { readonly _tag: 'Member'; readonly authority: Authority }
	| { readonly _tag: 'Visitor'; readonly authority: Authority };
export const kioskBoot = Effect.fn('shell.kioskBoot')(function* (
	manifest: EngineManifest,
	name: string,
	member: Authority | null,
	visitor: { readonly id: string; readonly anonymous: boolean }
): Effect.fn.Return<KioskBoot, FuselageError, Identity> {
	const spec = kiosk_of(manifest, name);
	if (spec === undefined) return { _tag: 'Unknown' };
	const isPublic = audience_of(spec) === 'public';
	if (member === null && !isPublic) return { _tag: 'SignIn' };
	const authority = yield* kioskAuthority(manifest, name, member, visitor);
	return Option.isNone(authority)
		? { _tag: 'Closed', message: 'This kiosk is not open to you.' }
		: isPublic || member === null
			? { _tag: 'Visitor', authority: authority.value }
			: { _tag: 'Member', authority: authority.value };
});
