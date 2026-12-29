// Shared LogLine -> LogViewerEntry mapping, backend-capability FilterPanel helpers,
// and AST lowering for server-filtered LogViewer & Audit views.
import {
	format,
	open_record,
	type FilterCapabilities,
	type Node,
	type Offer,
	type ViewState
} from '@norbital-ai/ui';
import type { LogMetaItem, LogPivot, LogViewerAction, LogViewerEntry } from '@norbital-ai/ui/logs';
import type { LogMaker } from '@norbital-ai/host-api';
import type { Where } from '@norbital-ai/store/kind';
import type { Json } from '../../decl/values.ts';
import type { LogLine, LogsRead } from '../../decl/workspace-client.ts';
import { say, TECHNICAL_EVENTS } from './say.ts';

/** Capability restrictions for non-SQL log/audit backends: flat AND conditions, literal values only, no AI describe. */
export const BACKEND_FILTER_CAPABILITIES: FilterCapabilities = {
	groups: false,
	operands: 'literal',
	describe: false,
	strict_operators: true
};

export const LOG_LEVELS = ['info', 'warn', 'error'] as const;
export const LOG_MAKERS: readonly { readonly value: LogMaker; readonly label: string }[] = [
	{ value: 'person', label: 'People' },
	{ value: 'connection', label: 'Connections' },
	{ value: 'automation', label: 'Automations' },
	{ value: 'assistant', label: 'Norbius' },
	{ value: 'envoy', label: 'Envoys' },
	{ value: 'visitor', label: 'Visitors' },
	{ value: 'api_key', label: 'API keys' },
	{ value: 'workspace', label: 'The workspace itself' }
];

/** Static offers for an `instant` timestamp field supporting `during` spans, `gte`, and `lte`. */
export function instantRangeOffers(label: string, t: (key: string) => string): Offer[] {
	const path = [{ k: 'field' as const, name: 'at' }];
	const values: NonNullable<Offer['values']> = [
		{ label: t('Today'), arg: { range: [{ var: 'today' }, { var: 'today + days(1)' }] } },
		{ label: t('Yesterday'), arg: { range: [{ var: 'today - days(1)' }, { var: 'today' }] } },
		{
			label: t('Last 7 days'),
			arg: { range: [{ var: 'today - days(7)' }, { var: 'today + days(1)' }] }
		},
		{
			label: t('Last 30 days'),
			arg: { range: [{ var: 'today - days(30)' }, { var: 'today + days(1)' }] }
		}
	];
	return [
		{ label, path, op: 'during', opLabel: t('is within'), kind: 'instant', values },
		{ label, path, op: 'gte', opLabel: t('is on or after'), kind: 'instant' },
		{ label, path, op: 'lte', opLabel: t('is on or before'), kind: 'instant' }
	];
}

/** Static offers for a string/enum field restricted to exact backend-supported operators. */
export function fieldOffers(
	name: string,
	label: string,
	kind: 'text' | 'enum' | 'bool',
	ops: readonly { readonly op: string; readonly opLabel: string }[],
	values?: readonly { readonly value: string | boolean; readonly label: string }[]
): Offer[] {
	const path = [{ k: 'field' as const, name }];
	const offerValues = values?.map((v) => ({ label: v.label, arg: { lit: v.value } }));
	return ops.map(({ op, opLabel }) => ({
		label,
		path,
		op,
		opLabel,
		kind,
		...(offerValues !== undefined && (op === 'eq' || op === 'in') ? { values: offerValues } : {})
	}));
}

type PredicateMap = Readonly<Record<string, Json>>;

const isRecord = (v: unknown): v is Record<string, Json> =>
	typeof v === 'object' && v !== null && !Array.isArray(v);

