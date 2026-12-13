import { Effect } from 'effect';
import {
	FacilityFailure,
	type HostToolContext,
	http_allows,
	http_auth,
	http_target,
	Unavailable
} from '@norbital-ai/host-api';
import { layered } from '../../manifest.ts';
import { row as systemRow } from '../../system/rows.ts';
import type { ToolContext } from './types.ts';

const InstanceRow = systemRow('sys_integration', ['id', 'epoch']);

export const viaConnection = Effect.fn('Agents.viaConnection')(function* (
	{ engine: e, authority: a }: ToolContext,
	integration: string,
	request: Parameters<NonNullable<HostToolContext['request']>>[1]
) {
	const sealed = e.credentials,
		http = e.http,
		definition = layered(e.manifest).integrations[integration],
		spec = definition?.http,
		member = a.actor.kind === 'member' ? a.actor.id : null;
	const unavailable = () => FacilityFailure.invalid('The selected connection is unavailable.');
	if (sealed === undefined || http === undefined || spec === undefined)
		return request.instance === undefined ? undefined : yield* unavailable();
	const workspace = a.admin || spec.lend === true;
	const [row, other] = yield* e.db.rows(InstanceRow, {
		text: `SELECT id, epoch FROM sys_integration
			WHERE integration = $1 AND active AND (owner = $2 OR (owner IS NULL AND $3))
			AND ($4::text IS NULL OR id = $4) LIMIT 2`,
		params: [integration, member, workspace, request.instance ?? null]
	});
	if (row === undefined)
		return request.instance === undefined ? undefined : yield* unavailable();
	if (other !== undefined)
		return yield* FacilityFailure.invalid(
			'Multiple connections are available. Ask which account to use and pass its sys_integration id as instance.'
		);
	if (!spec.base_url.startsWith('https://') || definition?.oauth !== undefined)
		return yield* new FacilityFailure({
			kind: 'unsupported',
			message: `the ${integration} connection takes no host request`
		});
	const url = yield* Effect.try({
		try: () => http_target(spec.base_url, request.path),
		catch: (error) =>
			error instanceof FacilityFailure
				? error
				: FacilityFailure.invalid('the request URL is invalid')
	});
	if (!http_allows(spec.allow, spec.base_url, request.method, url))
		return yield* new FacilityFailure({
			kind: 'unsupported',
			message: `this connection does not allow ${request.method.toUpperCase()} ${url.pathname}`
		});
	// The connection may have changed since selection. Check the row read with its credential.
	const { row: current, values, epoch } = yield* sealed.read(row.id);
	if (
		epoch !== row.epoch ||
		(request.epoch !== undefined && epoch !== request.epoch) ||
		!current.active ||
		current.integration !== integration ||
		(current.owner === null ? !workspace : current.owner !== member)
	)
		return yield* unavailable();
	const signed = http_auth(spec.auth, values.get('credential'));
	if (signed === undefined)
		return yield* new Unavailable({
			facility: 'http',
			reason: 'the connection is not paired: its credential is missing'
		});
	const response = yield* http.fetch(
		{
			method: request.method.toUpperCase(),
			url: url.href,
			headers: Object.entries({
				'user-agent': 'norbital',
				...(request.accept === undefined ? {} : { accept: request.accept }),
				...signed
			})
		},
		{ redirects: 5, max_bytes: request.max_bytes }
	);
	return { ...response, instance: row.id, epoch };
});
