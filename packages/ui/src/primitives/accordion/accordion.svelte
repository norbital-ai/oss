<script lang="ts">
	import { untrack, type Snippet } from 'svelte';
	import type { HTMLAttributes } from 'svelte/elements';
	import { create_accordion } from '../../behaviors/index.js';
	import type { WithElementRef } from '../utils.js';
	import { set_accordion_root } from './context.js';

	type SingleProps = {
		/** Single-section mode (at most one item open at a time). */
		type: 'single';
		/** Currently open item key; bindable. */
		value?: string;
		/** Called when the open item key changes. */
		on_value_change?: (value: string) => void;
	};
	type MultipleProps = {
		/** Multi-section mode (any number of items open concurrently). */
		type: 'multiple';
		/** Currently open item keys; bindable. */
		value?: string[];
		/** Called when the open item keys change. */
		on_value_change?: (value: string[]) => void;
	};

	let {
		ref = $bindable(null),
		value = $bindable(),
		disabled = false,
		children,
		onkeydown,
		...modeAndRest
	}: WithElementRef<HTMLAttributes<HTMLDivElement>, HTMLDivElement> &
		(SingleProps | MultipleProps) & {
			/** Disables every item in the accordion. */
			disabled?: boolean;
			/** Accordion items. */
			children?: Snippet;
		} = $props();

	let registeredItems = $state<readonly string[]>([]);
	const itemDisabled = new Map<string, () => boolean>();

	const accordion = create_accordion({
		items: () => registeredItems,
		mode: untrack(() => modeAndRest.type),
		open: () =>
			modeAndRest.type === 'multiple'
				? Array.isArray(value)
					? value
					: []
				: typeof value === 'string' && value !== ''
					? [value]
					: [],
		on_change: (next) => {
			if (modeAndRest.type === 'multiple') {
				const list = [...next];
				value = list;
				modeAndRest.on_value_change?.(list);
			} else {
				const single = next[0] ?? '';
				value = single;
				modeAndRest.on_value_change?.(single);
			}
		},
		disabled: (key) => disabled || (itemDisabled.get(key)?.() ?? false)
	});

	const restProps = $derived.by(() => {
		const { type: _type, on_value_change: _cb, ...rest } = modeAndRest;
		return rest;
	});

	set_accordion_root({
		is_open: accordion.is_open,
		toggle: accordion.toggle,
		get disabled() {
			return disabled;
		},
		register_item(key, isOff) {
			itemDisabled.set(key, isOff);
			untrack(() => {
				if (!registeredItems.includes(key)) registeredItems = [...registeredItems, key];
			});
			return () => {
				itemDisabled.delete(key);
				untrack(() => {
					registeredItems = registeredItems.filter((k) => k !== key);
				});
			};
		},
		trigger_attachment: (key) => accordion.item(key),
		trigger_id: (key) => accordion.trigger_attrs(key).id,
		content_id: (key) => accordion.content_attrs(key).id,
		on_trigger_focus: (key) => accordion.trigger_attrs(key).onfocus()
	});
</script>

<div
	bind:this={ref}
	data-slot="accordion"
	data-orientation="vertical"
	{...restProps}
	onkeydown={(e) => {
		onkeydown?.(e);
		if (
			!e.defaultPrevented &&
			e.target instanceof Element &&
			e.target.closest('[data-slot="accordion-trigger"]') !== null
		) {
			accordion.root_attrs().onkeydown(e);
		}
	}}
>
	{@render children?.()}
</div>
