import assert from 'node:assert/strict';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, it } from 'vitest';
import { parseChangelogEntry, readChangelog } from '../lib/changelog.ts';

const repositoryRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');

describe('changelog', () => {
	it('reads the breaking flag and the notes', () => {
		assert.deepEqual(parseChangelogEntry('1.2.3', '---\nbreaking: true\n---\n\n- Renamed x.\n'), {
			version: '1.2.3',
			breaking: true,
			notes: '- Renamed x.'
		});
	});
	it('refuses an entry without its header or without notes', () => {
		assert.throws(() => parseChangelogEntry('1.2.3', '- Renamed x.\n'));
		assert.throws(() => parseChangelogEntry('1.2.3', '---\nbreaking: false\n---\n\n'));
	});
	it('reads every committed entry, oldest release first, by number', () => {
		const versions = readChangelog(repositoryRoot).map((entry) => entry.version);
		assert.ok(versions.length > 0);
		assert.deepEqual(
			versions,
			versions.toSorted((left, right) => left.localeCompare(right, undefined, { numeric: true }))
		);
	});
});
