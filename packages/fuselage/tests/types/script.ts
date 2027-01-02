// Type corpus for a script of Norbius's: a stored file it was told of stands in a call as it is written out.
import type { ScriptCtx } from '../../src/decl/code-mode.ts';
import type { Id } from '../../src/decl/values.ts';
import './registry.ts';

declare const ctx: ScriptCtx;
declare const order: Id<'orders'>;

void ctx.convert.ingest({
	id: '2df6f7ee-ee6a-7547-bdb8-9b53a28b9431',
	name: '01 RFP letter.pdf',
	mime: 'application/pdf'
});
void ctx.files.get({
	id: 'e3de2ad9-6820-635b-c392-de5c8b41bc65',
	name: 'note.jpg',
	mime: 'image/jpeg'
});
void ctx.files.image({
	id: 'e3de2ad9-6820-635b-c392-de5c8b41bc65',
	name: 'note.jpg',
	mime: 'image/jpeg'
});
// @ts-expect-error the id of another model's record is no file's
void ctx.convert.ingest({ id: order, name: 'order.pdf', mime: 'application/pdf' });
// @ts-expect-error a file is no bare id
void ctx.files.get('e3de2ad9-6820-635b-c392-de5c8b41bc65');
