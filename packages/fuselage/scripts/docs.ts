/// <reference types="node" />
// The API reference generator, run by fuselage's build after the package compiles: `node scripts/docs.ts`.
// It walks every public entry (`exports`, `./tooling` aside) of fuselage, host-api, ui and fuselage-cli, reads each entry's
// declarations with the TypeScript checker (no TypeDoc) and writes one JSON document per namespace plus `index.json`
// to `build/docs/`, where `@norbital-ai/fuselage/docs` reads them. fuselage and its dependencies are read from their built
// `.d.ts`; fuselage-cli builds after fuselage, so its entries are read from source, and its `fuselage` command's verbs become the
// `fuselage-cli/cli` namespace (each `Command.make` const's doc comment, its flags' and arguments' descriptions).
// Output is sorted and carries no time, so a build of the same sources is byte-identical. Svelte components are read
// through svelte-package's `.svelte.d.ts`: their props are the second parameter of the component's call signature,
// and a prop of an object type lists its fields. Each symbol carries its `group`, the source folder it lives in under
// the entry. `index.json`'s `missing` lists every symbol and component prop without a doc comment; `tests/docs.test.ts`
// fails on it.
// `oss/skills/` (the one source of authoring skills, which realm agents read by path) compiles beside it:
// one `skill.<name>.json` per skill folder holding every Markdown file, listed in `index.json`'s `skills`.
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, relative, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';
import { Effect, Schema } from 'effect';
import * as BunRuntime from '@effect/platform-bun/BunRuntime';
import { doc_file, skill_file } from './docs-corpus.ts';
import type {
	DocIndex,
	DocKind,
	DocMember,
	DocNamespace,
	DocParam,
	DocSkill,
	DocSymbol
} from './docs-corpus.ts';

class DocsFailed extends Schema.TaggedError<DocsFailed>()('DocsFailed', {
	message: Schema.String,
	cause: Schema.Defect()
}) {}

const PACKAGES = ['fuselage', 'host-api', 'ui', 'fuselage-cli'];
/** Packages read from source: they build after fuselage. */
const FROM_SOURCE = new Set(['fuselage-cli']);
/** What an author reads for each role: these symbols' shapes, generated into `fuselage-contract` so a card cannot drift. */
const CONTRACT: { readonly [role: string]: { readonly [namespace: string]: readonly string[] } } = {
	model: {
		fuselage: [
			'model',
			'ModelLiteral',
			'CreateInput',
			'UpdateInput',
			'WriteCtx',
			'CarriedWrites',
			'Kind'
		]
	},
	access: { fuselage: ['policy', 'StoredTree', 'ApprovalFlow', 'Verdict'] },
	automation: {
		fuselage: [
			'automation',
			'AutomationCtx',
			'EffectCtx',
			'WriteTrigger',
			'Written',
			'TimeTrigger',
			'CronTrigger',
			'ScheduleTrigger',
			'LocalTime',
			'Grain',
			'Zone',
			'Schedule',
			'ScheduleOptions',
			'Unschedule',
			'Notice',
			'Notify',
			'Recipient'
		],
		'fuselage/errors': ['Refusal']
	},
	sync: { fuselage: ['sync', 'SyncCtx', 'SyncRow', 'Finding'] },
	integration: {
		fuselage: [
			'integration',
			'IntegrationLiteral',
			'Integration',
			'InstanceId',
			'ConnectionState',
			'ConnectionStatus'
		],
		'fuselage/page': ['ConnectionBadge', 'Connections', 'IntegrationSetup']
	},
	page: {
		fuselage: ['app', 'group'],
		'fuselage/page': ['PageFuselage', 'PageSnapshotHost'],
		ui: [
			'Table',
			'Col',
			'SelectionMatrixAggregation',
			'Form',
			'Field',
			'Section',
			'RecordShell',
			'Board',
			'Chart',
			'Surface'
		]
	},
	behaviors: {
		ui: ['Surface'],
		'ui/behaviors': [
			'create_disclosure',
			'create_accordion',
			'disclosure_slide',
			'motion_duration',
			'snappy_spring',
			'DISCLOSURE_DURATION',
			'DISCLOSURE_EASING',
			'create_selection',
			'create_roving_focus',
			'create_focus_recovery',
			'create_typeahead',
			'create_listbox',
			'create_async_options',
			'create_menu',
			'create_tree',
			'tree_from_paths',
			'tree_checked_states',
			'toggle_tree_checked',
			'create_grid_focus',
			'create_cell_range',
			'create_inline_edit',
			'cell_bounds',
			'cells_to_text',
			'text_to_cells',
			'create_overflow',
			'create_scope_overflow',
			'create_reorder',
			'move_item',
			'bind_drag',
			'DRAG_THRESHOLD',
			'create_auto_scroll',
			'create_transfer',
			'create_tree_reorder',
			'subtree_end',
			'create_resize',
			'create_resize_box',
			'create_slider',
			'create_dismiss',
			'create_joined_selector',
			'set_joined_selector',
			'get_joined_selector',
			'inert_outside',
			'lock_scroll',
			'announce',
			'prepare_announcements',
			'set_announcer',
			'create_presence',
			'dissolve',
			'uncover',
			'bind_findable',
			'supports_hidden_until_found',
			'create_hover_intent',
			'bridge_between',
			'reset_hover_group',
			'create_focus_trap',
			'tabbable_elements',
			'create_shortcuts',
			'matches_shortcut',
			'aria_keyshortcuts',
			'format_shortcut',
			'register_shortcut_scope',
			'active_shortcut_scopes',
			'create_stick_to_bottom',
			'create_pagination',
			'page_range',
			'create_clipboard',
			'create_field',
			'create_floating',
			'portal',
			'set_portal_target',
			'get_portal_target',
			'create_pin_input',
			'create_date_field',
			'create_time_field',
			'create_calendar',
			'create_input_history',
			'create_undo_stack',
			'bind_hold',
			'bind_repeat',
			'input_hints',
			'nearest_in_direction',
			'spatial_move',
			'create_move',
			'create_area',
			'create_spans',
			'is_span_free',
			'stack_spans',
			'create_lasso',
			'create_viewport',
			'create_connect',
			'create_swipe_actions',
			'bind_scroll_picker',
			'create_switch',
			'create_radio_group',
			'create_toggle_group',
			'create_number_input',
			'create_rating',
			'create_toolbar',
			'watch',
			'watch_pre',
			'Debounced',
			'use_debounce',
			'PersistedState',
			'fuzzy_score',
			'match_ranges',
			'match_segments',
			'bind_viewport',
			'bind_avoid_keyboard',
			'pointer_kind_of',
			'create_pointer_kind',
			'color_scheme_of',
			'create_color_scheme',
			'color_scheme_script',
			'is_focus_from_keyboard',
			'current_modality',
			'keep_focus',
			'bind_drag_preview',
			'create_preview',
			'settle_draft',
			'create_cookie_storage',
			'create_overlay_stack',
			'rubber_band',
			'create_velocity_tracker',
			'nearest_snap_point',
			'step_spring',
			'create_drawer',
			'bind_auto_height',
			'bind_active_indicator',
			'create_token_input',
			'create_trigger_menu',
			'create_checkbox_group',
			'create_file_dropzone',
			'create_password_input',
			'create_panel_group',
			'create_carousel',
			'create_lane_pager',
			'create_menubar',
			'create_navigation_menu',
			'create_hover_card',
			'parse_color',
			'format_color',
			'rgb_to_hsl',
			'hsl_to_rgb',
			'rgb_to_hsv',
			'hsv_to_rgb',
			'contrast_ratio',
			'mix_colors',
			'create_color_picker',
			'create_image_cropper',
			'create_waterfall',
			'create_timeline',
			'check_pattern',
			'check_direction',
			'virtual_list',
			'virtual_grid',
			'is_composing',
			'is_rtl',
			'supports_top_layer',
			'to_locale',
			'user_locale',
			'page_locale',
			'clamp',
			'decimals_of',
			'round_to',
			'wrap',
			'max_on_grid',
			'step_value',
			'step_by',
			'scrub_to',
			'fraction_of',
			'value_at',
			'step_from_key',
			'is_partial_number',
			'parse_number',
			'format_number',
			'format_number_range',
			'create_popup',
			'create_table_columns'
		]
	},
	representation: {
		'fuselage/page': ['PageFuselage', 'PageContext'],
		ui: ['RecordShell', 'RecordView', 'Form', 'Field', 'Section', 'Table', 'Col']
	},
	verify: {
		'fuselage-cli/verify': [
			'verifyManifest',
			'lintVerifySpec',
			'makeTlaTsBackend',
			'VerificationBounds',
			'ManifestVerifyReport',
			'ManifestLawCheck',
			'SpecOutcome',
			'VerificationViolation',
			'TraceStep'
		]
	}
};
const CONTRACT_SKILL = 'fuselage-contract';
/** What each card opens with: how to look up a type it names and leaves at that. */
const NOT_SPELLED =
	"A type named here and not spelled out may be internal: ask `workspace_lang` for the member that has it, `ModelLiteral['queries']`.";
