// What a step acts with: whom it serves and with what authority, and the `ToolContext` its tools run on.
import { type HostSkill, Port, type SearchRequest, type WorkspaceNote } from '@norbital-ai/host-api';
import { Effect, Schema } from 'effect';
import type { Json } from '../../decl/values.ts';
import { LIMITS, type Authority } from '../contracts.ts';
import { MSG } from '../conversations/store.ts';
import { sql } from '../db/sql.ts';
import type { TenantDbShape } from '../db/tenant-db.ts';
import { activeEnvoys, envoySpec } from '../envoys/spec.ts';
import type { EngineError } from '../errors.ts';
import { type Authorities, preview_as } from '../identity/actor.ts';
import type { EngineManifest } from '../manifest.ts';
import { hears } from '../notifications/workspace.ts';
import { type Convert, Drivers } from '../ports.ts';
import type { LiveShape } from '../services.ts';
import { approvedSessionScopes } from './calls.ts';
import { scopeMatches } from './permission-scope.ts';
import type { AgentConfig } from './config.ts';
import { delegation } from './delegation.ts';
import { j } from './json.ts';
import { AGENT_LIMITS } from './limits.ts';
import { mcpConnections } from './mcp.ts';
import { modelListings } from './models.ts';
import {
	inApp,
	rowsOf,
	TASK,
	type As,
	type ConversationRow,
	type MessageRow,
	type Plan
} from './schema.ts';
import { AUTHORING_SKILLS, PLATFORM_SKILLS, platformFile } from './skills.ts';
import { isStudioAuthoringTool } from './tools/host.ts';
import { JOBS, jobs } from './tools/jobs.ts';
import { TEXT_FIRST_BYTES, type Audience, type Skill, type ToolContext } from './tools/types.ts';
import type { AgentRuntime, Attended, Served, TurnState } from './turn-state.ts';

/** Skills by name, each with its files behind `read`. */
const withFiles = <S extends object>(
	skills: { readonly [name: string]: S },
	read: (name: string, path: string, skill: S) => ReturnType<Skill['read']>
) =>
	Object.fromEntries(
		Object.entries(skills).map(([name, skill]) => [
			name,
			{ ...skill, read: (path: string) => read(name, path, skill) }
		])
	);
export const makeWorkspaceSkills = (
	manifest: EngineManifest,
	skillFiles: AgentConfig['skill_files']
): ToolContext['skills'] => ({
	// the platform's skills first, so a workspace skill of the same name replaces one
	...withFiles(PLATFORM_SKILLS, (name, path) => {
		const text = platformFile(name, path);
		return text === undefined
			? Port.unavailable('agent.skills', 'no such bundled reference')
			: Effect.succeed(new TextEncoder().encode(text));
	}),
	...withFiles(manifest.agent.skills, (name, path) =>
		skillFiles === undefined
			? Port.unavailable('agent.skills', 'the host binds no skill files')
			: Port.attempt('agent.skills', () => skillFiles(name, path))
	)
});

const isInternal = ({ actor }: Authority): boolean => actor.kind === 'member' && !actor.external;
/** Who a turn's tools are for; an authority that no longer resolves reads as a member's. */
export const audienceOf = (conv: ConversationRow, authority: Authority | null): Audience => {
	if (conv.kind === TASK) return 'system';
	if (!inApp(conv)) return 'channel';
	return authority !== null && isInternal(authority) ? 'staff' : 'member';
};

type AsMember = Extract<As, { readonly member: string }>;
type AsRun = Extract<As, { readonly run: string }>;
const runAuthority = (authorities: Authorities, { run, policies, admin = false, visitor }: AsRun) =>
	authorities
		.compile(
			{ actor: { kind: 'system', run, by: { platform: 'agent' } }, admin, policies },
			`agent:${run}:${admin ? 'admin:' : ''}${policies.join(',')}`
		)
		.pipe(Effect.map((system) => (visitor === true ? { ...system, visitor } : system)));
