// The skills a workspace installs for Norbius: Agent Skills folders (`SKILL.md` and its files) and the plugins that
// carry them, from a repository at a commit or a zip. A host that keeps them offers `ShellPorts.skills`, which the
// Settings screen works through: a source is reviewed first, and only what was reviewed is installed.
import { Schema } from 'effect';
import type { Authority } from './authority.ts';

const optional = Schema.optionalKey;

/** A repository on a git forge the host knows. */
export const GitSkillSource = Schema.Struct({
	kind: Schema.Literal('git'),
	/** Its `https` address. */
	repository: Schema.String,
	/** A branch, tag or commit; the default branch without one. */
	ref: optional(Schema.String),
	/** The folder to read instead of the repository's root. */
	folder: optional(Schema.String),
	/** The plugin picked from the marketplace found there. */
	plugin: optional(Schema.String)
});
/** A zip an administrator holds. */
export const ZipSkillSource = Schema.Struct({
	kind: Schema.Literal('zip'),
	/** Its file name. */
	name: Schema.String,
	base64: Schema.String,
	/** The plugin picked from the marketplace found there. */
	plugin: optional(Schema.String)
});
/** Where skills are read from. */
export const SkillSource = Schema.Union([GitSkillSource, ZipSkillSource]);
export type SkillSource = typeof SkillSource.Type;
/** The repository a marketplace sent for the plugin to, when it does not keep it itself. */
const SentTo = Schema.Struct({ repository: Schema.String, commit: Schema.String });
/** Exactly where skills came from, as a review found it and an installed skill remembers it. */
export const SkillOrigin = Schema.Union([
	Schema.Struct({ ...GitSkillSource.fields, commit: Schema.String, sent_to: optional(SentTo) }),
	Schema.Struct({
		kind: Schema.Literal('zip'),
		name: Schema.String,
		plugin: optional(Schema.String),
		sent_to: optional(SentTo)
	})
]);
export type SkillOrigin = typeof SkillOrigin.Type;

/** A skill's file. `runs`: Norbius can run it (JavaScript or TypeScript); it can read any other, never run it. */
export const SkillFile = Schema.Struct({
	path: Schema.String,
	bytes: Schema.Number,
	runs: Schema.Boolean
});
export type SkillFile = typeof SkillFile.Type;

/**
 * Why a part of a source is not installed. A review carries the words themselves, and the shell translates those it
 * knows: a host may give a reason a release has never heard of.
 */
export const SKIP_REASONS = {
	hook: 'It runs by itself when something happens. Nothing in a plugin runs by itself here.',
	agent: 'It is a helper for another assistant.',
	language_server: 'It starts a program on a computer.',
	command_server: 'It starts a program on a computer. Only a server with a web address can be added.',
	server_address: 'Its web address is missing, does not start with https, or is only filled in on a computer.',
	program: 'It is a program for a computer.',
	style: 'It changes how another assistant looks or answers.',
	background: 'It keeps working in the background on a computer.',
	missing: 'The plugin names it, but it is not there.',
	header: 'It does not start with a --- name and description --- header that can be read.',
	name_missing: 'Its header gives no name.',
	name_rule: 'Its name must be small letters, digits and hyphens, at most 63 of them.',
	name_folder: 'Its name is not the name of its folder.',
	name_taken: 'The platform or this workspace already has a skill with this name.',
	name_twice: 'Another part of the same source has this name.',
	description_missing: 'Its header gives no description.',
	description_long: 'Its description is over 1,024 characters.',
	link: 'It holds a link to another file, which is never followed.',
	too_large: 'It is over 10 MiB.',
	too_many_files: 'It has over 2,000 files.',
	unknown_source: 'It is not kept in a git repository.',
	unknown_host: 'Its repository is not on GitHub, GitLab or Codeberg.'
} as const;

/** A skill as installing would leave it. */
export const ReviewedSkill = Schema.Struct({
	name: Schema.String,
	description: Schema.String,
	files: Schema.Array(SkillFile),
	/** The installed skill of this name and the files that would differ; `null`: none is installed. */
	replaces: Schema.NullOr(
		Schema.Struct({
			origin: SkillOrigin,
			added: Schema.Array(Schema.String),
			changed: Schema.Array(Schema.String),
			removed: Schema.Array(Schema.String)
		})
	)
});
export type ReviewedSkill = typeof ReviewedSkill.Type;
/** An MCP server a plugin names by its address: an administrator adds it as a connection. */
export const PluginServer = Schema.Struct({ name: Schema.String, url: Schema.String });
export type PluginServer = typeof PluginServer.Type;
/**
 * What a source holds. `marketplace`: a list of plugins, one of which is picked (`SkillSource.plugin`) and reviewed;
 * `why` says one cannot be. `skills`: what installing it brings, `digest` covering all of it.
 */
export const SkillReview = Schema.Union([
	Schema.Struct({
		kind: Schema.Literal('marketplace'),
		name: Schema.String,
		plugins: Schema.Array(
			Schema.Struct({
				name: Schema.String,
				description: Schema.String,
				why: Schema.NullOr(Schema.String)
			})
		)
	}),
	Schema.Struct({
		kind: Schema.Literal('skills'),
		origin: SkillOrigin,
		digest: Schema.String,
		/** The plugin they come with. */
		plugin: Schema.NullOr(Schema.String),
		skills: Schema.Array(ReviewedSkill),
		servers: Schema.Array(PluginServer),
		/** What is left out, each with one of `SKIP_REASONS`. */
		skipped: Schema.Array(Schema.Struct({ name: Schema.String, why: Schema.String })),
		/** Installed skills of the same plugin this version no longer has: installing it removes them. */
		removes: Schema.Array(Schema.String)
	})
]);
export type SkillReview = typeof SkillReview.Type;

