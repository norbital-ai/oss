// Direct-import formal verification of production `uploads.kernel.ts`, its answers one by one.
// Everything that can befall a file's upload, put to each state it can be in, beside the whole answer written here.
import { uploadAfter, type Upload, type UploadEvent } from './uploads.kernel.ts';

const STATES: readonly Upload[] = ['unasked', 'going', 'stored', 'failed'];
/** What `unasked`, `going`, `stored` and `failed` come to. */
const DUE: Readonly<Record<UploadEvent, string>> = {
	// it goes up once; attached again after it failed, it is tried again
	attached: 'going, going, stored, going',
	// a send waits for what is known, a failure too: it has yet to be told
	sent: 'going, going, stored, failed',
	arrived: 'stored, stored, stored, stored',
	failed: 'failed, failed, failed, failed',
	refused: 'unasked, going, stored, unasked'
};

let event: UploadEvent = 'attached';

export function befalls(next: UploadEvent) {
	event = next;
}

export function everyAnswerIsTheOneDue() {
	return STATES.map((upload) => uploadAfter(upload, event)).join(', ') === DUE[event];
}