/** An administrator's preview of a team or a member, as they may see it now. */
const previewed = Effect.fnUntraced(function* (
	authorities: Authorities,
	db: TenantDbShape,
	publish: LiveShape['publish'],
	member: string,
	{ by, team, impersonate }: NonNullable<AsMember['preview']>
) {
	if (team !== null && member !== by) return null;
	const real = yield* authorities.member(db, publish, by);
	if (real === null || !real.admin) return null;
	const person = impersonate ? { member } : member;
	const seen = yield* preview_as(real, authorities, db, publish, team === null ? person : { team }).pipe(
		Effect.catchTag('FuselageError', (error) =>
			error.code === 'forbidden' || error.code === 'not_found'
				? Effect.succeed(null)
				: Effect.fail(error)
		)
	);
	return seen?.authority ?? null;
});
export const makeAuthorityResolver = (
	config: AgentConfig,
	authorities: Authorities,
	db: TenantDbShape,
	publish: LiveShape['publish']
): ((as: As) => Effect.Effect<Authority | null, EngineError>) =>
	config.resolve ??
	Effect.fn('Agents.authority')(function* (as: As) {
		if ('envoy' in as) {
			const { name, ...sender } = as.envoy;
			return yield* authorities.envoy(db, publish, { envoy: name, ...sender });
		}
		if ('run' in as) return yield* runAuthority(authorities, as);
		const { member, team, preview } = as;
		if (preview !== undefined)
			return yield* previewed(authorities, db, publish, member, preview);
		const own = yield* authorities.member(db, publish, member);
		if (team === undefined) return own;
		return own?.admin && own.actor.kind === 'member'
			? yield* authorities.team(db, own.actor, team)
			: null;
	});

/**
 * The envoy whose conversation this is, and whether its turn is `external` (a public envoy's or an external member's):
 * the external brief, and no view of the workspace's source.
 */
export const servedBy = Effect.fn('Agents.servedBy')(function* (
	db: TenantDbShape,
	conv: ConversationRow,
	{ actor }: Authority
) {
	const id = conv.envoy ?? (actor.kind === 'envoy' ? actor.envoy : null);
	if (id === null)
		return { envoy: undefined, external: actor.kind === 'member' && actor.external };
	const spec = yield* envoySpec(db, id);
	return { envoy: conv.envoy === null ? undefined : spec, external: spec?.audience === 'public' };
});

/**
 * The workspace events whoever an in-app conversation works for hears and it was not told: after its newest event row,
 * else after its first row.
 */
export const unheardEvents = (
	db: TenantDbShape,
	{ events }: AgentConfig,
	conv: ConversationRow,
	authority: Authority
) =>
	Effect.gen(function* () {
		if (events === undefined || !inApp(conv)) return [];
		const since = yield* db.value(
			Schema.NullOr(Schema.String),
			sql(
				`SELECT to_json(coalesce(max((meta->>'at')::timestamptz) FILTER (WHERE meta->>'tag' = 'event'), min(created_at)))#>>'{}'
				 FROM sys_message WHERE conversation = $1`,
				conv.id
			)
		);
		if (since === null) return [];
		return (yield* Port.attempt('agent.events', () => events(since)))
			.filter((note) => hears(note, authority))
			.slice(-AGENT_LIMITS.eventsHeard);
	}).pipe(
		Effect.tapCause(Effect.logWarning),
		Effect.orElseSucceed((): readonly WorkspaceNote[] => [])
	);

/** The messages (`m`) a condition picks, each with its files. */
export const messagesWhere = (db: TenantDbShape, where: string, ...params: Json[]) =>
	db
		.read([sql(`SELECT ${MSG} FROM sys_message m WHERE ${where}`, ...params)])
		.pipe(Effect.flatMap(([found]) => rowsOf(found?.rows ?? [])));

/** The newest row that says whom it acts for: anyone's, or a person's message alone (`role`). */
export const newestSender = (db: TenantDbShape, conversation: string, role: 'user' | null) =>
	messagesWhere(
		db,
		`m.conversation = $1 AND ($2::text IS NULL OR m.role = $2)
		AND m."as" IS NOT NULL AND m."as" <> 'null'::jsonb ORDER BY m.seq DESC LIMIT 1`,
		conversation,
		role
	);

/** The MCP servers and jobs of one turn or confirmed call; a job that outlives it queues its report and wakes it. */
export const openTools = Effect.fnUntraced(function* (
	{ config, drivers, store, detached, watched, steer }: AgentRuntime,
	id: string,
	state: TurnState
) {
	const mcp = yield* mcpConnections(config.engine.db, LIMITS.callMs.tool).pipe(
		Effect.provideService(Drivers, drivers)
	);
	const work = yield* jobs({
		detached,
		watched,
		late: (lines) => steer(id, state.as, lines),
		record: {
			open: (job, label) => store.openJob(id, state.as, job, label),
			close: (record, late) => store.closeJob(id, record, late)
		}
	});
	return { mcp, work };
});