/** Installs what a review showed: the same source at the review's commit, refused unless it still has the review's digest. */
export const SkillInstall = Schema.Union([
	Schema.Struct({ source: GitSkillSource, commit: Schema.String, digest: Schema.String }),
	Schema.Struct({ source: ZipSkillSource, digest: Schema.String })
]);
export type SkillInstall = typeof SkillInstall.Type;

/** A skill the workspace installed. */
export const InstalledSkill = Schema.Struct({
	name: Schema.String,
	description: Schema.String,
	files: Schema.Array(SkillFile),
	digest: Schema.String,
	origin: SkillOrigin,
	/** The plugin it came with: a plugin's skills are updated and removed together. */
	plugin: Schema.NullOr(Schema.String),
	/** Norbius is given it. */
	active: Schema.Boolean,
	/** ISO. */
	installed_at: Schema.String,
	/** The administrator, a `sys_user` id. */
	installed_by: Schema.String
});
export type InstalledSkill = typeof InstalledSkill.Type;

/** Whether skills belong to the whole workspace (admin-managed) or one member (`owner = actor.id`). */
export const SkillScope = Schema.Literals(['workspace', 'personal']);
export type SkillScope = typeof SkillScope.Type;

/** How a personal custom skill was created: edited directly by the member (`authored`) or saved via Norbius (`agent`). */
export const CustomSkillOrigin = Schema.Literals(['authored', 'agent']);
export type CustomSkillOrigin = typeof CustomSkillOrigin.Type;

/** A member's own custom skill stored by the host. */
export const PersonalCustomSkill = Schema.Struct({
	name: Schema.String,
	description: Schema.String,
	files: Schema.Array(SkillFile),
	active: Schema.Boolean,
	origin: CustomSkillOrigin,
	updated_at: Schema.String
});
export type PersonalCustomSkill = typeof PersonalCustomSkill.Type;

/** Bounded UTF-8 text of a skill file returned for preview/editing. */
export const SkillFileContent = Schema.Struct({
	path: Schema.String,
	text: Schema.String,
	truncated: optional(Schema.Struct({ limit: Schema.Number, bytes: Schema.Number }))
});
export type SkillFileContent = typeof SkillFileContent.Type;

/** A platform authoring skill summary surfaced in the read-only System tier. */
export const AuthoringSkillSummary = Schema.Struct({
	name: Schema.String,
	description: Schema.String,
	category: optional(Schema.String),
	files: Schema.Array(SkillFile)
});
export type AuthoringSkillSummary = typeof AuthoringSkillSummary.Type;

/**
 * The workspace's and members' installed skills: `workspace` scope is administrators-only, while `personal` scope
 * is isolated strictly to the calling internal staff member (`auth.actor.id`). All new parameters and methods are
 * additive so `HOST_API` v6 callers and hosts remain interoperable.
 */
export type SkillsPort = {
	readonly list: (auth: Authority, scope?: SkillScope) => Promise<readonly InstalledSkill[]>;
	/** Fetches the source and answers what installing it would bring; it keeps nothing. */
	readonly review: (
		auth: Authority,
		source: SkillSource,
		signal: AbortSignal,
		scope?: SkillScope
	) => Promise<SkillReview>;
	/** The review of an installed skill's own source as it is now. A skill from a zip has none to look at. */
	readonly check: (
		auth: Authority,
		name: string,
		signal: AbortSignal,
		scope?: SkillScope
	) => Promise<SkillReview>;
	readonly install: (
		auth: Authority,
		install: SkillInstall,
		signal: AbortSignal,
		scope?: SkillScope
	) => Promise<void>;
	readonly set_active: (
		auth: Authority,
		name: string,
		active: boolean,
		scope?: SkillScope
	) => Promise<void>;
	/** Removes the skill, and with it every other skill of its plugin. */
	readonly remove: (auth: Authority, name: string, scope?: SkillScope) => Promise<void>;
	/** Bounded UTF-8 preview of one file inside an installed external skill; `null` when absent. */
	readonly file?: (
		auth: Authority,
		name: string,
		path: string,
		scope?: SkillScope
	) => Promise<SkillFileContent | null>;
	/** Host-stored custom personal skills for the calling internal staff member (`u/<user>/skills/`). */
	readonly custom?: {
		readonly list: (auth: Authority) => Promise<readonly PersonalCustomSkill[]>;
		readonly file: (auth: Authority, name: string, path: string) => Promise<SkillFileContent | null>;
		readonly save: (auth: Authority, name: string, text: string) => Promise<void>;
		readonly set_active: (auth: Authority, name: string, active: boolean) => Promise<void>;
		readonly remove: (auth: Authority, name: string) => Promise<void>;
	};
	/** Platform authoring skills bundled with the release's docs corpus, surfaced under the System tier. */
	readonly authoring?: {
		readonly list: (auth: Authority) => Promise<readonly AuthoringSkillSummary[]>;
		readonly file: (auth: Authority, name: string, path: string) => Promise<SkillFileContent | null>;
	};
};
