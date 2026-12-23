import { create_clipboard } from '@norbital-ai/ui/behaviors';
import { Effect } from 'effect';
import type { PanelActs } from './acts.svelte.ts';

/** Gives each code block of a message its copy button: Markdown renders a plain `pre`, so it is added again after each render. */
export function code_copy(acts: PanelActs, t: (key: string) => string) {
	const clipboard = create_clipboard({ text: '' });
	const copy = (button: HTMLButtonElement, code: string) =>
		Effect.gen(function* () {
			if (!(yield* Effect.promise(() => clipboard.copy(code)))) {
				acts.problem = t('The text could not be copied.');
				return;
			}
			button.textContent = t('Copied');
			yield* Effect.sleep('1500 millis');
			button.textContent = t('Copy');
		});
	return (el: HTMLElement): (() => void) => {
		const add = () => {
			for (const pre of el.querySelectorAll('pre')) {
				if (pre.querySelector('[data-copy]') !== null) continue;
				pre.classList.add('relative', 'group/code');
				const button = Object.assign(document.createElement('button'), {
					type: 'button',
					textContent: t('Copy'),
					className:
						'absolute top-1.5 right-1.5 rounded-md bg-background/80 px-1.5 py-0.5 text-xs text-muted-foreground opacity-0 transition-opacity group-hover/code:opacity-100 focus-visible:opacity-100 hover:text-foreground'
				});
				button.dataset['copy'] = '';
				button.onclick = () => acts.run(copy(button, pre.querySelector('code')?.textContent ?? ''));
				pre.append(button);
			}
		};
		add();
		let frame = 0;
		const watcher = new MutationObserver(() => {
			if (frame === 0)
				frame = requestAnimationFrame(() => {
					frame = 0;
					add();
				});
		});
		watcher.observe(el, { childList: true, subtree: true });
		return () => {
			cancelAnimationFrame(frame);
			watcher.disconnect();
		};
	};
}
