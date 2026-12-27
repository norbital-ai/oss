// AST lint rules run by `fuselage check` and the lint step of oss and Colony (`lint.ts`) over every TypeScript module
// and Svelte `<script>` block `asserted` names, read with the parser the bundle stage uses; a script it cannot read has
// no findings. Includes the type-assertion rules (no `!` and no `as` cast except `as const`) plus P0/P1 reliability and
// Effect workflow guardrails, with reasoned allow-comment support:
// `// fuselage-check:allow <rule> -- <reason>` or `// repository-health:allow <rule> -- <reason>`.
import { parseSync, type ESTree, type ParseResult } from 'vite';

/** Each rule and what its finding says. */
const MESSAGES = {
	'non-null-assertion': 'a non-null assertion',
	'type-assertion': 'a type assertion: decode it or fix the producer',
	'empty-catch':
		'empty catch block: handle or log the error, or annotate with // fuselage-check:allow empty-catch -- <reason>',
	'void-run':
		'void run(...): use fork(...) so runtime disposal interruptions do not become unhandled rejections',
	'throw-in-effect':
		'throw inside Effect generator produces an unchecked defect: yield* Effect.fail(...) instead',
	'unlogged-swallow':
		'unlogged silent failure swallow: propagate the error, narrow with Effect.catchTag, or log via Effect.tapCause/tapError first',
	'promise-with-resolvers': 'Promise.withResolvers in Effect module: use Deferred.make instead',
	'date-now':
		'Date.now() inside Effect workflow: use Clock.currentTimeMillis for deterministic TestClock support',
	'raw-json-parse': 'JSON.parse inside Effect workflow: decode with Schema.fromJsonString instead',
	'sleep-retry-loop':
		'Effect.sleep inside loop: use Effect.retry(Schedule...) or Effect.repeat(Schedule...) instead',
	'coupled-state':
		'4+ coupled lifecycle $state flags: model as an explicit discriminated union or use async_action',
	'flat-optional-bag':
		'discriminated type with 5+ optional fields allows illegal states: split into a discriminated union'
};
type Rule = keyof typeof MESSAGES;

