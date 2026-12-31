// Statement cases of `index.sql.ts`.
import { foreignRelationSql } from './index.sql.ts';

export const cases = () => [
	{ name: 'a relation of another database', statement: foreignRelationSql() }
];