/** The member whose own conversations a search may cover; a group turn searches no one's. */
const searcherOf = (actor: Authority['actor']): string | null => {
	if (actor.kind === 'member') return actor.id;
	return actor.kind === 'envoy' ? (actor.linked?.id ?? null) : null;
};
/** What the tools read back: this conversation's messages, a call's whole result, and what was said before. */
const transcriptReads = (
	{ agent, id }: Attended,
	{ actor }: Authority
): Pick<ToolContext, 'messages' | 'output' | 'history'> => {
	const { db } = agent.config.engine;
	return {
		messages: ({ limit, before = null }) =>
			messagesWhere(
				db,
				`conversation = $1 AND deleted_at IS NULL AND refused IS NULL AND coalesce(role, 'user') IN ('user', 'assistant')
				AND coalesce(state, '') <> 'scheduled' AND ($2::bigint IS NULL OR seq < $2) ORDER BY seq DESC LIMIT $3`,
				id,
				before,
				limit
			),
		output: Effect.fn('Agents.toolOutput')(function* (call) {
			const [result] = yield* db.read([
				sql(
					`SELECT meta->'full' AS full FROM sys_message WHERE conversation = $1 AND meta ? 'full'
					AND ((role = 'tool' AND content->>'id' = $2 AND meta->>'tag' IN ('output', 'confirm'))
						OR (role = 'system' AND meta->>'tag' = 'note' AND (meta->>'notice' = $2 OR meta->>'job' = $2)))
					ORDER BY seq DESC LIMIT 1`,
					id,
					call
				)
			]);
			return result?.rows[0]?.['full'] ?? undefined;
		}),
		history: Effect.fn('Agents.history')(function* (text, scope, limit) {
			// `dm: 'envoy'`: the member's own is their conversations on this instance alone, never their app or another envoy's
			const bound =
				actor.kind === 'envoy' && (yield* envoySpec(db, actor.envoy))?.dm === 'envoy'
					? actor.instance
					: null;
			const [found] = yield* db.read([
				sql(
					`SELECT m.conversation, m.seq, m.role, coalesce(m.author, m.sender_name, m.sender) AS author,
						CASE WHEN length(m.text) > 500 THEN left(m.text, 500) || '… [the first 500 of ' || length(m.text) || ' characters]' ELSE m.text END AS text,
						m.created_at::text AS at
					FROM sys_message m JOIN sys_conversation c ON c.id = m.conversation
					WHERE strpos(lower(m.text), lower($1)) > 0 AND m.role IN ('user', 'assistant') AND m.deleted_at IS NULL
						AND (m.conversation = $2 OR ($3::text IS NOT NULL AND CASE WHEN $5::text IS NULL THEN c.owner = $3 OR m."as"->>'member' = $3
							ELSE c.integration = $5 AND EXISTS (SELECT 1 FROM sys_message p WHERE p.conversation = c.id AND p."as"->'envoy'->>'member' = $3) END))
					ORDER BY m.seq DESC LIMIT $4`,
					text,
					id,
					scope === 'mine' ? searcherOf(actor) : null,
					limit,
					bound
				)
			]);
			return { hits: found?.rows ?? [] };
		})
	};
};

/** What the host gives a staff member in the app, and a system agent's task; nobody else. */
const hostGives = Effect.fnUntraced(function* (
	{ agent, id, state }: Attended,
	authority: Authority
) {
	const { draft, host_tools = [], search, skills } = agent.config;
	const source =
		draft === undefined ? undefined : yield* Port.attempt('agent.draft', () => draft(authority));
	// a tool's own call reads the state it depends on, so its listing holds for the turn
	const key = `${authority.key}:${source === undefined ? 0 : 1}`;
	if (state.hostTools?.for !== key) {
		const listed =
			typeof host_tools === 'function'
				? yield* Port.attempt('agent.host_tools', () => host_tools(authority, { conversation: id }))
				: host_tools;
		const authors = draft === undefined || source !== undefined;
		state.hostTools = {
			for: key,
			tools: authors ? listed : listed.filter((tool) => !isStudioAuthoringTool(tool))
		};
	}
	const given: { readonly [name: string]: HostSkill } =
		skills === undefined ? {} : yield* Port.attempt('agent.skills', () => skills(authority));
	return {
		draft: source,
		host_tools: state.hostTools.tools,
		search: search && ((request: SearchRequest) => search(authority, request)),
		skills: withFiles(given, (_, path, skill) =>
			Port.attempt('agent.skills', () => skill.read(path))
		)
	};
});
const NOTHING_GIVEN = { draft: undefined, host_tools: [], search: undefined, skills: {} };