/** A component's script tag and its code; a quoted attribute (`generics="T extends Set<string>"`) may hold a `>`. */
const SCRIPT = /(<script\b(?:"[^"]*"|'[^']*'|[^>"'])*>)([\s\S]*?)<\/script>/g;
const TEST_PATH = /(^|\/)tests\/|\.(test|spec)\.[cm]?[jt]s$/;
/** One directive a line: the rule and its reason, which may not wrap. */
const ALLOW_DIRECTIVE =
	/(?<![\w-])(?:fuselage-check|repository-health):allow[^\S\n]+([a-z][a-z0-9-]*)[^\S\n]+--[^\S\n]+\S.*/g;
const EFFECT_MODULE = /^effect(\/|$)/;
const COUPLED_STATE_NAME =
	/^(?:is|has)?(?:loading|busy|saving|submitting|sending|pending|error|failed|err|open|sent|loaded|ready|editing|previewing|deleting|uploading|streaming)$/i;
const DISCRIMINATORS: ReadonlySet<unknown> = new Set([
	'status',
	'state',
	'kind',
	'mode',
	'phase',
	'type'
]);
const WORKFLOWS: ReadonlySet<string> = new Set([
	'Effect.gen',
	'Effect.fn',
	'Effect.fnUntraced',
	'Effect.fnUntracedEager'
]);
const TAPS: ReadonlySet<string> = new Set(['Effect.tapCause', 'Effect.tapError']);
const LOGS_OR_TAPS: ReadonlySet<string> = new Set([
	...TAPS,
	'Effect.logWarning',
	'Effect.logError',
	'Effect.logInfo',
	'Effect.logDebug'
]);
const FUNCTIONS: ReadonlySet<string> = new Set([
	'FunctionDeclaration',
	'FunctionExpression',
	'ArrowFunctionExpression'
]);
const LOOPS: ReadonlySet<string> = new Set([
	'ForStatement',
	'ForOfStatement',
	'ForInStatement',
	'WhileStatement',
	'DoWhileStatement'
]);
const LOOPS_AND_FUNCTIONS: ReadonlySet<string> = new Set([...LOOPS, ...FUNCTIONS]);

/** Every node but the root, which alone has no parent. */
type Child = Exclude<ESTree.Node, ESTree.Program>;

const isNode = (value: unknown): value is Child =>
	typeof value === 'object' && value !== null && 'type' in value;

/** `node`'s children in source order. The parser leaves `parent` unset: the only way down sets the way back up. */
const childrenOf = (node: ESTree.Node): readonly Child[] => {
	const children: Child[] = [];
	const add = (value: unknown) => {
		if (!isNode(value) || value === node.parent) return;
		value.parent = node;
		children.push(value);
	};
	for (const value of Object.values(node)) {
		if (Array.isArray(value)) value.forEach(add);
		else add(value);
	}
	return children;
};

const unwrap = (node: ESTree.Expression): ESTree.Expression =>
	node.type === 'ParenthesizedExpression' || node.type === 'ChainExpression'
		? unwrap(node.expression)
		: node;

const unwrapType = (type: ESTree.TSType): ESTree.TSType =>
	type.type === 'TSParenthesizedType' ? unwrapType(type.typeAnnotation) : type;

/** `Effect.gen` for a plain `object.member` of that name, `''` for any other node. */
const dotted = (node: ESTree.Node): string =>
	node.type === 'MemberExpression' &&
	!node.computed &&
	node.object.type === 'Identifier' &&
	node.property.type === 'Identifier'
		? `${node.object.name}.${node.property.name}`
		: '';

/** Whether `fn` is a body Effect runs: `Effect.gen(fn)`, `Effect.gen(self, fn)`, `Effect.fn(fn)`, `Effect.fn('span')(fn)`. */
const isWorkflow = (fn: ESTree.Node): boolean => {
	let argument = fn;
	let call = fn.parent;
	while (call?.type === 'ParenthesizedExpression') {
		argument = call;
		call = call.parent;
	}
	if (call?.type !== 'CallExpression') return false;
	const { arguments: args, callee } = call;
	const direct = dotted(callee);
	if (WORKFLOWS.has(direct))
		return (
			argument === args[0] ||
			(argument === args[1] &&
				direct === 'Effect.gen' &&
				fn.type === 'FunctionExpression' &&
				fn.generator)
		);
	const curried = callee.type === 'CallExpression' ? dotted(callee.callee) : '';
	return argument === args[0] && curried !== 'Effect.gen' && WORKFLOWS.has(curried);
};

/** The closest node above `node` whose type is one of `types`. */
const nearest = (node: ESTree.Node, types: ReadonlySet<string>) => {
	let above = node.parent;
	while (above && !types.has(above.type)) above = above.parent;
	return above;
};

const isInWorkflow = (node: ESTree.Node): boolean => {
	const fn = nearest(node, FUNCTIONS);
	return fn ? isWorkflow(fn) : false;
};

const isInLoop = (node: ESTree.Node): boolean =>
	LOOPS.has(nearest(node, LOOPS_AND_FUNCTIONS)?.type ?? '');

/** Whether `node` reads the variable `name`; `a.name` and `{ name: a }` only spell it. */
const references = (node: ESTree.Node, name: string): boolean => {
	if (node.type === 'Identifier' && node.name === name) return true;
	const spelled =
		node.type === 'MemberExpression' && !node.computed
			? node.property
			: node.type === 'Property' && !node.computed
				? node.key
				: undefined;
	return childrenOf(node).some((child) => child !== spelled && references(child, name));
};

/** What a function that only answers a value answers: its expression body, or its lone `return`. */
const answerOf = ({ body }: ESTree.Function | ESTree.ArrowFunctionExpression) => {
	if (body?.type !== 'BlockStatement') return body;
	const [only, more] = body.body;
	return more === undefined && only?.type === 'ReturnStatement' ? only.argument : null;
};

/** Whether a `catch` handler answers `Effect.void` or `Effect.succeed(…)` without reading the error. */
const isSwallowingHandler = (handler: ESTree.Argument | undefined): boolean => {
	if (handler === undefined || handler.type === 'SpreadElement') return false;
	const fn = unwrap(handler);
	if (fn.type !== 'ArrowFunctionExpression' && fn.type !== 'FunctionExpression') return false;
	const answer = answerOf(fn);
	if (answer === null) return false;
	const value = unwrap(answer);
	const called = value.type === 'CallExpression' ? dotted(value.callee) : '';
	if (dotted(value) !== 'Effect.void' && called !== 'Effect.succeed') return false;
	const [param] = fn.params;
	if (param === undefined) return true;
	const error =
		param.type === 'AssignmentPattern'
			? param.left
			: param.type === 'RestElement'
				? param.argument
				: param;
	return (
		error.type === 'Identifier' && (error.name.startsWith('_') || !references(answer, error.name))
	);
};

/** `a` of a call `a.pipe(…)`. */
const pipeReceiver = ({ callee }: ESTree.CallExpression): ESTree.Expression | undefined =>
	callee.type === 'MemberExpression' &&
	!callee.computed &&
	callee.property.type === 'Identifier' &&
	callee.property.name === 'pipe'
		? callee.object
		: undefined;

const mentionsLog = (node: ESTree.Node): boolean =>
	LOGS_OR_TAPS.has(dotted(node)) || childrenOf(node).some(mentionsLog);

/** Whether the effect `node` builds logs its own error: a tap, or a log among the steps of its pipes. */
const logsError = (node: ESTree.Node): boolean => {
	// `Effect.log*` in the body of an unrelated workflow says nothing of the error swallowed outside it
	if (FUNCTIONS.has(node.type) && isWorkflow(node)) return false;
	if (TAPS.has(dotted(node))) return true;
	if (node.type === 'CallExpression') {
		const receiver = pipeReceiver(node);
		if (receiver !== undefined) return node.arguments.some(mentionsLog) || logsError(receiver);
	}
	return childrenOf(node).some(logsError);
};

/** Whether a swallow follows a log: in the effect it wraps, or earlier in a pipe of the same function it is a step of. */
const isLoggedBefore = (swallow: ESTree.Node, wrapped?: ESTree.Node): boolean => {
	if (wrapped !== undefined && logsError(wrapped)) return true;
	let step = swallow;
	let above = step.parent;
	while (above && !FUNCTIONS.has(above.type)) {
		if (above.type === 'CallExpression') {
			const { arguments: args, callee } = above;
			const at = args.findIndex((arg) => arg === step);
			const method = pipeReceiver(above);
			const standalone = callee.type === 'Identifier' && callee.name === 'pipe';
			const piped = method ?? (standalone && at > 0 ? args[0] : undefined);
			if (at !== -1 && piped !== undefined) {
				const earlier = args.slice(method === undefined ? 1 : 0, at);
				if (logsError(piped) || earlier.some(mentionsLog)) return true;
			}
		}
		step = above;
		above = step.parent;
	}
	return false;
};

const isStringOrBoolean = (type: ESTree.TSType): boolean => {
	const bare = unwrapType(type);
	if (bare.type !== 'TSLiteralType') return false;
	const { literal } = bare;
	return (
		literal.type === 'TemplateLiteral' ||
		(literal.type === 'Literal' && /^(string|boolean)$/.test(typeof literal.value))
	);
};

/** Whether a member is a required `status`-like field over a union of literals. */
const isDiscriminator = (member: ESTree.TSSignature): boolean => {
	if (member.type !== 'TSPropertySignature' || member.optional || member.computed) return false;
	const { key, typeAnnotation } = member;
	const name =
		key.type === 'Identifier' ? key.name : key.type === 'Literal' ? key.value : undefined;
	if (!DISCRIMINATORS.has(name) || typeAnnotation === null) return false;
	const type = unwrapType(typeAnnotation.typeAnnotation);
	return (
		type.type === 'TSUnionType' && type.types.length >= 2 && type.types.every(isStringOrBoolean)
	);
};

const isFlatOptionalBag = (members: readonly ESTree.TSSignature[]): boolean =>
	members.some(isDiscriminator) &&
	members.filter((member) => member.type === 'TSPropertySignature' && member.optional).length >= 5;

/** The fourth lifecycle `$state` flag among a component script's own variables, which makes them coupled. */
const fourthStateFlag = (program: ESTree.Program): ESTree.Node | undefined =>
	program.body
		.map((statement) =>
			statement.type === 'ExportNamedDeclaration' ? statement.declaration : statement
		)
		.flatMap((statement) =>
			statement?.type === 'VariableDeclaration' ? statement.declarations : []
		)
		.filter(({ id, init }) => {
			if (id.type !== 'Identifier' || !COUPLED_STATE_NAME.test(id.name) || init === null)
				return false;
			const call = unwrap(init);
			if (call.type !== 'CallExpression') return false;
			const { callee } = call;
			return (
				(callee.type === 'Identifier' && callee.name === '$state') ||
				dotted(callee) === '$state.raw'
			);
		})[3];

/** The rule `node` breaks in any file, tests included. */
const brokenAnywhere = (node: ESTree.Node): Rule | undefined => {
	switch (node.type) {
		case 'TSNonNullExpression':
			return 'non-null-assertion';
		case 'TSAsExpression':
		case 'TSTypeAssertion': {
			const type = node.typeAnnotation;
			const isConst =
				type.type === 'TSTypeReference' &&
				type.typeName.type === 'Identifier' &&
				type.typeName.name === 'const';
			return isConst ? undefined : 'type-assertion';
		}
		case 'CatchClause':
			return node.body.body.length === 0 ? 'empty-catch' : undefined;
		case 'UnaryExpression': {
			const call = unwrap(node.argument);
			return node.operator === 'void' &&
				call.type === 'CallExpression' &&
				call.callee.type === 'Identifier' &&
				call.callee.name === 'run'
				? 'void-run'
				: undefined;
		}
		default:
			return undefined;
	}
};

/** The rule a call breaks in source; `usesEffect` says its module imports from `effect`. */
const brokenByCall = (call: ESTree.CallExpression, usesEffect: boolean): Rule | undefined => {
	const [first, second] = call.arguments;
	// data-first, a swallow wraps its effect; in a pipe its first argument is only an option or the handler
	const wrapped = second === undefined ? undefined : first;
	switch (dotted(call.callee)) {
		case 'Effect.ignore':
			return isLoggedBefore(call, first) ? undefined : 'unlogged-swallow';
		case 'Effect.orElseSucceed':
			return isLoggedBefore(call, wrapped) ? undefined : 'unlogged-swallow';
		case 'Effect.catch':
			return !isSwallowingHandler(second ?? first) || isLoggedBefore(call, wrapped)
				? undefined
				: 'unlogged-swallow';
		case 'Promise.withResolvers':
			return usesEffect ? 'promise-with-resolvers' : undefined;
		case 'Date.now':
			return isInWorkflow(call) ? 'date-now' : undefined;
		case 'JSON.parse':
			return isInWorkflow(call) ? 'raw-json-parse' : undefined;
		case 'Effect.sleep':
			return isInLoop(call) ? 'sleep-retry-loop' : undefined;
		default:
			return undefined;
	}
};

/** The rule `node` breaks in source alone. */
const brokenInSource = (node: ESTree.Node, usesEffect: boolean): Rule | undefined => {
	switch (node.type) {
		case 'ThrowStatement':
			return isInWorkflow(node) ? 'throw-in-effect' : undefined;
		case 'CallExpression':
			return brokenByCall(node, usesEffect);
		case 'MemberExpression': {
			// `Effect.ignore` handed to a call uncalled: a pipe's step
			const step = node.parent?.type === 'ChainExpression' ? node.parent : node;
			return dotted(node) === 'Effect.ignore' &&
				step.parent?.type === 'CallExpression' &&
				step.parent.callee !== step &&
				!isLoggedBefore(step)
				? 'unlogged-swallow'
				: undefined;
		}
		case 'TSTypeLiteral':
			return isFlatOptionalBag(node.members) ? 'flat-optional-bag' : undefined;
		case 'TSInterfaceDeclaration':
			return isFlatOptionalBag(node.body.body) ? 'flat-optional-bag' : undefined;
		default:
			return undefined;
	}
};

const lineOf = (text: string, at: number): number => text.slice(0, at).split('\n').length;

const rulesAllowed = (comment: string): readonly string[] =>
	[...comment.matchAll(ALLOW_DIRECTIVE)].map((match) => match[1] ?? '');

/** Whether a comment allows a rule at an offset: on its line, in the comment-only lines right above it, or in `block`. */
const allowances = (code: string, comments: ParseResult['comments']) => {
	// the rules each line a comment touches allows, and the code read so far with its comments blanked
	const allowed = new Map<number, readonly string[]>();
	let bare = '';
	let line = 1;
	const read = (part: string) => {
		bare += part;
		line += part.split('\n').length - 1;
	};
	for (const { start, end, value } of comments) {
		read(code.slice(bare.length, start));
		const first = line;
		read(code.slice(start, end).replace(/[^\n]/g, ' '));
		const rules = rulesAllowed(value);
		for (let at = first; at <= line; at++)
			allowed.set(at, [...(allowed.get(at) ?? []), ...rules]);
	}
	const lines = (bare + code.slice(bare.length)).split('\n');
	return (rule: Rule, at: number, block?: ESTree.Span): boolean => {
		const line = lineOf(code, at);
		if (allowed.get(line)?.includes(rule)) return true;
		if (
			block !== undefined &&
			comments.some(
				({ start, end, value }) =>
					start >= block.start && end <= block.end && rulesAllowed(value).includes(rule)
			)
		)
			return true;
		for (let above = line - 1; allowed.has(above) && lines[above - 1]?.trim() === ''; above--)
			if (allowed.get(above)?.includes(rule)) return true;
		return false;
	};
};

/** One file's violations: each line and what it asserts. */
export const lintAssertions = (
	path: string,
	text: string
): readonly { readonly line: number; readonly message: string }[] => {
	const normalizedPath = path.replaceAll('\\', '/');
	const isTestFile = TEST_PATH.test(normalizedPath);
	const isSvelte = normalizedPath.endsWith('.svelte');
	const scripts = isSvelte
		? [...text.matchAll(SCRIPT)].map((match) => ({
				code: match[2] ?? '',
				offset: match.index + (match[1] ?? '').length
			}))
		: [{ code: text, offset: 0 }];
	return scripts.flatMap(({ code, offset }) => {
		const { program, comments } = parseSync(path, code, { lang: 'ts' });
		const usesEffect = program.body.some(
			(statement) =>
				statement.type === 'ImportDeclaration' && EFFECT_MODULE.test(statement.source.value)
		);
		const coupled = isSvelte ? fourthStateFlag(program) : undefined;
		const broken: { readonly node: ESTree.Node; readonly rule: Rule }[] = [];
		const visit = (node: ESTree.Node): void => {
			let rule = brokenAnywhere(node);
			if (rule === undefined && !isTestFile)
				rule = node === coupled ? 'coupled-state' : brokenInSource(node, usesEffect);
			if (rule !== undefined) broken.push({ node, rule });
			for (const child of childrenOf(node)) visit(child);
		};
		visit(program);
		if (broken.length === 0) return [];
		const isAllowed = allowances(code, comments);
		return broken
			.filter(
				({ node, rule }) =>
					!isAllowed(rule, node.start, node.type === 'CatchClause' ? node.body : undefined)
			)
			.map(({ node, rule }) => ({
				line: lineOf(text, offset + node.start),
				message: MESSAGES[rule]
			}));
	});
};
