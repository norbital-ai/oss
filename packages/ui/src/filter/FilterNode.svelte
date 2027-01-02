<script lang="ts">
	import type { UiContext } from '../client/contract.js';
	// One filter row of the view popover: a condition (field ▸ operator ▸ operand ▸ value), an AND/OR/NOT
	// group, or a related-records row (relation ▸ quantifier ▸ value) with its nested conditions indented under it.
	// Each condition is one editable sentence. Scope headers explain how their child conditions combine.
	// The field, operator, label, value and quantifier choices all come from the engine's catalogue (`filter.options`),
	// so the builder can author exactly what a description may be asked for.
	import { Schema } from 'effect';
	import * as Popover from '../primitives/popover/index.js';
	import { tick } from 'svelte';
	import AddFilter from './AddFilter.svelte';
	import type { ModelExposure } from '../kinds/context.js';
	import { CONTROL } from '../kinds/classes.js';
	import Editor from '../kinds/lazy-editor.svelte';
	import CodeEditor from '../editors/code-editor.svelte';
	import Combobox from '../primitives/combobox/combobox.svelte';
	import { isPoint, type Value } from '../kinds/kind.js';
	import Picker from '../kinds/picker.svelte';
	import { create_disclosure, create_floating, create_listbox } from '../behaviors/index.js';
	import { cn } from '../primitives/utils.js';
	import { words_of } from '../client/context.js';
	import FieldPicker from './FieldPicker.svelte';
	import {
		selectField,
		selectOperator,
		selectQuantifier,
		aggregateValue,
		aggFn,
		aggOf
	} from './edit.js';
	import {
		argKind,
		fieldsFor,
		litKind,
		operandsFor,
		operatorsFor,
		OP_LABEL,
		varError,
		variableOf,
		variablesFor,
		type FilterCapabilities,
		type FilterVariables
	} from './operators.js';
	import {
		CmpSchema,
		isManyScope,
		taggedArg,
		type Arg,
		type ManyScopeNode,
		type Node,
		type Op,
		type Quant
	} from './node.js';
	import {
		childOf,
		manyAt,
		manyOffers,
		offersFor,
		resolve,
		type FilterStep,
		type Offer,
		type Resolved
	} from './catalog.js';
	import { localizedOp, QUANT_LABEL, radiusText } from './text.js';
	import FilterNode from './FilterNode.svelte';
	import { humanize, msg, catalogText } from '../text/messages.js';

	let {
		ctx,
		node,
		catalog,
		model,
		offers,
		prefix = [],
		top = false,
		variables,
		capabilities,
		on_change,
		on_remove
	}: {
		ctx: UiContext;
		node: Node;
		catalog: { readonly [c: string]: ModelExposure };
		model: string;
		/** The engine's catalogue for the view. */
		offers: readonly Offer[];
		/** The many-relation steps this row sits under, so catalogue paths match. */
		prefix?: readonly FilterStep[];
		/** The view's own model outside any related group: many-relations are offered. */
		top?: boolean;
		variables?: FilterVariables;
		capabilities?: FilterCapabilities;
		on_change(next: Node): void;
		on_remove(): void;
	} = $props();
	const allowGroups = $derived(capabilities?.groups !== false);
	const literalOnly = $derived(capabilities?.operands === 'literal');
	const strictOps = $derived(capabilities?.strict_operators === true);
	const fuselage = $derived(words_of(ctx));
	let expanded = $state(true);
	let operandOpen = $state(false);
	const scopeId = $props.id();
	const scopeDisclosure = create_disclosure({
		id: scopeId,
		open: () => expanded,
		on_open_change: (next) => {
			expanded = next;
		}
	});
	const showOp = (op: string, fallback: string, resolved: Resolved | null = null) =>
		fuselage.locale.toLowerCase().startsWith('en') ? fallback : localizedOp(fuselage, op, resolved);
	const quantLabel = (q: Quant) =>
		q === 'some'
			? msg(fuselage, 'view.scope.some')
			: q === 'none'
				? msg(fuselage, 'view.scope.none')
				: q === 'every'
					? msg(fuselage, 'view.scope.every')
					: catalogText(fuselage, `view.q.${q}`, QUANT_LABEL[q]);

	const NO_VALUE: readonly Op[] = ['is_null', 'not_null', 'is_empty', 'not_empty'];
	const OPERAND_LABEL = { lit: 'a value', var: 'a variable', field: 'a field' } as const;
	const QUANTS: readonly Quant[] = ['some', 'none', 'every', 'count', 'sum', 'min', 'max', 'avg'];

	type ScopeNode = Extract<Node, { t: 'group' }> | ManyScopeNode;
	type VarInputState =
		| { readonly mode: 'idle' }
		| { readonly mode: 'picking'; readonly query: string }
		| { readonly mode: 'editing'; readonly draft: string };

	const blank: Node = { t: 'cond', path: '', op: 'eq', arg: null };
	let varState = $state<VarInputState>({ mode: 'idle' });
	let varInputEl = $state<HTMLInputElement | null>(null);
	const condResolved = $derived(
		node.t === 'cond' && node.path !== '' ? resolve(catalog, model, node.path) : null
	);
	const condPresets = $derived(
		!literalOnly &&
			node.t === 'cond' &&
			condResolved !== null &&
			!NO_VALUE.includes(node.op) &&
			node.op !== 'during' &&
			node.op !== 'like'
			? variablesFor(condResolved, node.op, variables)
			: []
	);
	const matchingVariables = $derived.by(() => {
		if (varState.mode !== 'picking') return [];
		const { query } = varState;
		return condPresets.filter((v) => v.name.startsWith(query));
	});
	const varListbox = create_listbox({
		items: () => matchingVariables.map((v) => ({ value: v.name, label: v.name })),
		focus: 'virtual',
		filter: false,
		on_activate: (item) => {
			const match = matchingVariables.find((v) => v.name === item.value);
			if (match !== undefined) {
				setArg(match.arg);
				varState = { mode: 'idle' };
			}
		}
	});
	const variableActive = $derived(
		varListbox.active === undefined
			? 0
			: Math.max(
					0,
					matchingVariables.findIndex((v) => v.name === varListbox.active)
				)
	);
	const varFloating = create_floating({
		open: () => varState.mode === 'picking',
		anchor: () => varInputEl,
		side: 'bottom',
		align: 'start',
		side_offset: 4,
		escape: false,
		outside: false
	});
	const nearOf = (
		arg: Arg | null
	): {
		readonly point: { readonly lat: number; readonly lng: number };
		readonly metres: number;
	} | null => {
		if (arg === null || !('lit' in arg) || !Array.isArray(arg.lit) || arg.lit.length !== 2)
			return null;
		const [point, metres] = arg.lit;
		if (!isPoint(point ?? null) || typeof metres !== 'number' || !Number.isFinite(metres))
			return null;
		return { point, metres };
	};
	/** `@` opens the variable menu, unless it is part of a typed literal (`bob@example.com`). */
	const atKey = (e: KeyboardEvent, offered: boolean) => {
		const t = e.target;
		if (
			e.key !== '@' ||
			!offered ||
			(t instanceof HTMLInputElement && t.type === 'text' && t.value !== '')
		)
			return;
		e.preventDefault();
		varState = { mode: 'picking', query: '' };
		const first = condPresets[0];
		if (first !== undefined) varListbox.highlight(first.name);
	};
	const commit = (next: Node) => {
		if (next === node) return;
		expanded = true;
		varState = { mode: 'idle' };
		operandOpen = false;
		on_change(next);
	};
	function picked(path: string, many: boolean) {
		commit(selectField(catalog, model, node, path, many, offers, prefix, variables, strictOps));
	}
	/** A new operand of `kind`: a variable opens the `@` menu, a field names the first same-kind field. */
	function operand(kind: string, path: string): Arg | null {
		if (kind === 'var') varState = { mode: 'picking', query: '' };
		const first = kind === 'field' ? fieldsFor(catalog, model, path)[0] : undefined;
		return first === undefined ? null : { _tag: 'field', field: first };
	}
	const setArg = (arg: Arg | null) => node.t === 'cond' && on_change({ ...node, arg });
	const list = $derived(
		node.t === 'cond' && node.arg !== null && 'list' in node.arg ? node.arg.list : []
	);
	const setList = (next: readonly Value[]) =>
		setArg(next.length === 0 ? null : { _tag: 'list', list: next });
	const children = (n: ScopeNode, of: readonly Node[]) => {
		if (of.length > n.of.length) expanded = true;
		on_change({ ...n, of });
	};