/** Flattens a `Where` AST (handling nested `and` arrays) into `[field, predicateMap]` pairs. */
export function extractWherePredicates(where: Where | undefined): [string, PredicateMap][] {
	if (where === undefined || !isRecord(where)) return [];
	const out: [string, PredicateMap][] = [];
	const walk = (node: Record<string, Json>) => {
		for (const [key, val] of Object.entries(node)) {
			if (key === 'and' && Array.isArray(val)) {
				for (const item of val) {
					if (isRecord(item)) walk(item);
				}
			} else if (isRecord(val)) {
				out.push([key, val]);
			}
		}
	};
	walk(where);
	return out;
}

const isLogLevel = (v: unknown): v is 'info' | 'warn' | 'error' =>
	v === 'info' || v === 'warn' || v === 'error';

const isLogMaker = (v: unknown): v is LogMaker => LOG_MAKERS.some((m) => m.value === v);

/** Lowers a `ViewState.where` over the virtual log schema into a `LogsRead` backend query. */
export function lowerLogWhere(
	where: Where | undefined
): Omit<LogsRead, 'text' | 'limit' | 'after'> {
	let levels: ('info' | 'warn' | 'error')[] | undefined;
	let by: LogMaker[] | undefined;
	let event: string | undefined;
	let excludeTechnical = false;
	let since: string | undefined;
	let until: string | undefined;
	let person: string | undefined;
	let connection: string | undefined;
	let automation: string | undefined;
	let envoy: string | undefined;
	let run: string | undefined;
	let conversation: string | undefined;
	let invocation: string | undefined;

	for (const [field, pred] of extractWherePredicates(where)) {
		if (field === 'level') {
			if (isLogLevel(pred['eq'])) levels = [pred['eq']];
			else if (Array.isArray(pred['in'])) {
				const picked = pred['in'].filter(isLogLevel);
				if (picked.length > 0) levels = picked;
			}
		} else if (field === 'by') {
			if (isLogMaker(pred['eq'])) by = [pred['eq']];
			else if (Array.isArray(pred['in'])) {
				const picked = pred['in'].filter(isLogMaker);
				if (picked.length > 0) by = picked;
			}
		} else if (field === 'at') {
			if (typeof pred['gte'] === 'string') since = pred['gte'];
			else if (typeof pred['gt'] === 'string') since = pred['gt'];
			if (typeof pred['lte'] === 'string') until = pred['lte'];
			else if (typeof pred['lt'] === 'string') until = pred['lt'];
		} else if (field === 'technical') {
			if (pred['eq'] === false) excludeTechnical = true;
		} else if (typeof pred['eq'] === 'string' && pred['eq'] !== '') {
			const val = pred['eq'];
			if (field === 'event') event = val;
			else if (field === 'person') person = val;
			else if (field === 'connection') connection = val;
			else if (field === 'automation') automation = val;
			else if (field === 'envoy') envoy = val;
			else if (field === 'run') run = val;
			else if (field === 'conversation') conversation = val;
			else if (field === 'invocation') invocation = val;
		}
	}

	return {
		...(levels !== undefined ? { levels } : {}),
		...(by !== undefined ? { by } : {}),
		...(event !== undefined ? { event } : {}),
		...(excludeTechnical ? { exclude_events: [...TECHNICAL_EVENTS] } : {}),
		...(since !== undefined ? { since } : {}),
		...(until !== undefined ? { until } : {}),
		...(person !== undefined ? { person } : {}),
		...(connection !== undefined ? { connection } : {}),
		...(automation !== undefined ? { automation } : {}),
		...(envoy !== undefined ? { envoy } : {}),
		...(run !== undefined ? { run } : {}),
		...(conversation !== undefined ? { conversation } : {}),
		...(invocation !== undefined ? { invocation } : {})
	};
}

