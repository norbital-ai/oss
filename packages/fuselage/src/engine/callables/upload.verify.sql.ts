// Statement cases of `upload.sql.ts`, described against the reference schema.
import { uploadSql } from './upload.sql.ts';

const NOW = '2026-09-25T10:00:00.000Z';
const upload = {
	key: 'k',
	digest: 'd',
	now: NOW,
	file: {
		id: '0192e5b0-0000-7000-8000-000000000001',
		name: 'a.pdf',
		mime: 'application/pdf',
		size: 1,
		key: 'b',
		sha256: 's',
		field: 'orders.scan'
	},
	by: 'u1',
	charges: []
};

export const cases = () => [
	{ name: 'an upload', statement: uploadSql(upload) },
	{
		name: 'a charged upload',
		statement: uploadSql({
			...upload,
			charges: [{ rule: 'upload', bucket: 'member:u1', limit: 30, windowStart: NOW }]
		})
	}
];
