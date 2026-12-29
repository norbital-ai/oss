<script lang="ts">
	// Every primitive, field and value renderer holding one hostile `value`, at each width and inside each kind of parent
	// a page really gives it: a plain block, a record body (long words break anywhere), and the shrink-to-fit boxes
	// (an inline-flex, a min-content track, an auto table column, a flex row) where a squeezed box shows.
	import { Effect, Layer, ManagedRuntime } from 'effect';
	import { onDestroy } from 'svelte';
	import type { UiContext } from '../src/client/contract.js';
	import { mount_edge } from '../src/effect/index.js';
	import * as Accordion from '../src/primitives/accordion/index.js';
	import * as Alert from '../src/primitives/alert/index.js';
	import Badge from '../src/primitives/badge/badge.svelte';
	import Button from '../src/primitives/button/button.svelte';
	import Combobox from '../src/primitives/combobox/combobox.svelte';
	import CopyText from '../src/primitives/copy-text/copy-text.svelte';
	import EmptyState from '../src/primitives/empty-state/EmptyState.svelte';
	import Input from '../src/primitives/input/input.svelte';
	import Label from '../src/primitives/label/label.svelte';
	import Tabs from '../src/primitives/tabs/tabs.svelte';
	import Textarea from '../src/primitives/textarea/textarea.svelte';
	import FieldControl from '../src/form/field-control.svelte';
	import Section from '../src/form/section.svelte';
	import Columns from '../src/layout/columns.svelte';
	import Editor from '../src/kinds/editor.svelte';
	import MoneyInput from '../src/kinds/money-input.svelte';
	import PhoneInput from '../src/kinds/phone-input.svelte';
	import Show from '../src/kinds/show.svelte';
	import StateBadge from '../src/kinds/state-badge.svelte';
	import TimeInput from '../src/kinds/time-input.svelte';
	import Overflow from '../src/cell/Overflow.svelte';
	import Value from '../src/cell/Value.svelte';
	import type { Kind } from '../src/kinds/kind.js';
	import Part, { type Place } from './hostile-place.svelte';

	let { value, widths }: { value: string; widths: readonly number[] } = $props();
	onDestroy(mount_edge(ManagedRuntime.make(Layer.empty)));
	const ctx: UiContext = {
		ui: {
			kinds: {
				catalog: {},
				query: () => Effect.succeed({}),
				locale: 'en',
				zone: 'UTC',
				currency: 'SGD'
			}
		}
	};
	const noop = () => {};
	const options = $derived([
		{ value: 'a', label: value, description: value, suffix: '12,345.00' },
		{ value: 'b', label: `${value} two`, group: value },
		{ value: 'c', label: 'Short' }
	]);
	const text: Kind = { kind: 'text' };
	const shown = $derived<readonly [string, Kind, import('../src/kinds/kind.js').Value][]>([
		['text', text, value],
		['url', { kind: 'text', format: 'url' }, value],
		['email', { kind: 'text', format: 'email' }, value],
		['number', { kind: 'number' }, 1.2345678901234568e30],
		[
			'decimal',
			{ kind: 'decimal', scale: 9 },
			'-1234567890123456789012345678901234567890.123456789'
		],
		['money', { kind: 'money', currency: 'CNY' }, '-1234567890123456789012345678901234567890.12'],
		['date', { kind: 'date' }, '2026-12-03'],
		['instant', { kind: 'instant' }, '2026-12-03T04:05:06.000Z'],
		['enum', { kind: 'enum', values: [value] }, value],
		[
			'enums',
			{ kind: 'enum', values: [value, 'b', 'c'], many: true },
			[value, 'b', 'c', `${value} again`]
		],
		['state', { kind: 'state', initial: value, states: { [value]: {} } }, value]
	]);
</script>

