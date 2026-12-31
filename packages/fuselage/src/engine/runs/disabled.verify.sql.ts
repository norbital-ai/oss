// Statement cases of `disabled.sql.ts`, described against the reference schema.
import { disabledSql } from './disabled.sql.ts';

export const cases = () => [{ name: 'the automations turned off', statement: disabledSql() }];
