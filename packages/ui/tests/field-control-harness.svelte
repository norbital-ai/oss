<script lang="ts">
	// Fields that leave the id to the kit, one per kind of input, then one whose input brings its own and one wired by hand.
	import FieldControl from '../src/form/field-control.svelte';
	import Editor from '../src/kinds/editor.svelte';
	import PhoneInput from '../src/kinds/phone-input.svelte';
	import Checkbox from '../src/primitives/checkbox/checkbox.svelte';
	import Combobox from '../src/primitives/combobox/combobox.svelte';
	import Input from '../src/primitives/input/input.svelte';
	import Textarea from '../src/primitives/textarea/textarea.svelte';
	import { bare_ctx } from './bare-ctx.ts';

	const ctx = bare_ctx();
	const none = () => {};
</script>

<FieldControl label="Name" required data-made="input"><Input /><Input /></FieldControl>
<FieldControl label="Notes" data-made="textarea"><Textarea /></FieldControl>
<FieldControl label="Active" data-made="[role=checkbox]"><Checkbox /></FieldControl>
<FieldControl label="Unit" data-made="[role=combobox]"
	><Combobox options={[]} value={null} on_change={none} /></FieldControl
>
<FieldControl label="Phone" data-made="input[type=tel]"
	><PhoneInput {ctx} value={null} on_change={none} /></FieldControl
>
<FieldControl label="Due" data-made="[data-date-input]"
	><Editor {ctx} kind={{ kind: 'date' }} name="due" value={null} on_change={none} /></FieldControl
>
<FieldControl label="Code" data-own><Input id="own" /><Input /></FieldControl>
<FieldControl id="by-hand" label="Remarks" data-given
	><Textarea id="by-hand" /><Input /></FieldControl
>
<!-- an editor that labels its own fields, unsaved: its mark takes no row -->
<FieldControl label="" dirty data-unlabelled><Input aria-label="Address" /></FieldControl>
<FieldControl label="Address" dirty data-labelled><Input /></FieldControl>
