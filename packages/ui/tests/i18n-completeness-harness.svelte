<script lang="ts">
	import { UI_ZH } from '../src/i18n-zh.js';
	import { set_ui_text, ui_text } from '../src/primitives/utils.js';

	let locale = $state<'en' | 'zh'>('en');

	set_ui_text(() => (locale === 'zh' ? UI_ZH : {}));
	const t = ui_text();
</script>

<button type="button" data-locale-en onclick={() => (locale = 'en')}>en</button>
<button type="button" data-locale-zh onclick={() => (locale = 'zh')}>zh</button>
<span data-ui-cancel>{t('cancel')}</span>
<span data-ui-close>{t('close')}</span>
<span data-ui-staging>{t('envStaging')}</span>
