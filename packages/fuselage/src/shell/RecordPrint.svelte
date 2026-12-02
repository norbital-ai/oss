<!--
	The print route (`?record=<model>/<id>&print`) the host's browser renders for `ctx.convert.record`: the record's own
	view (`RecordShell`: its `+representation.svelte`, else the generated view) alone, without app chrome or the footer's
	controls, laid out for paper. Once the view is shown and nothing in it is busy (`aria-busy`) for two frames and the
	fonts have loaded, `<html data-fuselage-print="ready">` tells the host to print.
-->
<script lang="ts">
	import { RecordShell, type UiContext } from '@norbital-ai/ui';

	let { ctx, model, id }: { ctx: UiContext; model: string; id: string } = $props();

	const settle = (root: HTMLElement) => {
		let frame = 0;
		let token = 0;
		const check = () => {
			cancelAnimationFrame(frame);
			const gen = ++token;
			frame = requestAnimationFrame(() => {
				frame = requestAnimationFrame(() => {
					if (gen !== token) return;
					if (root.querySelector('[data-view=record]') === null) return;
					if (root.querySelector('[aria-busy="true"]') !== null) return;
					void document.fonts.ready.then(() => {
						if (gen !== token) return;
						if (root.querySelector('[data-view=record]') === null) return;
						if (root.querySelector('[aria-busy="true"]') !== null) return;
						document.documentElement.dataset['fuselagePrint'] = 'ready';
					});
				});
			});
		};
		const observer = new MutationObserver(check);
		observer.observe(root, {
			subtree: true,
			childList: true,
			attributes: true,
			attributeFilter: ['aria-busy']
		});
		check();
		return () => {
			++token;
			observer.disconnect();
			cancelAnimationFrame(frame);
			delete document.documentElement.dataset['fuselagePrint'];
		};
	};
</script>

<div class="fuselage-print" data-fuselage-print-root {@attach settle}>
	<RecordShell {ctx} of={model} {id} />
</div>

<style>
	/* paper has no scroll port: every bounded region grows to its content, and the footer's controls stay on screen */
	.fuselage-print :global([data-view='record']),
	.fuselage-print :global([data-record-main]) {
		height: auto !important;
		max-height: none !important;
		overflow: visible !important;
	}
	.fuselage-print :global([data-record-foot]),
	.fuselage-print :global([data-record-tools]) {
		display: none;
	}
	/* Paper uses narrower field tracks; screen-sized cards waste a page and split the attachment table. */
	.fuselage-print :global([data-layout='grid']:has(> [data-field])) {
		grid-template-columns: repeat(auto-fit, minmax(min(100%, 11rem), 1fr)) !important;
	}
	@media print {
		/* Print on white paper rather than the warm-sand screen canvas while keeping `printBackground: true` for charts and badges. */
		:global(html),
		:global(body) {
			--background: #ffffff;
			--surface-canvas: #ffffff;
			background: #ffffff !important;
		}
		.fuselage-print :global([data-field]),
		.fuselage-print :global([data-view='chart']),
		.fuselage-print :global(tr) {
			break-inside: avoid;
		}
		.fuselage-print :global(thead),
		.fuselage-print :global(th),
		.fuselage-print :global(td) {
			position: static !important;
		}
		.fuselage-print :global(*:not(.sr-only)) {
			overflow: visible !important;
			max-height: none !important;
		}
	}
</style>