/** Applies a pivot-filter click from `<LogInspector>` onto a `ViewState` cleanly (replaces same-field condition). */
export function applyPivotFilter(view: ViewState, pivot: LogPivot): void {
	const op = pivot.op ?? 'eq';
	const arg =
		op === 'in'
			? ({ _tag: 'list', list: [pivot.value] } as const)
			: ({ _tag: 'lit', lit: pivot.value } as const);
	const nextNode: Node = { t: 'cond', path: pivot.field, op, arg };
	const rest = view.rows.filter((n) => !(n.t === 'cond' && n.path === pivot.field));
	view.setRows([...rest, nextNode]);
}

/** Converts a workspace `LogLine` into a `<LogViewer>` entry with semantic tone, metadata, pivots and actions. */
export function logLineToEntry(
	row: LogLine,
	options: {
		readonly t: (key: string) => string;
		readonly locale: string;
		readonly on_run?: ((run: string) => void) | undefined;
		readonly on_conversation?: ((conversation: string) => void) | undefined;
		readonly pivots?: ReadonlySet<string> | undefined;
	}
): LogViewerEntry {
	const { t, locale, on_run, on_conversation, pivots } = options;
	const when = (at: string) => format({ kind: 'instant' }, at, { locale });
	const said = say(row, { t, when });
	const message = said.detail === null ? said.text : `${said.text} · ${said.detail}`;
	const canPivot = (field: string) => pivots === undefined || pivots.has(field);

	const meta: LogMetaItem[] = [
		{
			key: 'level',
			label: t('Level'),
			value: row.level,
			...(canPivot('level')
				? { pivot: { field: 'level', op: 'in' as const, value: row.level } }
				: {})
		},
		...(row.by
			? [
					{
						key: 'by',
						label: t('Made by'),
						value: `${said.who} (${row.by})`,
						...(canPivot('by') ? { pivot: { field: 'by', op: 'in' as const, value: row.by } } : {})
					} satisfies LogMetaItem
				]
			: []),
		{
			key: 'event',
			label: t('Event'),
			value: row.event,
			mono: true,
			copy: row.event,
			...(canPivot('event')
				? { pivot: { field: 'event', op: 'eq' as const, value: row.event } }
				: {})
		}
	];
	const addId = (key: string, label: string, value: string | null) => {
		if (value === null || value === '') return;
		meta.push({
			key,
			label: t(label),
			value,
			mono: true,
			copy: value,
			...(canPivot(key) ? { pivot: { field: key, op: 'eq' as const, value } } : {})
		});
	};
	addId('invocation', 'Invocation ID', row.invocation);
	addId('run', 'Run ID', row.run);
	addId('conversation', 'Conversation ID', row.conversation);
	addId('person', 'Person', row.person);
	addId('connection', 'Connection', row.connection);
	addId('automation', 'Automation', row.automation);
	addId('envoy', 'Envoy', row.envoy);

	const actions: LogViewerAction[] = [];
	if (said.record !== null) {
		const rec = said.record;
		actions.push({
			label: t('Open the record'),
			icon: 'lucide:external-link',
			on_click: () => open_record(rec.model, rec.id)
		});
	}
	if (row.run !== null && on_run !== undefined) {
		const runId = row.run;
		actions.push({
			label: t('Open the run'),
			icon: 'lucide:play',
			on_click: () => on_run(runId)
		});
	}
	if (row.conversation !== null && on_conversation !== undefined) {
		const convId = row.conversation;
		actions.push({
			label: t('Open conversation'),
			icon: 'lucide:message-square',
			on_click: () => on_conversation(convId)
		});
	}

	const { id: _id, attributes, ...rest } = row;
	const payload = Object.fromEntries(
		Object.entries({ ...rest, ...attributes }).filter(([, value]) => value !== null)
	);

	return {
		id: row.id,
		at: row.at,
		level: row.level,
		tone: said.tone === 'plain' ? 'info' : said.tone,
		source: said.who,
		event: row.event,
		message,
		meta,
		payload,
		...(actions.length > 0 ? { actions } : {}),
		fields: {
			level: row.level,
			at: row.at,
			by: row.by,
			event: row.event,
			message
		},
		raw: row
	};
}