</script>

{#snippet remove()}
	<button
		type="button"
		class="filter-remove text-muted-foreground hover:bg-muted hover:text-foreground ml-auto grid size-8 shrink-0 place-items-center rounded-sm"
		aria-label={msg(fuselage, 'view.removeRow')}
		data-remove
		onclick={on_remove}
	>
		<svg
			viewBox="0 0 24 24"
			class="size-4"
			fill="none"
			stroke="currentColor"
			stroke-width="2"
			stroke-linecap="round"
			aria-hidden="true"><path d="M18 6 6 18M6 6l12 12" /></svg
		>
	</button>
{/snippet}

{#snippet toggleScope()}
	<button
		{...scopeDisclosure.trigger_attrs()}
		class="scope-toggle"
		aria-label={expanded
			? msg(fuselage, 'view.hideConditions')
			: msg(fuselage, 'view.showConditions')}
		data-scope-toggle
	>
		<svg
			viewBox="0 0 24 24"
			class={cn('size-3', expanded && 'rotate-90')}
			fill="none"
			stroke="currentColor"
			stroke-width="2"
			aria-hidden="true"><path d="m9 5 7 7-7 7" /></svg
		>
	</button>
{/snippet}

{#snippet nested(n: ScopeNode, at: string, isTop: boolean, atPrefix: readonly FilterStep[])}
	<div class="scope-body" {...scopeDisclosure.content_attrs()} data-nested>
		{#each n.of as child, i (i)}
			<div class="scope-branch">
				<FilterNode
					{ctx}
					node={child}
					{catalog}
					model={at}
					{offers}
					{variables}
					{capabilities}
					prefix={atPrefix}
					top={isTop}
					on_change={(c) =>
						children(
							n,
							n.of.map((x, j) => (j === i ? c : x))
						)}
					on_remove={() =>
						children(
							n,
							n.of.filter((_, j) => j !== i)
						)}
				/>
			</div>
		{/each}
	</div>
{/snippet}

{#snippet addScope(n: ScopeNode)}
	<AddFilter
		{ctx}
		nested
		icon_only
		groups={allowGroups}
		on_condition={() => children(n, [...n.of, blank])}
		on_group={() => children(n, [...n.of, { t: 'group', join: 'or', of: [blank] }])}
	/>
{/snippet}

{#snippet one(r: Resolved, value: Value, set: (v: Value) => void)}
	{#if r.leaf === 'rel'}
		{@const target = r.targets[0]}
		{#if target !== undefined}
			<div class="w-full max-w-48 min-w-0">
				<Picker
					{ctx}
					of={target}
					value={typeof value === 'string' ? value : null}
					on_change={set}
				/>
			</div>
		{/if}
	{:else if node.t === 'cond'}
		{@const k = litKind(r, node.op)}
		{#if k.kind === 'bool'}
			<Combobox
				variant="ghost"
				class="w-auto"
				options={[
					{ value: 'true', label: msg(fuselage, 'view.yes') },
					{ value: 'false', label: msg(fuselage, 'view.no') }
				]}
				value={value === null ? null : value === true ? 'true' : 'false'}
				on_change={(b) => set(b === null ? null : b === 'true')}
			/>
		{:else}
			<div
				class="literal-value min-w-0 max-w-full"
				style:width={k.kind === 'enum'
					? 'auto'
					: k.kind === 'text'
						? `clamp(5rem, ${String(value ?? '').length + 3}ch, 16rem)`
						: k.kind === 'int' || k.kind === 'number' || k.kind === 'decimal'
							? '6rem'
							: '11rem'}
			>
				<Editor {ctx} kind={k} {value} on_change={set} name={node.path} />
			</div>
		{/if}
	{/if}
{/snippet}

{#if node.t === 'group'}
	{@const g = node}
	<section
		class="filter-scope"
		role="group"
		aria-label={msg(fuselage, 'view.group')}
		data-group={g.join}
	>
		<div class="scope-header">
			{@render toggleScope()}
			<div class="scope-sentence">
				<Combobox
					variant="ghost"
					class="w-auto"
					aria-label={msg(fuselage, 'view.join')}
					value={`${g.not ? 'not-' : ''}${g.join}`}
					options={[
						{ value: 'and', label: msg(fuselage, 'view.all') },
						{ value: 'or', label: msg(fuselage, 'view.any') },
						{ value: 'not-and', label: msg(fuselage, 'view.notAll') },
						{ value: 'not-or', label: msg(fuselage, 'view.none') }
					]}
					on_change={(v) => {
						if (v !== null)
							on_change({
								t: 'group',
								join: v.endsWith('or') ? 'or' : 'and',
								...(v.startsWith('not') ? { not: true } : {}),
								of: g.of
							});
					}}
				/>
				<span class="scope-tail">{msg(fuselage, 'view.theseConditions')}</span>
			</div>
			<div class="scope-actions">{@render addScope(g)}{@render remove()}</div>
		</div>
		{@render nested(g, model, top, prefix)}
	</section>
{:else if node.t === 'many'}
	{@const m = node}
	{@const child = childOf(catalog, model, m.rel) ?? ''}
	{@const mo = manyOffers(offers, prefix, m.rel)}
	<!-- has any / has none are the grammar's for every many-relation, all match at the view's own model; count and totals
	     are the catalogue's -->
	{@const quantOptions = QUANTS.filter(
		(q) =>
			// keep a loaded or described choice visible while its catalogue is loading or absent
			q === m.q ||
			(q === 'some' || q === 'none'
				? true
				: q === 'every'
					? prefix.length === 0 && !m.rel.includes('.')
					: q === 'count'
						? mo.count.length > 0
						: mo.aggs.some((o) => aggFn(o) === q))
	)}
	{@const aggAt = isManyScope(m)
		? []
		: m.q === 'count'
			? mo.count
			: mo.aggs.filter((o) => aggFn(o) === m.q && aggOf(o) === m.field)}
	{@const compareOptions = [
		...aggAt.map((o) => ({ value: o.op, label: showOp(o.op, o.opLabel) })),
		...(!isManyScope(m) && !aggAt.some((o) => o.op === m.op)
			? [{ value: m.op, label: showOp(m.op, OP_LABEL[m.op]) }]
			: [])
	]}
	{@const ofOptions =
		m.q === 'sum' || m.q === 'min' || m.q === 'max' || m.q === 'avg'
			? [
					...(!mo.aggs.some((o) => aggFn(o) === m.q && aggOf(o) === m.field)
						? [
								{
									value: m.field,
									label: catalog[child]?.fields[m.field]?.label ?? humanize(m.field)
								}
							]
						: []),
					...[
						...new Set(
							mo.aggs.flatMap((o) => {
								const field = aggOf(o);
								return aggFn(o) === m.q && typeof field === 'string' ? [field] : [];
							})
						)
					].map((f) => ({
						value: f,
						label: catalog[child]?.fields[f]?.label ?? humanize(f)
					}))
				]
			: []}
	<section
		class="filter-scope"
		role="group"
		aria-label={msg(fuselage, 'view.relatedScope')}
		data-many={m.rel}
	>
		<div class="scope-header">
			{@render toggleScope()}
			<div class="scope-sentence">
				<Combobox
					variant="ghost"
					class="w-auto"
					aria-label={msg(fuselage, 'view.quantifier')}
					value={m.q}
					options={quantOptions.map((q) => ({
						value: q,
						label: quantLabel(q)
					}))}
					on_change={(q) => {
						if (q !== null) commit(selectQuantifier(catalog, model, offers, prefix, m, q));
					}}
				/>
				{#if m.q === 'sum' || m.q === 'min' || m.q === 'max' || m.q === 'avg'}
					<Combobox
						variant="ghost"
						class="w-auto"
						aria-label={msg(fuselage, 'view.of')}
						value={m.field}
						on_change={(f) => {
							if (f !== null) {
								const at = mo.aggs.filter((o) => aggFn(o) === m.q && aggOf(o) === f);
								const candidate = at.some((o) => o.op === m.op) ? m.op : at[0]?.op;
								const nextOp =
									candidate !== undefined && Schema.is(CmpSchema)(candidate) ? candidate : 'gte';
								on_change({
									...m,
									field: f,
									op: nextOp,
									n: aggregateValue(catalog, child, m.q, f, m.n)
								});
							}
						}}
						options={ofOptions}
					/>
					<span class="scope-tail">{msg(fuselage, 'view.inScope')}</span>
				{/if}
				<FieldPicker
					{ctx}
					{catalog}
					{model}
					{offers}
					{prefix}
					value={m.rel}
					many={top}
					on_pick={picked}
				/>
				{#if isManyScope(m) && m.of.length > 0}<span class="scope-tail" data-many-heading
						>{msg(fuselage, 'view.scope.matches')}</span
					>{/if}
				{#if !isManyScope(m)}
					{@const aggregateKind = m.q === 'count' ? undefined : catalog[child]?.fields[m.field]}
					<Combobox
						variant="ghost"
						class="w-auto"
						aria-label={msg(fuselage, 'view.compare')}
						value={m.op}
						on_change={(op) => {
							if (op !== null && Schema.is(CmpSchema)(op)) on_change({ ...m, op });
						}}
						options={compareOptions}
					/>
					{#if m.q !== 'count' && (aggregateKind?.kind === 'date' || aggregateKind?.kind === 'instant')}
						<div class="w-full max-w-48 min-w-0">
							<Editor
								{ctx}
								kind={{ ...aggregateKind, optional: true }}
								value={typeof m.n === 'string' ? m.n : null}
								name={m.field}
								on_change={(value) =>
									on_change({ ...m, n: typeof value === 'string' ? value : null })}
							/>
						</div>
					{:else}<input
							class={cn(CONTROL, 'w-24')}
							type="number"
							inputmode={m.q === 'count' ? 'numeric' : 'decimal'}
							enterkeyhint="done"
							min={m.q === 'count' ? 0 : undefined}
							step={m.q === 'count' ? 1 : 'any'}
							value={m.n ?? ''}
							aria-label={msg(fuselage, 'view.number')}
							oninput={(e) =>
								on_change({
									...m,
									n: e.currentTarget.value === '' ? null : Number(e.currentTarget.value)
								})}
						/>
					{/if}
				{/if}
			</div>
			<div class="scope-actions">
				{#if isManyScope(m)}{@render addScope(m)}{/if}{@render remove()}
			</div>
		</div>
		{#if isManyScope(m)}
			{@const at = manyAt(prefix, m.rel)}
			{@render nested(m, child, false, [...at.prefix, { k: m.q, rel: at.name }])}
		{/if}
	</section>
{:else}
	{@const r = node.path === '' ? null : resolve(catalog, model, node.path)}
	{@const at = offersFor(offers, prefix, node.path)}
	<div class="condition-controls" data-cond={node.path}>
		<div class="flex min-w-0 flex-col gap-1">
			<span class="text-muted-foreground sr-only text-xs">{msg(fuselage, 'view.field')}</span>
			<FieldPicker
				{ctx}
				{catalog}
				{model}
				{offers}
				{prefix}
				value={node.path}
				many={top}
				on_pick={picked}
			/>
		</div>
		{#if r !== null}
			{@const c = node}
			{@const operands = literalOnly
				? (['lit'] as const)
				: operandsFor(r, c.op, variables).filter(
						(o) => o !== 'field' || fieldsFor(catalog, model, c.path).length > 0
					)}
			<div class="flex flex-col gap-1">
				<span class="text-muted-foreground sr-only text-xs">{msg(fuselage, 'view.operator')}</span>
				<Combobox
					variant="ghost"
					class="w-auto"
					aria-label={msg(fuselage, 'view.operator')}
					value={c.op}
					on_change={(op) => {
						if (op !== null)
							commit(selectOperator(catalog, model, c, op, offers, prefix, variables, strictOps));
					}}
					placeholder={msg(fuselage, 'view.operator')}
					options={[
						...operatorsFor(offers, prefix, c.path, r, strictOps).map((o) => ({
							value: o.op,
							label: showOp(o.op, o.label, r)
						})),
						...(c.op === 'during' && !at.some((o) => o.op === 'during')
							? [
									{
										value: 'during' as const,
										label: msg(fuselage, 'view.during')
									}
								]
							: []),
						...(c.op === 'near' && !at.some((o) => o.op === 'near')
							? [{ value: 'near' as const, label: msg(fuselage, 'view.near') }]
							: [])
					]}
				/>
			</div>
			{@const near = c.op === 'near' ? nearOf(c.arg) : null}
			{#if near !== null}
				<!-- a described "near <place>": the radius is editable; the place is where the found record is -->
				<input
					class={cn(CONTROL, 'w-24')}
					type="number"
					inputmode="decimal"
					enterkeyhint="done"
					min="0.1"
					step="0.1"
					aria-label={msg(fuselage, 'view.radius')}
					value={near.metres / 1000}
					oninput={(e) => {
						const km = Number(e.currentTarget.value);
						if (km > 0) setArg({ _tag: 'lit', lit: [near.point, Math.round(km * 1000)] });
					}}
				/>
				<span class="text-muted-foreground text-sm" data-near
					>{msg(fuselage, 'view.kmOf')}
					{near.point.lat.toFixed(4)}, {near.point.lng.toFixed(4)}
					<span class="sr-only">({radiusText(near.metres)})</span></span
				>
			{:else if !NO_VALUE.includes(c.op)}
				{@const presets =
					literalOnly || c.op === 'during' || c.op === 'like'
						? []
						: variablesFor(r, c.op, variables)}
				{@const named = variableOf(c.arg)}
				<div class="flex min-w-0 flex-col gap-1">
					<span class="text-muted-foreground sr-only text-xs">{msg(fuselage, 'view.value')}</span>
					<!-- svelte-ignore a11y_no_static_element_interactions: it only listens for the `@` its controls receive -->
					<div
						class="relative flex flex-wrap items-center gap-1.5"
						data-value
						onkeydown={(e) =>
							atKey(e, !literalOnly && (presets.length > 0 || variables !== undefined))}
					>
						{#if varState.mode === 'picking'}
							{@const query = varState.query}
							{@const matching = matchingVariables}
							<input
								bind:this={varInputEl}
								class={cn(CONTROL, 'w-full max-w-40 min-w-0')}
								type="text"
								enterkeyhint="done"
								autocapitalize="none"
								autocorrect="off"
								spellcheck={false}
								role="combobox"
								aria-autocomplete="list"
								aria-expanded="true"
								aria-controls={varListbox.id}
								aria-activedescendant={varListbox.active_id}
								aria-label={msg(fuselage, 'view.variable')}
								data-variable-input
								value={`@${query}`}
								{@attach (el) => el.focus()}
								oninput={(e) => {
									varState = { mode: 'picking', query: e.currentTarget.value.replace(/^@/, '') };
									const first = matchingVariables[0];
									if (first !== undefined) varListbox.highlight(first.name);
								}}
								onkeydown={(e) => {
									e.stopPropagation();
									if (e.key === 'Escape') varState = { mode: 'idle' };
									else if (
										e.key === 'ArrowDown' ||
										e.key === 'ArrowUp' ||
										e.key === 'Home' ||
										e.key === 'End'
									) {
										if (matching.length === 0) return;
										varListbox.input_attrs(true).onkeydown(e);
									} else if (
										e.key === 'Enter' &&
										(matching[variableActive] !== undefined ||
											varError(r, c.op, query, variables) === undefined)
									) {
										e.preventDefault();
										setArg(
											matching[variableActive]?.arg ?? {
												_tag: 'var',
												var: query
											}
										);
										varState = { mode: 'idle' };
									}
								}}
								onblur={() => (varState = { mode: 'idle' })}
							/>
							<ul
								{@attach varFloating.content}
								style={varFloating.style}
								id={varListbox.id}
								role="listbox"
								class="bg-popover z-50 min-w-40 rounded-md border p-1 shadow-deep"
								data-variables
							>
								{#each matching as v, i (v.name)}
									{@const opt = varListbox.option_attrs(v.name)}
									<li
										id={opt.id}
										role="option"
										aria-selected={i === variableActive}
										data-highlighted={opt['data-highlighted']}
										data-variable-option={v.name}
										data-active={i === variableActive ? 'true' : undefined}
									>
										<button
											type="button"
											class={cn(
												'hover:bg-muted w-full rounded-sm px-2 py-1 text-left text-sm',
												i === variableActive && 'bg-muted'
											)}
											onmousedown={(e) => e.preventDefault()}
											onmousemove={() => varListbox.highlight(v.name)}
											onclick={() => {
												setArg(v.arg);
												varState = { mode: 'idle' };
											}}>@{v.name}</button
										>
									</li>
								{/each}
							</ul>
						{:else if varState.mode === 'editing' && c.arg !== null && 'var' in c.arg}
							{@const error = varError(r, c.op, varState.draft, variables)}
							<div class="flex w-full max-w-64 min-w-0 flex-col gap-0.5" data-variable-editor>
								<div class="w-full max-w-64 min-w-0">
									<CodeEditor
										language="javascript"
										wrap
										min_height="1.75rem"
										invalid={error !== undefined}
										value={varState.draft}
										aria-label={msg(fuselage, 'view.expression')}
										on_change={(next) => {
											varState = { mode: 'editing', draft: next };
											if (varError(r, c.op, next, variables) === undefined)
												setArg({ _tag: 'var', var: next });
										}}
									/>
								</div>
								{#if error !== undefined}<span class="text-destructive text-xs" data-variable-error
										>{error}</span
									>{/if}
							</div>
							<button
								type="button"
								class="text-muted-foreground text-sm"
								onclick={() => (varState = { mode: 'idle' })}>{msg(fuselage, 'view.done')}</button
							>
						{:else if named !== undefined && c.arg !== null && 'var' in c.arg}
							{@const text = c.arg.var}
							<span
								class="bg-muted inline-flex h-8 items-center gap-1 rounded-sm px-2.5 text-xs"
								data-variable={named}
								><button
									type="button"
									class="hit-expand [--hit-target:0px] font-mono"
									aria-label={msg(fuselage, 'view.editVariable')}
									onclick={() => (varState = { mode: 'editing', draft: text })}>@{named}</button
								>
								<button
									type="button"
									class="hit-expand [--hit-target:0px] inline-flex size-4 shrink-0 items-center justify-center rounded-sm text-muted-foreground hover:bg-accent hover:text-foreground"
									aria-label={msg(fuselage, 'view.removeValue')}
									onclick={() => setArg(null)}>×</button
								></span
							>
						{/if}

						{#if c.op === 'during'}
							{@const values = at.find((o) => o.op === 'during')?.values ?? []}
							<Combobox
								variant="ghost"
								class="w-auto"
								aria-label={msg(fuselage, 'view.period')}
								value={c.arg !== null && 'range' in c.arg ? JSON.stringify(c.arg.range) : null}
								display={c.arg !== null && 'range' in c.arg
									? (c.arg.label ??
										(c.arg.range.every((bound) => typeof bound === 'string')
											? c.arg.range.map((bound) => String(bound).slice(0, 10)).join(' – ')
											: undefined))
									: undefined}
								on_change={(v) => {
									const pick = values.find((x) => JSON.stringify(x.arg) === v);
									setArg(
										pick === undefined
											? null
											: taggedArg({
													...pick.arg,
													...('range' in pick.arg ? { label: pick.label } : {})
												})
									);
								}}
								options={values.map((v) => ({ value: JSON.stringify(v.arg), label: v.label }))}
							/>
						{:else if varState.mode === 'picking' || (c.arg !== null && 'var' in c.arg)}
							<!-- the variable editor or chip owns the value position -->
						{:else if c.arg !== null && 'field' in c.arg}
							<Combobox
								variant="ghost"
								class="w-auto"
								aria-label={msg(fuselage, 'view.field')}
								value={c.arg.field}
								on_change={(f) => {
									if (f !== null) setArg({ _tag: 'field', field: f });
								}}
								options={fieldsFor(catalog, model, c.path).map((f) => ({
									value: f,
									label: catalog[model]?.fields[f]?.label ?? humanize(f)
								}))}
							/>
						{:else if c.op === 'like'}
							<input
								class={cn(CONTROL, 'w-full max-w-48 min-w-0')}
								type="text"
								enterkeyhint="done"
								aria-label={msg(fuselage, 'view.text')}
								value={c.arg !== null && 'lit' in c.arg ? String(c.arg.lit ?? '') : ''}
								oninput={(e) =>
									setArg(
										e.currentTarget.value === ''
											? null
											: { _tag: 'lit', lit: e.currentTarget.value }
									)}
							/>
						{:else if c.op === 'in' || c.op === 'not_in' || c.op === 'has_any' || c.op === 'has_all'}
							<div class="flex flex-wrap items-center gap-1.5" data-list>
								{#each list as item, i (i)}
									{#if r.leaf === 'rel'}
										{@render one(r, item, (v) =>
											setList(
												v === null
													? list.filter((_, j) => j !== i)
													: list.map((x, j) => (j === i ? v : x))
											)
										)}
									{:else}
										<span
											class="bg-muted inline-flex h-8 items-center gap-1 rounded-sm px-2.5 text-xs"
											>{String(item)}
											<button
												type="button"
												class="hit-expand [--hit-target:0px] inline-flex size-4 shrink-0 items-center justify-center rounded-sm text-muted-foreground hover:bg-accent hover:text-foreground"
												aria-label={msg(fuselage, 'view.removeValue')}
												onclick={() => setList(list.filter((_, j) => j !== i))}>×</button
											></span
										>
									{/if}
								{/each}
								{#key list.length}{@render one(
										r,
										null,
										(v) => v !== null && v !== '' && setList([...list, v])
									)}{/key}
							</div>
						{:else}
							{@render one(r, c.arg !== null && 'lit' in c.arg ? c.arg.lit : null, (v) =>
								setArg(v === null || v === '' ? null : { _tag: 'lit', lit: v })
							)}
						{/if}
					</div>
				</div>
			{/if}
			{#if !NO_VALUE.includes(c.op) && c.op !== 'during' && c.op !== 'like' && operands.length > 1}
				{@const lit =
					r.leaf === 'rel'
						? 'record'
						: r.kind.kind === 'date' || r.kind.kind === 'instant' || r.kind.kind === 'period'
							? 'date'
							: 'lit'}
				<Popover.Root bind:open={operandOpen}>
					<Popover.Trigger>
						{#snippet child({ props })}
							<button
								{...props}
								type="button"
								class="rule-more text-muted-foreground hover:bg-muted grid place-items-center rounded-sm"
								aria-label={msg(fuselage, 'view.operand')}
								title={msg(fuselage, 'view.operand')}
								data-compare-with
							>
								<svg viewBox="0 0 24 24" class="size-3.5" fill="currentColor" aria-hidden="true"
									><circle cx="5" cy="12" r="1.5" /><circle cx="12" cy="12" r="1.5" /><circle
										cx="19"
										cy="12"
										r="1.5"
									/></svg
								>
							</button>
						{/snippet}
					</Popover.Trigger>
					<Popover.Content
						align="end"
						class="w-48 max-w-[calc(100vw-1rem)] p-2"
						aria-label={msg(fuselage, 'view.operand')}
					>
						<Combobox
							variant="ghost"
							class="w-auto"
							aria-label={msg(fuselage, 'view.operand')}
							value={argKind(c.arg)}
							on_change={async (o) => {
								operandOpen = false;
								if (o === null || o === argKind(c.arg)) return;
								varState = { mode: 'idle' };
								// Close the menu's focus scope before mounting the inline editor.
								await tick();
								setArg(operand(o, c.path));
							}}
							options={operands.map((o) => ({
								value: o,
								label:
									o === 'lit'
										? catalogText(
												fuselage,
												`view.operand.${lit}`,
												lit === 'record' ? 'a record' : lit === 'date' ? 'a date' : 'a value'
											)
										: catalogText(fuselage, `view.operand.${o}`, OPERAND_LABEL[o])
							}))}
						/>
					</Popover.Content>
				</Popover.Root>
			{/if}
		{/if}
		{@render remove()}
	</div>
{/if}

<style>
	.filter-scope {
		min-width: 0;
	}
	.scope-header {
		display: flex;
		align-items: flex-start;
		gap: 0.25rem;
		min-height: 1.75rem;
	}
	.scope-toggle {
		display: grid;
		place-items: center;
		flex: none;
		width: 1rem;
		height: 1.75rem;
		color: var(--color-muted-foreground);
		border-radius: 0.25rem;
	}
	.scope-toggle:hover,
	.scope-toggle:focus-visible {
		background: var(--color-muted);
		color: var(--color-foreground);
	}
	.scope-sentence {
		display: flex;
		flex: 1;
		flex-wrap: wrap;
		align-items: center;
		gap: 0.25rem;
		min-width: 0;
	}
	.scope-actions {
		display: flex;
		flex: none;
		align-items: center;
		gap: 0.125rem;
	}
	.literal-value {
		font-size: 0.75rem;
	}
	.scope-tail {
		font-size: 0.75rem;
		color: var(--color-muted-foreground);
	}
	.scope-body {
		margin-left: 0.5rem;
		padding-left: 0.75rem;
		border-left: 1px solid var(--color-border);
		display: flex;
		flex-direction: column;
		gap: 0.25rem;
	}
	.scope-body[hidden] {
		display: none;
	}
	.scope-branch {
		position: relative;
		min-width: 0;
	}
	.scope-branch::before {
		content: '';
		position: absolute;
		left: -0.75rem;
		top: 0.875rem;
		width: 0.5rem;
		border-top: 1px solid var(--color-border);
	}
	.condition-controls {
		position: relative;
		display: flex;
		flex-wrap: wrap;
		align-items: center;
		gap: 0.25rem;
		min-height: 1.75rem;
		padding-right: 3rem;
	}
	.condition-controls > .rule-more {
		position: absolute;
		right: 1.5rem;
		top: 0;
		width: 1.5rem;
		height: 1.75rem;
	}
	.condition-controls > .filter-remove {
		position: absolute;
		right: 0;
		top: 0;
	}
	.filter-remove {
		width: 1.5rem;
		height: 1.75rem;
	}
	/* their 36px floors must not overlap: Remove sits on top, and a tap on Compare would delete the rule */
	@media (pointer: coarse) {
		.condition-controls {
			padding-right: 4.5rem;
		}
		.condition-controls > .rule-more {
			right: 2.25rem;
		}
	}
	@media (hover: hover) and (pointer: fine) {
		.rule-more,
		.filter-remove,
		.scope-actions {
			opacity: 0;
		}
		.condition-controls:hover .rule-more,
		.condition-controls:focus-within .rule-more,
		.condition-controls:hover > .filter-remove,
		.condition-controls:focus-within > .filter-remove,
		.scope-header:hover .scope-actions,
		.scope-header:focus-within .scope-actions,
		.scope-header:hover .filter-remove,
		.scope-header:focus-within .filter-remove {
			opacity: 1;
		}
	}
</style>
