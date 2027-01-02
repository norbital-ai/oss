// Pure zero-dependency kernel of the composer's uploads (`uploads.ts` and `uploads*.verify.tla.ts`): when an attached file
// goes up. A file goes up as it is attached, and a send waits for its answer.

/** What is known of a file's upload. `unasked`: nobody asked for it, or it failed and a send has told why. */
export type Upload = 'unasked' | 'going' | 'stored' | 'failed';
export type UploadEvent =
	| 'attached'
	/** A send has come to it. */
	| 'sent'
	| 'arrived'
	| 'failed'
	/** A send it was part of stopped at a file that had failed, this one or another. */
	| 'refused';

/** The upload after `event`; it goes up where it comes to be `going`. */
export const uploadAfter = (upload: Upload, event: UploadEvent): Upload => {
	switch (event) {
		case 'attached':
			return upload === 'failed' ? 'going' : uploadAfter(upload, 'sent');
		case 'sent':
			return upload === 'unasked' ? 'going' : upload;
		case 'arrived':
			return 'stored';
		case 'failed':
			return 'failed';
		case 'refused':
			return upload === 'failed' ? 'unasked' : upload;
	}
};
