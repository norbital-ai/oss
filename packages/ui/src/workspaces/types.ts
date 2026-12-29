import type { UsageChartProps } from '../chart/UsageChart.svelte';

/** The monitoring fields shared by Foundry and Command Center. */
export type ReleaseBuild =
	| Readonly<{
			commit: string;
			at: string;
			status: 'built';
			message: string;
			deployed: boolean;
			live: boolean;
			lines: number;
			diagnostics: number;
	  }>
	| Readonly<{
			commit: string;
			at: string;
			status: 'failed';
			message: string;
			deployed: boolean;
			live: false;
			lines: number;
			diagnostics: number;
	  }>;
/** How a release version was created: an ordinary deploy/merge, a rollback to an earlier `commit`, or the undo snapshot taken before a rollback. */
export type ReleaseOrigin =
	| Readonly<{ kind: 'release' }>
	| Readonly<{ kind: 'rollback'; commit: string }>
	| Readonly<{ kind: 'undo' }>;
/** Whether live can roll back to a release version. */
export type ReleaseRestore =
	| Readonly<{ state: 'restorable'; at: string }>
	| Readonly<{ state: 'discards'; at: string; since: string }>
	| Readonly<{ state: 'replaced' }>
	| Readonly<{ state: 'unavailable' }>;
/** A published commit, its current-live status, provenance, and rollback state. */
export type ReleaseVersion = Readonly<{
	commit: string;
	at: string;
	message: string;
	current: boolean;
	origin: ReleaseOrigin;
	restore: ReleaseRestore;
}>;
/** An environment's selected release and its optional public URL. */
export type ReleaseEnvironment = Readonly<{ name: string; release: string; url: string | null }>;

/** The time window shown by workspace monitoring. */
export type WorkspaceRange = '24h' | '7d' | '30d';
/** The selected workspace monitoring view. */
export type WorkspaceView = 'bundle' | 'telemetry' | 'logs' | 'users' | 'activity';
/** The monitoring view, time window and optional build or run selection. */
export type WorkspaceScope = Readonly<{
	view?: WorkspaceView;
	range?: WorkspaceRange;
	build?: string | null;
	run?: string | null;
}>;
export type WorkspaceMember = Readonly<{
	id: string;
	name: string;
	email: string | null;
	active: boolean;
	last_seen: string | null;
}>;
/** Background merge status for a workspace change. */
export type WorkspaceChangeMerge =
	| Readonly<{ state: 'scheduled'; at: string; head: string; run_at: string }>
	| Readonly<{ state: 'queued'; at: string; head: string }>
	| Readonly<{ state: 'running'; at: string; head: string }>
	| Readonly<{ state: 'failed'; at: string; head: string; error: string }>
	| Readonly<{ state: 'bounced'; kind: 'conflict' | 'check_failed'; message: string }>;
/** Preview state for a workspace change. */
export type WorkspaceChangePreview =
	| Readonly<{
			status: 'active';
			url: string;
			commit: string;
			artifact: string;
			stale: boolean;
			destructive?: readonly string[];
	  }>
	| Readonly<{
			status: 'shelved';
			commit: string;
			artifact: string;
			stale: boolean;
			destructive?: readonly string[];
	  }>;
export type WorkspaceChange = Readonly<{
	id: string;
	title: string;
	state: 'open' | 'merged' | 'closed';
	head: string;
	created_at: string;
	updated_at: string;
	behind?: number;
	merge?: WorkspaceChangeMerge;
	preview: WorkspaceChangePreview | null;
}>;
type BuildLine = Readonly<{ at: string; level: 'info' | 'warn' | 'error'; message: string }>;
export type WorkspaceChart = Omit<UsageChartProps, 'ctx'> &
	Readonly<{ id?: string; group?: string }>;
/** Plain operational data rendered identically in Foundry and a host's operator console. Host boundaries decode its native schema. */
export type WorkspaceOperationsData = Readonly<{
	can_inspect: boolean;
	as_of: string;
	usage: readonly WorkspaceChart[];
	members: readonly WorkspaceMember[] | null;
	studio: Readonly<{
		commit: string;
		message: string;
		builds: readonly ReleaseBuild[];
		releases: readonly ReleaseVersion[];
		environments: readonly ReleaseEnvironment[];
		changes: readonly WorkspaceChange[];
		log: readonly BuildLine[];
		diagnostics: readonly unknown[];
		build: Readonly<{
			build: ReleaseBuild;
			log: readonly BuildLine[];
			diagnostics: readonly unknown[];
		}> | null;
	}> | null;
	logs:
		| readonly Readonly<{
				id: string;
				at: string;
				severity: 'info' | 'warn' | 'error';
				event: string;
				invocation: string;
				run: string | null;
				conversation: string | null;
				turn: string | null;
				attributes: unknown;
		  }>[]
		| null;
	bundles: Readonly<{
		commit: string | null;
		live: boolean;
		name: string;
		digest: string;
		content_address: string | null;
		contract: string;
		schema: string;
		asset_count: number | null;
		assets: readonly Readonly<{ path: string; sha256: string; bytes: number | null }>[];
		truncated: boolean;
		total_bytes: number | null;
	}> | null;
	cache: Readonly<{
		budget_bytes: number;
		host_bytes: number;
		host_entries: number;
		release_bytes: number;
		release_entries: number;
		assets: readonly Readonly<{
			path: string;
			sha256: string;
			cached_bytes: number;
			variants: readonly Readonly<{
				encoding: 'identity' | 'zstd' | 'br' | 'gzip';
				bytes: number;
			}>[];
		}>[];
	}> | null;
	errors: Readonly<{
		access: string | null;
		studio: string | null;
		logs: string | null;
		bundles: string | null;
		cache: string | null;
		build: string | null;
	}> | null;
	filters: Readonly<{
		level: 'info' | 'warn' | 'error' | null;
		text: string;
		run: string;
		build: string | null;
	}>;
	health?: Readonly<{
		artifact_bytes: number | null;
		file_count: number | null;
		packages: readonly Readonly<{
			name: string;
			version: string;
			source: 'artifact' | 'runtime';
		}>[];
		errors: readonly string[];
		cleanup: readonly Readonly<{
			change_id: string;
			title: string;
			state: 'open' | 'merged' | 'closed';
			environment: string;
			status: 'active' | 'shelved' | 'cleared' | 'leftover' | 'unknown';
			reason: string;
		}>[];
	}>;
	/** How the workspace was used over the range; `null`: the host does not serve it, or it was not asked for. */
	activity: Readonly<{
		people: number;
		pages: readonly Readonly<{
			route: string;
			views: number;
			people: number;
			dwell_ms: number | null;
		}>[];
		turns: readonly Readonly<{
			audience: string;
			turns: number;
			failed: number;
			steps: number;
			tool_errors: number;
			cost: number;
		}>[];
	}> | null;
}>;