/** The host's ingest port as `read_file` calls it: a long file's text comes first, without its pictures. */
const ingestThrough =
	(ingest: NonNullable<Convert['Service']['ingest']>): NonNullable<ToolContext['ingest']> =>
	({ sha256, name, mime, key, size }, { page, ...read } = {}) =>
		ingest(
			{ sha256, name, mime, key },
			{
				...read,
				...(page !== undefined
					? { page }
					: size > TEXT_FIRST_BYTES
						? { pictures: false }
						: {})
			}
		).pipe(Port.call('ingest', JOBS.ingestMs));
const STAFF_SKILLS: ReadonlySet<string> = new Set(['research', 'skill-authoring']);
/** The platform's skills by who can use them: authoring ones to authors, research and skill-authoring to in-app staff. */
const teaches = (skill: string, audience: Audience, authors: boolean): boolean => {
	if (AUTHORING_SKILLS.has(skill)) return authors;
	return audience === 'staff' || !STAFF_SKILLS.has(skill);
};
const mayDelegate = ({ authority, conv, envoy }: Served): boolean => {
	if (conv.parent !== null) return false;
	return conv.envoy === null ? isInternal(authority) : envoy?.delegation === 'enabled';
};
/** The person's own zone, as the client that sent the message told it. */
const zoneOf = (asked: MessageRow | undefined): string | undefined =>
	asked?.role === 'user' && typeof asked.content === 'object' ? asked.content?.tz : undefined;

export const buildToolContext = Effect.fn('Agents.context')(function* (
	attended: Attended,
	served: Served,
	model?: string
) {
	const { agent, id, turn, state, mcp, work } = attended;
	const { conv, authority, external, rows } = served;
	const { config, store } = agent,
		{ engine } = config,
		ingest = engine.convert?.ingest;
	if (state.mcpTools?.for !== authority.key)
		state.mcpTools = { for: authority.key, tools: yield* mcp.tools(authority) };
	const audience = audienceOf(conv, authority);
	const host =
		audience === 'system' || audience === 'staff'
			? yield* hostGives(attended, authority)
			: NOTHING_GIVEN;
	const skills = Object.entries(agent.workspaceSkills).filter(
		([name]) =>
			name in engine.manifest.agent.skills || teaches(name, audience, host.draft !== undefined)
	);
	const asked = rows.findLast((row) => row.as !== null && row.role === 'user'),
		scopes = approvedSessionScopes(rows, authority);
	const ctx: ToolContext = {
		engine,
		conv,
		authority,
		bindings: yield* config.bindings,
		turn,
		mode: state.mode === 'plan' ? 'plan' : 'agent',
		inApp: inApp(conv),
		approved: (name, input) => scopeMatches(scopes, name, input),
		tz: zoneOf(asked),
		question: asked?.text ?? undefined,
		child: conv.parent !== null,
		delegation: mayDelegate(served),
		mcp,
		logs: agent.logs,
		mcpTools: state.mcpTools.tools,
		browser_tools: config.browser_tools ?? [],
		attachments: config.attachments,
		ingest: ingest && ingestThrough(ingest),
		// every inward agent reads the source (models, policies) for exact shapes; a public envoy's or external member's turn does not
		workspace: external ? undefined : config.workspace,
		geocoder: config.geocoder,
		...host,
		skills: { ...Object.fromEntries(skills), ...host.skills },
		agents: ['general', ...(yield* activeEnvoys(engine.db)).map((active) => active.id)],
		receipts: state.receipts,
		audience,
		reading: agent.reading,
		validators: agent.validators,
		files: state.files,
		looks: state.looks,
		jobs: work,
		inlineMs: config.host_inline_ms,
		model,
		typeService: config.typeService,
		setPlan: (body) => {
			const revision = (conv.plan?.revision ?? 0) + 1;
			const plan: Plan = { revision, body, status: 'draft', checkpoint: 0, verdicts: 0 };
			return Effect.asVoid(store.setConv(id, 'plan = $2::jsonb', j(plan)));
		},
		ask: (question) => state.ask(question),
		...transcriptReads(attended, authority),
		heard: agent.queue.heard(id),
		notify: (member, via) => store.subscribe(id, member, via),
		preferences: store.preferences,
		aiModels: modelListings(config.ai),
		subagent: delegation(attended, served)
	};
	return ctx;
});
