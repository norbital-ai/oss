<script lang="ts">
	import { set_ui_text, type UiContext } from '@norbital-ai/ui';
	import { LogViewer, type LogViewerProps } from '@norbital-ai/ui/logs';
	import { ui_text_with_overrides } from '../../src/shell/i18n.ts';

	let {
		locale = 'en',
		props
	}: {
		locale?: string;
		props: LogViewerProps;
	} = $props();

	set_ui_text(() => ui_text_with_overrides(locale, {}));
</script>

<div class="flex h-[560px] w-full flex-col p-2">
	<LogViewer {...props} />
</div>