<!-- a value a page sets inline, beside other content: a mark, a label, a read-only value -->
{#snippet marks(place: Place)}
	<Part {place} part="badge"><Badge>{value}</Badge></Part>
	<Part {place} part="state-badge"><StateBadge {ctx} state={value} /></Part>
	<Part {place} part="button"><Button>{value}</Button></Part>
	<Part {place} part="label"><Label>{value}</Label></Part>
	<Part {place} part="copy-text"><CopyText text={value} /></Part>
	<Part {place} part="input-readonly"><Input readonly {value} /></Part>
	<Part {place} part="money-readonly"
		><MoneyInput {ctx} readonly currency="CNY" value="18000" on_change={noop} /></Part
	>
	<Part {place} part="combobox-readonly"
		><Combobox readonly {options} value="a" on_change={noop} /></Part
	>
	{#each shown as [name, kind, held] (name)}
		<Part {place} part="show-{name}"><Show {ctx} {kind} value={held} name="field" /></Part>
		<Part {place} part="show-readonly-{name}"
			><Show {ctx} {kind} value={held} name="field" readonly /></Part
		>
		<!-- a typed value is `Show` again: the kinds `Value` draws itself, and one of the rest -->
		{#if ['text', 'enums'].includes(name)}
			<Part {place} part="value-{name}"><Value {ctx} {kind} value={held} name="field" /></Part>
			<Part {place} part="value-dense-{name}"
				><Value {ctx} {kind} value={held} name="field" dense link={false} /></Part
			>
		{/if}
	{/each}
	<Part {place} part="value-untyped"><Value {ctx} {value} /></Part>
	<Part {place} part="value-ref"
		><Value {ctx} value="id-1" ref={{ of: 'party', text: value }} /></Part
	>
	<Part {place} part="value-refs">
		<Value
			{ctx}
			value={['id-1', 'id-2']}
			link={false}
			ref={{
				of: 'party',
				text: value,
				items: [
					{ id: 'id-1', text: value },
					{ id: 'id-2', text: value }
				]
			}}
		/>
	</Part>
	<Part {place} part="overflow"><Overflow text={value}>{value}</Overflow></Part>
{/snippet}

<!-- a control or a block that takes the width its parent gives it -->
{#snippet blocks(place: Place)}
	<Part {place} part="alert">
		<Alert.Root
			><Alert.Title>{value}</Alert.Title><Alert.Description>{value}</Alert.Description></Alert.Root
		>
	</Part>
	<Part {place} part="empty-state">
		<EmptyState title={value} hint={value}
			><Button>{value}</Button><Button variant="outline">{value}</Button></EmptyState
		>
	</Part>
	<Part {place} part="tabs">
		<Tabs
			tabs={[1, 2, 3, 4, 5, 6].map((n) => ({
				name: `t${n}`,
				title: `${value} ${n}`,
				count: n * 1000,
				body
			}))}
		/>
	</Part>
	<Part {place} part="accordion">
		<Accordion.Root type="single" value="a">
			<Accordion.Item value="a">
				<Accordion.Trigger>{value}</Accordion.Trigger>
				<Accordion.Content>Body</Accordion.Content>
			</Accordion.Item>
		</Accordion.Root>
	</Part>
	<Part {place} part="input" control><Input {value} aria-label="Input" /></Part>
	<Part {place} part="textarea" control><Textarea {value} aria-label="Textarea" /></Part>
	<Part {place} part="money-input" control>
		<MoneyInput
			{ctx}
			currency="CNY"
			value="-1234567890123456789012345678901234567890.12"
			on_change={noop}
		/>
	</Part>
	<Part {place} part="phone-input" control><PhoneInput {ctx} {value} on_change={noop} /></Part>
	<Part {place} part="time-input" control
		><TimeInput {ctx} of="date" value="2026-12-03" on_change={noop} /></Part
	>
	<Part {place} part="combobox" control
		><Combobox {options} value="a" on_change={noop} aria-label="Choice" /></Part
	>
	<Part {place} part="combobox-many" control>
		<Combobox multiple {options} value={['a', 'b', 'c']} on_change={noop} aria-label="Choices" />
	</Part>
	<Part {place} part="section">
		<Section title={value} hint={value} name="hostile">
			{#snippet trailing()}<Badge>{value}</Badge>{/snippet}
			{#snippet actions()}<Button>{value}</Button>{/snippet}
			{#each [2, 3] as const as count (count)}
				<Columns {count}>
					{#each [1, 2, 3] as n (n)}
						<FieldControl id="read-{count}-{n}" label={value} help={value} readonly>
							<Show {ctx} kind={text} {value} readonly />
						</FieldControl>
						<FieldControl id="edit-{count}-{n}" label={value} help={value} required dirty>
							<span data-control
								><Editor
									{ctx}
									kind={text}
									{value}
									on_change={noop}
									name="field"
									id="edit-{count}-{n}"
								/></span
							>
						</FieldControl>
						<FieldControl id="money-{count}-{n}" label={value} readonly>
							<Show {ctx} kind={{ kind: 'money', currency: 'CNY' }} value="18000" readonly />
						</FieldControl>
						<FieldControl id="enum-{count}-{n}" label={value}>
							<span data-control
								><Editor
									{ctx}
									kind={{ kind: 'enum', values: [value, 'b'] }}
									{value}
									on_change={noop}
									name="field"
									id="enum-{count}-{n}"
								/></span
							>
						</FieldControl>
					{/each}
				</Columns>
			{/each}
		</Section>
		<Section title={value} summary={value} default_open={false} name="hostile-closed">
			<FieldControl id="closed-1" label="A" readonly><span>a</span></FieldControl>
			<FieldControl id="closed-2" label="B" readonly><span>b</span></FieldControl>
		</Section>
	</Part>
{/snippet}

{#snippet body()}<p>Body</p>{/snippet}

{#each widths as width (width)}
	<div data-root={width} style="width:{width}px;margin-bottom:24px">
		<div data-in="block">{@render marks('block')}{@render blocks('block')}</div>
		<!-- a record's body and a form's sections let long words break anywhere, and everything inside inherits it -->
		<div data-in="record" style="overflow-wrap:anywhere">
			{@render marks('block')}{@render blocks('block')}
		</div>
		{#each ['inline-flex', 'min-content', 'auto-track', 'table', 'flex-row'] as const as place (place)}
			<div data-in={place} style="overflow-wrap:anywhere">{@render marks(place)}</div>
		{/each}
		<div data-in="flex-min-0" style="overflow-wrap:anywhere;display:flex">
			<div style="min-width:0;flex:1 1 0">{@render blocks('block')}</div>
			<div style="flex:none"></div>
		</div>
	</div>
{/each}
