// Statement cases of `settings.sql.ts`: each settings and spending statement, described against the reference schema.
import { SYSTEM_AGENTS, TRANSLATION_USD } from '../../protocol/shell-schemas.ts';
import {
	agentSettingsSql,
	recordSpendSql,
	recordTranslationSql,
	saveAgentSettingsSql,
	spentSql,
	tasksSpentSql,
	translationSpentSql
} from './settings.sql.ts';

const MEMBER = '0192e5b0-0000-7000-8000-000000000001';
const TASK = '0192e5b0-0000-7000-8000-000000000002';

export const cases = () => [
	{ name: 'the settings read', statement: agentSettingsSql() },
	{
		name: 'the settings saved',
		statement: saveAgentSettingsSql({
			monthly: null,
			member: null,
			translation: TRANSLATION_USD,
			policies: {},
			models: [],
			system1: null,
			system2: null,
			system: SYSTEM_AGENTS
		})
	},
	{ name: 'spend recorded', statement: recordSpendSql(0.5, MEMBER) },
	{ name: 'translation recorded', statement: recordTranslationSql(0.5) },
	{ name: "this month's translation", statement: translationSpentSql() },
	{ name: "this month's spend", statement: spentSql(MEMBER) },
	{ name: "a task's spend", statement: tasksSpentSql(TASK) }
];