/** A list of members up to this long is spelled out again where a second card of a role has the same one. */
const LISTED_AGAIN = 6;
/** An internal type that an exported one spells out. */
const SAME_AS: { readonly [name: string]: string } = {
	FieldKind: 'Kind',
	InputKind: 'Kind'
};
const CARDED = new Set(Object.values(CONTRACT).flatMap((named) => Object.values(named).flat()));
const root = join(dirname(fileURLToPath(import.meta.url)), '..', '..'); // oss/packages
const out = join(root, 'fuselage', 'build', 'docs');
const SKILLS = join(root, '..', 'skills'); // oss/skills: the authoring skills
const CLI = join(root, 'fuselage-cli', 'src', 'cli');
const posix = (p: string) => p.split(sep).join('/');
const clip = (s: string, n: number) => (s.length <= n ? s : `${s.slice(0, n - 1)}…`);
/** Code-unit order: the same on every machine, whatever its locale. */
const byCode = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);

type Entry = { namespace: string; module: string; file: string };
export const generateDocs = Effect.try({
	try: () => {
		const entries: Entry[] = PACKAGES.flatMap((pkg) => {
			const manifest = Schema.decodeUnknownSync(
				Schema.fromJsonString(
					Schema.Struct({
						exports: Schema.Record(
							Schema.String,
							Schema.Union([
								Schema.String,
								Schema.Struct({ types: Schema.optionalKey(Schema.String) })
							])
						)
					})
				)
			)(readFileSync(join(root, pkg, 'package.json'), 'utf8'));
			return Object.entries(manifest.exports).flatMap(([key, target]) => {
				const types = typeof target === 'string' ? undefined : target.types;
				if (
					types === undefined ||
					!types.endsWith('.d.ts') ||
					key.includes('*') ||
					key.startsWith('./tooling')
				)
					return [];
				return [
					{
						namespace: key === '.' ? pkg : `${pkg}/${key.slice(2)}`,
						module: `@norbital-ai/${pkg}${key.slice(1)}`,
						file: join(
							root,
							pkg,
							FROM_SOURCE.has(pkg)
								? types.replace(/^\.\/build\//, 'src/').replace(/\.d\.ts$/, '.ts')
								: types
						)
					}
				];
			});
		}).sort((a, b) => byCode(a.namespace, b.namespace));

		const program = ts.createProgram(
			entries.map((e) => e.file),
			{
				noEmit: true,
				skipLibCheck: true,
				strict: true,
				target: ts.ScriptTarget.ESNext,
				module: ts.ModuleKind.ESNext,
				moduleResolution: ts.ModuleResolutionKind.Bundler,
				allowArbitraryExtensions: true,
				allowImportingTsExtensions: true,
				types: []
			}
		);
		const checker = program.getTypeChecker();
		const FORMAT =
			ts.TypeFormatFlags.NoTruncation | ts.TypeFormatFlags.UseAliasDefinedOutsideCurrentScope;

		/** Declared in a first-party package, not a dependency (a prop spread from `HTMLAttributes` is not ours to list). */
		const ours = (d: ts.Declaration) => !d.getSourceFile().fileName.includes('/node_modules/');

		/** `packages/ui/build/chart/Chart.svelte.d.ts` → `packages/ui/src/chart/Chart.svelte:<line>`. */
		function sourceOf(d: ts.Declaration, name: string): string {
			const built = posix(relative(root, d.getSourceFile().fileName));
			const base = built.replace('/build/', '/src/').replace(/\.d\.ts$/, '');
			const file = [`${base}.ts`, base, `${base}.js`].find((f) => existsSync(join(root, f)));
			if (file === undefined) return `packages/${built}`;
			const lines = readFileSync(join(root, file), 'utf8').split('\n');
			const at = lines.findIndex((l) =>
				new RegExp(
					`\\b(function|const|let|type|interface|class|enum|namespace)\\s+${name}\\b`
				).test(l)
			);
			return `packages/${file}:${at + 1 || 1}`;
		}

		/** The comment of a symbol, else of the alias that re-exported it. */
		function comment(sym: ts.Symbol, alias: ts.Symbol): { text: string; examples: string[] } {
			// `/** … */ export * as Dialog from …`: the comment sits on the export statement
			const ns = alias.declarations?.find(ts.isNamespaceExport);
			const nsText =
				ns === undefined
					? ''
					: ts
							.getJSDocCommentsAndTags(ns.parent)
							.filter(ts.isJSDoc)
							.map((d) => ts.getTextOfJSDocComment(d.comment) ?? '')
							.join('\n');
			const exportText =
				alias.declarations
					?.flatMap((declaration) => {
						if (!ts.isExportSpecifier(declaration)) return [];
						return ts
							.getJSDocCommentsAndTags(declaration.parent.parent)
							.filter(ts.isJSDoc)
							.map((doc) => ts.getTextOfJSDocComment(doc.comment) ?? '');
					})
					.join('\n') ?? '';
			const text =
				ts.displayPartsToString(sym.getDocumentationComment(checker)).trim() ||
				ts.displayPartsToString(alias.getDocumentationComment(checker)).trim() ||
				nsText.trim() ||
				exportText.trim();
			const tags = [
				...sym.getJsDocTags(checker),
				...(sym === alias ? [] : alias.getJsDocTags(checker))
			];
			const examples = tags
				.filter((t) => t.name === 'example')
				.map((t) => ts.displayPartsToString(t.text).trim())
				.filter(Boolean);
			const guidance = [
				...new Set(
					tags
						.filter((tag) => !['param', 'example'].includes(tag.name))
						.map((tag) => `@${tag.name} ${ts.displayPartsToString(tag.text).trim()}`)
				)
			];
			return {
				text: [text, ...guidance].filter(Boolean).join('\n\n'),
				examples: [...new Set(examples)]
			};
		}
		const first = (text: string) =>
			(text.split(/\n\s*\n/)[0] ?? '').replace(/\s*\n\s*/g, ' ').trim();

		function typeText(s: ts.Symbol, at: ts.Node): string {
			const d = s.valueDeclaration ?? s.declarations?.[0];
			const node =
				d !== undefined &&
				(ts.isPropertySignature(d) || ts.isParameter(d) || ts.isPropertyDeclaration(d))
					? d.type
					: undefined;
			return clip(
				node !== undefined
					? node.getText().replace(/\s+/g, ' ')
					: checker.typeToString(checker.getTypeOfSymbolAtLocation(s, at), at, FORMAT),
				400
			);
		}

		const isObjectLike = (t: ts.Type): boolean =>
			!!(t.flags & ts.TypeFlags.Object) || (t.isIntersection() && t.types.every(isObjectLike));
		/** Merge first-party fields across object-like union branches (e.g. discriminated spec literals). */
		function unionMembersOf(types: readonly ts.Type[], at: ts.Node): DocParam[] {
			const merged = new Map<string, { param: DocParam; count: number; types: string[] }>();
			for (const branch of types) {
				for (const member of membersOf(branch, at)) {
					const existing = merged.get(member.name);
					if (existing === undefined) {
						merged.set(member.name, { param: member, count: 1, types: [member.type] });
					} else {
						existing.count += 1;
						if (!existing.types.includes(member.type)) existing.types.push(member.type);
						if (member.optional) existing.param = { ...existing.param, optional: true };
					}
				}
			}
			return [...merged.values()].map(({ param, count, types: tsList }) => ({
				...param,
				type: clip(tsList.join(' | '), 400),
				...(count < types.length ? { optional: true as const } : {})
			}));
		}
		/** The first-party properties of a type, with their docs; at most 80. `expand`: an object-typed one lists its fields. */
		function membersOf(type: ts.Type, at: ts.Node, expand = false): DocParam[] {
			return checker
				.getPropertiesOfType(type)
				.filter(
					(p) =>
						(p.declarations ?? []).some(ours) &&
						!/^(__|\$\$|#)/.test(p.name) &&
						!p.getJsDocTags(checker).some((tag) => tag.name === 'internal')
				)
				.slice(0, 80)
				.map((p) => {
					const { text, examples } = comment(p, p);
					const summary = first(text);
					// a prop of one object shape (`false | { … }` included) lists that shape's fields
					const own = checker.getNonNullableType(checker.getTypeOfSymbolAtLocation(p, at));
					const shapes = (own.isUnion() ? own.types : [own]).filter(
						(t) =>
							isObjectLike(t) && checker.getSignaturesOfType(t, ts.SignatureKind.Call).length === 0
					);
					const shape = shapes.length === 1 ? shapes[0] : undefined;
					const fields = expand && shape !== undefined ? membersOf(shape, at) : [];
					return {
						name: p.name,
						type: typeText(p, at),
						...(p.flags & ts.SymbolFlags.Optional ? { optional: true as const } : {}),
						...(summary === '' ? {} : { summary }),
						...(text.replace(/\s+/g, ' ').trim() === summary ? {} : { docs: text }),
						...(examples.length === 0 ? {} : { examples }),
						...(fields.length === 0 ? {} : { fields })
					};
				});
		}

		function paramsOf(sig: ts.Signature, at: ts.Node): DocParam[] {
			const tags = new Map(
				sig
					.getJsDocTags()
					.filter((t) => t.name === 'param')
					.map((t) => {
						const text = ts.displayPartsToString(t.text).trim();
						const m = /^(\S+)\s*(?:-\s*)?([\s\S]*)$/.exec(text);
						return [m?.[1] ?? '', first(m?.[2] ?? '')] as const;
					})
			);
			return sig.getParameters().map((p) => {
				const declaration = p.valueDeclaration;
				const d =
					declaration !== undefined && ts.isParameter(declaration) ? declaration : undefined;
				// a declaration function's `spec: S & Checked<Base, S, …>` (even distributed over a union) lists its constraint's fields: `Base` is the option shape
				const declared = checker.getTypeOfSymbolAtLocation(p, at);
				const parts = declared.isUnion()
					? declared.types.flatMap((t) => (t.isIntersection() ? t.types : [t]))
					: declared.isIntersection()
						? declared.types
						: [declared];
				const tp = parts.find((x) => !!(x.flags & ts.TypeFlags.TypeParameter));
				const type =
					tp === undefined ? declared : (checker.getBaseConstraintOfType(tp) ?? declared);
				const isPlainObject = (t: ts.Type) =>
					isObjectLike(t) && checker.getSignaturesOfType(t, ts.SignatureKind.Call).length === 0;
				const fields = isPlainObject(type)
					? membersOf(type, at)
					: type.isUnion() && type.types.length > 0 && type.types.every(isPlainObject)
						? unionMembersOf(type.types, at)
						: [];
				const summary = tags.get(p.name) ?? '';
				return {
					name: p.name,
					type: typeText(p, at),
					...(d?.questionToken !== undefined || d?.initializer !== undefined
						? { optional: true as const }
						: {}),
					...(summary === '' ? {} : { summary }),
					...(fields.length === 0 ? {} : { fields })
				};
			});
		}

		/** svelte-package's component shape: `(internal, props)`, with or without a constructor beside it. */
		function componentProps(type: ts.Type): ts.Type | undefined {
			const sig = checker.getSignaturesOfType(type, ts.SignatureKind.Call)[0];
			const ps = sig?.getParameters() ?? [];
			const first = ps[0],
				props = ps[1];
			return ps.length === 2 &&
				first !== undefined &&
				props !== undefined &&
				/^internals?$/.test(first.name)
				? checker.getTypeOfSymbol(props)
				: undefined;
		}

		function declarationText(d: ts.Declaration, name: string): string {
			const text = d.getText().replace(/^\s*(export\s+)?(declare\s+)?/, '');
			return clip(text, CARDED.has(name) ? 4000 : 1500);
		}

		/** Whether any hop of the re-export chain is `export type`. */
		function typeOnly(exported: ts.Symbol): boolean {
			for (
				let s: ts.Symbol | undefined = exported;
				s !== undefined && s.flags & ts.SymbolFlags.Alias;
				s = checker.getImmediateAliasedSymbol(s)
			)
				if ((s.declarations ?? []).some((d) => ts.isTypeOnlyImportOrExportDeclaration(d)))
					return true;
			return false;
		}

		/** Where each carded symbol is declared, for what its card names to be looked up from there, and what a function answers. */
		const declaredAt = new Map<string, ts.Declaration>(),
			returned = new Map<string, string>();

		function symbolOf(exported: ts.Symbol): DocSymbol | null {
			const sym =
				exported.flags & ts.SymbolFlags.Alias ? checker.getAliasedSymbol(exported) : exported;
			const d = sym.valueDeclaration ?? sym.declarations?.[0];
			if (d === undefined) return null;
			const name = exported.name;
			if (CARDED.has(name)) declaredAt.set(name, d);
			// `export type { PlainDate }` of a function-and-type pair documents the type
			const f = typeOnly(exported)
				? sym.flags & ~(ts.SymbolFlags.Function | ts.SymbolFlags.Variable)
				: sym.flags;
			const { text, examples } = comment(sym, exported);
			let kind: DocKind,
				signature: string,
				params: DocParam[] | undefined,
				props: DocParam[] | undefined,
				members: DocMember[] | undefined;
			if (f & (ts.SymbolFlags.Function | ts.SymbolFlags.Variable)) {
				const type = checker.getTypeOfSymbolAtLocation(sym, d);
				const propsType = componentProps(type);
				const sigs = checker.getSignaturesOfType(type, ts.SignatureKind.Call);
				if (propsType !== undefined) {
					kind = 'component';
					props = membersOf(propsType, d, true);
					signature = `component ${name}(props: ${clip(checker.typeToString(propsType, d, FORMAT), 600)})`;
				} else if (
					sigs[0] !== undefined &&
					checker.getPropertiesOfType(type).filter((p) => (p.declarations ?? []).some(ours))
						.length === 0
				) {
					kind = 'function';
					signature = sigs
						.map((s) => `function ${name}${checker.signatureToString(s, d, FORMAT)}`)
						.join('\n');
					params = paramsOf(sigs[0], d);
					if (CARDED.has(name))
						returned.set(name, checker.typeToString(sigs[0].getReturnType(), d, FORMAT));
				} else {
					kind = 'const';
					signature = `const ${name}: ${clip(checker.typeToString(type, d, FORMAT), 600)}`;
					const m = membersOf(type, d);
					if (m.length > 0) members = m;
				}
			} else if (f & ts.SymbolFlags.Class) {
				kind = 'class';
				signature = declarationText(d, name);
				const key = checker.getTypeOfSymbolAtLocation(sym, d);
				const service =
					key.getProperty('~effect/Context/Service') === undefined
						? undefined
						: key.getProperty('Service');
				// Effect keys carry their implementation on the static Service type,
				// not the class instance. Authors need that shape to supply a test layer.
				members = membersOf(
					service === undefined
						? checker.getDeclaredTypeOfSymbol(sym)
						: checker.getTypeOfSymbolAtLocation(service, d),
					d
				);
			} else if (f & ts.SymbolFlags.Interface) {
				kind = 'interface';
				signature = declarationText(d, name);
				const type = checker.getDeclaredTypeOfSymbol(sym);
				members = membersOf(type, d);
				const call = checker.getSignaturesOfType(type, ts.SignatureKind.Call)[0];
				if (call !== undefined) params = paramsOf(call, d);
			} else if (f & ts.SymbolFlags.TypeAlias) {
				kind = 'type';
				signature = declarationText(d, name);
				const t = checker.getDeclaredTypeOfSymbol(sym);
				if (isObjectLike(t) && !(ts.isTypeAliasDeclaration(d) && ts.isMappedTypeNode(d.type))) {
					const m = membersOf(t, d);
					if (m.length > 0) members = m;
				}
			} else if (f & ts.SymbolFlags.Enum) {
				kind = 'enum';
				signature = declarationText(d, name);
			} else {
				kind = 'namespace';
				signature = `namespace ${name}`;
			}
			const summary = first(text);
			return {
				name,
				kind,
				signature,
				summary,
				...(text.replace(/\s+/g, ' ').trim() !== summary ? { docs: text } : {}),
				...(params === undefined || params.length === 0 ? {} : { params }),
				...(props === undefined ? {} : { props }),
				...(members === undefined ? {} : { members }),
				...(examples.length === 0 ? {} : { examples }),
				source: sourceOf(d, name)
			};
		}

		/** The entry source's leading comment: what the entry is for (`// @norbital-ai/ui: …`). */
		function entrySummary(e: Entry): string {
			const src = e.file.replace(`${sep}build${sep}`, `${sep}src${sep}`).replace(/\.d\.ts$/, '.ts');
			if (!existsSync(src)) return '';
			const lines: string[] = [];
			for (const l of readFileSync(src, 'utf8').split('\n')) {
				if (l.startsWith('///')) continue;
				const m = /^\s*(?:\/\/|\/\*\*?|\*\/?)\s?(.*)$/.exec(l);
				if (m === null) break;
				if (/^(hook:|ponytail:)/.test((m[1] ?? '').trim())) break;
				lines.push((m[1] ?? '').replace(/\*\/\s*$/, '').trim());
			}
			return lines.join(' ').replace(/\s+/g, ' ').trim();
		}

		/** Each symbol's `group`: its source folder under the entry, past the folders all its symbols share. */
		function grouped(symbols: DocSymbol[]): DocSymbol[] {
			const paths = symbols.map((s) => {
				const file = s.source.replace(/:\d+$/, '');
				const vendor = [...file.matchAll(/\/node_modules\/((?:@[^/]+\/)?[^/]+)\//g)].pop()?.[1];
				return vendor !== undefined
					? null
					: file
							.replace(/^packages\/[^/]+\/(src\/)?/, '')
							.replace(/(\.svelte)?\.(ts|js)$|\.svelte$/, '')
							.split('/');
			});
			const own = paths.filter((p): p is string[] => p !== null);
			let shared = 0;
			while (
				own.length > 0 &&
				own.every((p) => shared < p.length - 1 && p[shared] === own[0]?.[shared])
			)
				shared++;
			return symbols.map((s, i) => ({
				...s,
				group:
					paths[i]?.[shared] ??
					[...s.source.matchAll(/\/node_modules\/((?:@[^/]+\/)?[^/]+)\//g)].pop()?.[1] ??
					''
			}));
		}

		/**
		 * The `fuselage` command's verbs, read from fuselage-cli's source: each `const x = Command.make('verb', { …config }, …)`
		 * with the doc comment above it, its flags and arguments (`Flag.String('name')`, `Argument.String('name')`, through
		 * a local const or helper) with their `withDescription` text, and its parents through `Command.withSubcommands`.
		 */
		function cliNamespace(): DocNamespace {
			type Verb = {
				file: string;
				name: string;
				at: ts.VariableDeclaration;
				make: ts.CallExpression;
			};
			const files = readdirSync(CLI)
				.filter((f) => f.endsWith('.ts'))
				.sort(byCode)
				.map((f) =>
					ts.createSourceFile(
						join(CLI, f),
						readFileSync(join(CLI, f), 'utf8'),
						ts.ScriptTarget.ESNext,
						true
					)
				);
			const consts = new Map<string, ts.VariableDeclaration>();
			for (const sf of files)
				for (const st of sf.statements)
					if (ts.isVariableStatement(st))
						for (const d of st.declarationList.declarations)
							if (ts.isIdentifier(d.name)) consts.set(`${sf.fileName}#${d.name.text}`, d);
			/** A const by name, in its own file or the file exporting it. */
			const lookup = (sf: ts.SourceFile, name: string) =>
				consts.get(`${sf.fileName}#${name}`) ??
				[...consts.entries()].find(
					([key, d]) =>
						key.endsWith(`#${name}`) &&
						(d.parent.parent.modifiers ?? []).some((m) => m.kind === ts.SyntaxKind.ExportKeyword)
				)?.[1];
			const calls = (node: ts.Node): ts.CallExpression[] => {
				const found: ts.CallExpression[] = [];
				const visit = (n: ts.Node): void => {
					if (ts.isCallExpression(n)) found.push(n);
					n.forEachChild(visit);
				};
				visit(node);
				return found;
			};
			const callee = (c: ts.CallExpression) => c.expression.getText();
			const literal = (n: ts.Node | undefined) =>
				n !== undefined && (ts.isStringLiteral(n) || ts.isNoSubstitutionTemplateLiteral(n))
					? n.text
					: undefined;
			const verbs: Verb[] = [];
			for (const d of consts.values()) {
				const make =
					d.initializer === undefined
						? undefined
						: calls(d.initializer).find((c) => callee(c) === 'Command.make');
				if (make !== undefined && ts.isIdentifier(d.name))
					verbs.push({ file: d.getSourceFile().fileName, name: d.name.text, at: d, make });
			}
			const parent = new Map<ts.VariableDeclaration, ts.VariableDeclaration>();
			for (const v of verbs)
				for (const c of calls(v.at).filter((c) => callee(c) === 'Command.withSubcommands'))
					for (const id of c.arguments[0] !== undefined &&
					ts.isArrayLiteralExpression(c.arguments[0])
						? c.arguments[0].elements
						: [])
						if (ts.isIdentifier(id)) {
							const child = lookup(v.at.getSourceFile(), id.text);
							if (child !== undefined) parent.set(child, v.at);
						}
			const verbName = (v: Verb): string => literal(v.make.arguments[0]) ?? v.name;
			const path = (d: ts.VariableDeclaration): string[] => {
				const v = verbs.find((x) => x.at === d);
				const up = parent.get(d);
				return [...(up === undefined ? [] : path(up)), ...(v === undefined ? [] : [verbName(v)])];
			};
			/** One flag or argument: its kind, name and description, through a local const or helper. */
			const option = (sf: ts.SourceFile, key: string, expr: ts.Expression): DocParam => {
				const all = calls(expr);
				const ref = ts.isIdentifier(expr) ? lookup(sf, expr.text) : undefined;
				const helpers = [
					...all.flatMap((c) =>
						ts.isIdentifier(c.expression) ? [lookup(sf, c.expression.text)] : []
					),
					ref
				].flatMap((d) => (d?.initializer === undefined ? [] : [d.initializer]));
				const chain = [...all, ...helpers.flatMap(calls)];
				const base = chain.find((c) =>
					/^(Flag|Argument)\.(String|Boolean|Integer|Float|Choice|Path|File|Directory)$/.test(
						callee(c)
					)
				);
				const named =
					literal(base?.arguments[0]) ??
					literal(all.find((c) => ts.isIdentifier(c.expression))?.arguments[0]) ??
					key;
				const flag = base === undefined ? true : callee(base).startsWith('Flag.');
				const kind = base === undefined ? 'String' : callee(base).split('.')[1];
				const variadic = chain.some((c) => callee(c) === 'Argument.variadic');
				const optional =
					variadic ||
					kind === 'Boolean' ||
					[expr, ...helpers].some((n) =>
						/\b(Flag|Argument)\.(optional|withDefault)\b/.test(n.getText())
					);
				const description = chain
					.filter((c) => /\.withDescription$/.test(callee(c)))
					.map((c) => literal(c.arguments[0]))
					.find((t) => t !== undefined);
				return {
					name: flag ? `--${named}` : `<${named}${variadic ? '…' : ''}>`,
					type:
						kind === 'Boolean'
							? 'boolean'
							: kind === 'Integer' || kind === 'Float'
								? 'number'
								: 'string',
					...(optional ? { optional: true as const } : {}),
					...(description === undefined ? {} : { summary: description })
				};
			};
			const symbols = verbs.map((v): DocSymbol => {
				const sf = v.at.getSourceFile();
				const config = v.make.arguments[1];
				const params =
					config !== undefined && ts.isObjectLiteralExpression(config)
						? config.properties.flatMap((p) =>
								ts.isPropertyAssignment(p)
									? [option(sf, p.name.getText(), p.initializer)]
									: ts.isShorthandPropertyAssignment(p)
										? [option(sf, p.name.text, p.name)]
										: []
							)
						: [];
				const text = ts
					.getJSDocCommentsAndTags(v.at.parent.parent)
					.filter(ts.isJSDoc)
					.map((doc) => ts.getTextOfJSDocComment(doc.comment) ?? '')
					.join('\n')
					.trim();
				const name = ['fuselage', ...path(v.at)]
					.filter((w, i) => i === 0 || w !== 'fuselage')
					.join(' ');
				const usage = params.map((p) => (p.optional === true ? `[${p.name}]` : p.name)).join(' ');
				const summary = first(text);
				return {
					name,
					kind: 'command',
					signature: `${name}${usage === '' ? '' : ` ${usage}`}`,
					summary,
					...(text.replace(/\s+/g, ' ').trim() !== summary ? { docs: text } : {}),
					...(params.length === 0 ? {} : { params }),
					source: `packages/${posix(relative(root, sf.fileName))}:${sf.getLineAndCharacterOfPosition(v.at.getStart()).line + 1}`,
					group: path(v.at)[0] === 'templates' ? 'templates' : 'workspace'
				};
			});
			return {
				namespace: 'fuselage-cli/cli',
				module: 'fuselage',
				summary:
					"The `fuselage` command (`@norbital-ai/fuselage-cli`'s bin): a workspace's verbs, run inside it or given its directory, and the template repository's `fuselage templates` CI verbs. Exit 0 ok, 1 author errors, 2 tool failure.",
				symbols: symbols.sort((a, b) => byCode(a.name, b.name))
			};
		}

		mkdirSync(out, { recursive: true });
		const index: DocIndex = { namespaces: [], missing: [], skills: [] };
		const contractSymbols = new Map<string, DocSymbol>();
		for (const name of readdirSync(SKILLS)
			.filter((n) => existsSync(join(SKILLS, n, 'SKILL.md')))
			.sort(byCode)) {
			const markdown = (dir: string): string[] =>
				readdirSync(join(SKILLS, name, dir), { withFileTypes: true }).flatMap((d) =>
					d.isDirectory()
						? markdown(posix(join(dir, d.name)))
						: d.name.endsWith('.md')
							? [posix(join(dir, d.name))]
							: []
				);
			const paths = [
				'SKILL.md',
				...markdown('.')
					.filter((p) => p !== 'SKILL.md')
					.sort(byCode)
			];
			const files = paths.map((path) => ({
				path,
				text: readFileSync(join(SKILLS, name, path), 'utf8')
			}));
			const description = (
				/^---\n[\s\S]*?^description:\s*(?:>-?\n)?([\s\S]*?)\n(?:\S[^\n]*:|---)/m.exec(
					files[0]?.text ?? ''
				)?.[1] ?? ''
			)
				.replace(/\s+/g, ' ')
				.trim();
			if (description === '')
				throw new Error(`[docs] oss/skills/${name}/SKILL.md has no description`);
			const skill: DocSkill = { name, description, files };
			writeFileSync(join(out, skill_file(name)), `${JSON.stringify(skill, null, '\t')}\n`);
			index.skills.push({ name, description, files: paths });
		}
		const namespaces: DocNamespace[] = entries.map((e) => {
			const sf = program.getSourceFile(e.file);
			const mod = sf === undefined ? undefined : checker.getSymbolAtLocation(sf);
			if (sf === undefined || mod === undefined)
				throw new Error(`[docs] ${e.namespace}: ${posix(relative(root, e.file))} is not built`);
			return {
				namespace: e.namespace,
				module: e.module,
				summary: entrySummary(e),
				symbols: grouped(
					checker
						.getExportsOfModule(mod)
						.map(symbolOf)
						.filter((s): s is DocSymbol => s !== null)
						.sort((a, b) => byCode(a.name, b.name))
				)
			};
		});
		namespaces.push(cliNamespace());
		namespaces.sort((a, b) => byCode(a.namespace, b.namespace));
		for (const ns of namespaces) {
			for (const s of ns.symbols) contractSymbols.set(`${ns.namespace}#${s.name}`, s);
			writeFileSync(join(out, doc_file(ns.namespace)), `${JSON.stringify(ns, null, '\t')}\n`);
			index.namespaces.push({
				namespace: ns.namespace,
				module: ns.module,
				summary: ns.summary,
				symbols: ns.symbols.length
			});
			for (const s of ns.symbols) {
				if (s.summary === '') index.missing.push(`${ns.namespace}#${s.name}`);
				for (const p of s.props ?? [])
					if (p.summary === undefined) index.missing.push(`${ns.namespace}#${s.name}.${p.name}`);
			}
		}

		const sentence = (text: string) =>
			clip(/^.*?(?<!e\.g|i\.e)\.(?=\s|$)/s.exec(text)?.[0] ?? text, 200);
		const line = (m: DocMember) =>
			`- ${m.name}${m.optional === true ? '?' : ''}: ${clip(m.type, 240)}${m.summary === undefined ? '' : ` — ${sentence(m.summary)}`}`;
		const exported = new Set(namespaces.flatMap((ns) => ns.symbols.map((s) => s.name)));
		/** The types of ours that `text`, written where `from` stands, names and no entry exports. */
		const unexported = (from: ts.Declaration, text: string) => {
			const scope = new Map(
				checker
					.getSymbolsInScope(from, ts.SymbolFlags.Type | ts.SymbolFlags.Alias)
					.map((symbol) => [symbol.name, symbol])
			);
			return [...text.matchAll(/(?<![.\w'"`])[A-Z]\w+/g)].flatMap(([name]) => {
				const named = exported.has(name) ? undefined : scope.get(name);
				if (named === undefined) return [];
				const symbol = named.flags & ts.SymbolFlags.Alias ? checker.getAliasedSymbol(named) : named;
				// (a browser's or the language's own type is everyone's)
				const own = symbol.declarations?.every(
					(d) => ours(d) && !/\/lib\.[\w.]+\.d\.ts$/.test(d.getSourceFile().fileName)
				);
				return own === true ? [[name, symbol] as const] : [];
			});
		};
		/**
		 * The plain types that `text`, written where `from` stands, names and no entry exports, each with what it is:
		 * `workspace_lang` answers only for an exported one, so a card that named it alone would name what nobody can look up.
		 */
		const internals = (from: ts.Declaration, text: string, told = new Set<string>()): string[] =>
			unexported(from, text).flatMap(([name, symbol]) => {
				if (told.has(name)) return [];
				told.add(name);
				const same = SAME_AS[name];
				if (same !== undefined) return [`- ${name}: as \`${same}\``];
				const d = symbol.declarations?.find(
					(one) => ts.isTypeAliasDeclaration(one) || ts.isInterfaceDeclaration(one)
				);
				// (one that takes arguments is the compiler's own working, unless each has a default)
				if (d === undefined || d.typeParameters?.some((p) => p.default === undefined)) return [];
				const written = declarationText(d, name).replace(
						/^(type|interface)\s+\w+(<.*?>)?\s*=?/s,
						''
					),
					shape = written.includes('typeof ')
						? checker.typeToString(
								checker.getDeclaredTypeOfSymbol(symbol),
								d,
								FORMAT | ts.TypeFormatFlags.InTypeAlias
							)
						: written,
					said = clip(shape.replace(/\s+/g, ' ').replace(/;$/, '').trim(), 900);
				return said === 'any' ? [] : [`- ${name}: ${said}`, ...internals(d, said, told)];
			});
		/** A function's signature; where its checks name internal types and its options stand below (`from`), its parameters' names. */
		const called = (s: DocSymbol, from: ts.Declaration | undefined): string =>
			from === undefined || unexported(from, s.signature).length === 0
				? clip(s.signature, 300)
				: `function ${s.name}(${(s.params ?? []).map((p) => p.name).join(', ')}): ${clip(returned.get(s.name) ?? 'void', 200)}`;
		/** `above`: the shapes the role's cards already spelled out, by whose they are. */
		const card = (s: DocSymbol, above: Map<string, string>) => {
			const options = (s.params ?? []).flatMap((p) => p.fields ?? []),
				own = [...options, ...(s.props ?? []), ...(s.members ?? [])].map(line),
				key = own.join('\n'),
				spelled = own.length > LISTED_AGAIN ? above.get(key) : undefined,
				shape = spelled === undefined ? own : [`- what \`${spelled}\` takes`],
				from = declaredAt.get(s.name);
			if (spelled === undefined) above.set(key, s.name);
			return [
				`## ${s.name}`,
				sentence(s.summary),
				...(s.kind === 'function' ? [called(s, options.length > 0 ? from : undefined)] : []),
				...(shape.length > 0
					? shape
					: s.kind === 'function' || s.kind === 'class'
						? []
						: [s.signature.replace(/\s+/g, ' ')]),
				...(options.length > 0 && from !== undefined ? internals(from, shape.join('\n')) : [])
			]
				.filter((part) => part !== '')
				.join('\n');
		};
		const roles = Object.entries(CONTRACT).map(([role, named]) => {
			const above = new Map<string, string>();
			const cards = Object.entries(named).flatMap(([namespace, names]) =>
				names.map((name) => {
					const found = contractSymbols.get(`${namespace}#${name}`);
					if (found === undefined) throw new Error(`[docs] no ${namespace}#${name} for a card`);
					return card(found, above);
				})
			);
			return { path: `${role}.md`, text: `# ${role}\n${NOT_SPELLED}\n\n${cards.join('\n\n')}\n` };
		});
		const starters = join(root, 'fuselage', 'scripts', 'starters');
		const examples = readdirSync(starters)
			.filter((file) => file.endsWith('.md'))
			.sort()
			.map((file) => ({
				path: `starters/${file}`,
				text: readFileSync(join(starters, file), 'utf8')
			}));
		const description =
			"Fuselage's authoring contract: one card per role, generated from its types.";
		const contract: DocSkill = {
			name: CONTRACT_SKILL,
			description,
			files: [
				{
					path: 'SKILL.md',
					text: `---\nagent: true\nauthoring: true\ndescription: ${description}\n---\n\n# Fuselage contract\n\nOne card per role, read with \`file\`: ${[...roles, ...examples].map((r) => r.path).join(', ')}.\n`
				},
				...roles,
				...examples
			]
		};
		writeFileSync(
			join(out, skill_file(CONTRACT_SKILL)),
			`${JSON.stringify(contract, null, '\t')}\n`
		);
		index.skills.push({
			name: CONTRACT_SKILL,
			description,
			files: contract.files.map((file) => file.path)
		});
		writeFileSync(join(out, 'index.json'), `${JSON.stringify(index, null, '\t')}\n`);
		console.log(
			`[docs] ${index.namespaces.map((n) => `${n.namespace} ${n.symbols}`).join(', ')}; ${index.missing.length} reference symbols without a summary; skills ${index.skills.map((k) => k.name).join(', ')}`
		);
	},
	catch: (cause) =>
		new DocsFailed({ message: cause instanceof Error ? cause.message : String(cause), cause })
});

if (process.argv[1] !== undefined && fileURLToPath(import.meta.url) === process.argv[1])
	BunRuntime.runMain(generateDocs);
