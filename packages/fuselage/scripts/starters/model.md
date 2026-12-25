`src/data/model/<name>/+model.ts`. A model takes only the writes it declares (`delete: {}` must be declared here before any policy can grant `delete`):

```ts
import { model } from '@norbital-ai/fuselage';

export default model('<name>', {
	description: '<what one record is>', // a message key when the workspace has more than one language
	icon: 'lucide:<icon>',
	record_label: 'record.<field>', // row's own text/computed field — never a ref FK
	fields: {
		<field>: { kind: 'text' },
		<other>: { kind: 'ref', to: '<model>', inverse: '<field on it>', on_delete: 'restrict' }
	},
	queries: { default: { fields: 'all' } }, // each named read: its fields, and the joins that come with every row
	// write trees mirror queries: { fields: [...], <child_relation>: { fields: [...] } } (never nest create/update/delete inside a child relation)
	create: { fields: ['<field>', '<other>'], <lines>: { fields: ['<child_field>'] } },
	update: { fields: ['<field>', '<other>'], <lines>: { fields: ['<child_field>'] } },
	delete: {}
});
```

`seq` patterns take one `{0…}` counter and only `{yyyy}`, `{yy}`, `{mm}`. `decimal`/`money` fields write and read as exact decimal strings (`'10.00'`), never JS numbers. A required field added to a model with rows needs a data step in its generated migration, filling them.
