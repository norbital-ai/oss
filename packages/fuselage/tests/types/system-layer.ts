// Type corpus for the built-in layer (`src/system/**`): workspace code names the system models as it names its
// own, typed by their declarations; the engine's private models (sessions, challenges, config) are no model.
import type { CreateInput, UpdateInput } from '../../src/decl/ctx.ts';
import type {
	IntegrationName,
	ModelName,
	ColumnValue,
	ReadField,
	SystemName
} from '../../src/decl/names.ts';
import type { Id, Json } from '../../src/decl/values.ts';
import type { Where } from '../../src/decl/where.ts';
import './registry.ts';

type Eq<A, B> = (<T>() => T extends A ? 1 : 2) extends <T>() => T extends B ? 1 : 2 ? true : false;
const is = <T extends true>(..._proof: T extends true ? [] : never): void => {};
type Flat<T> = { [K in keyof T]: T[K] };

is<Eq<ColumnValue<'sys_user', 'kind'>, 'staff' | 'external' | 'anonymous'>>();
is<Eq<ColumnValue<'sys_user', 'email'>, string | null>>();
is<Eq<ColumnValue<'sys_user', 'team'>, Id<'sys_team'> | null>>();
is<Eq<ColumnValue<'approval_request', 'id'>, Id<'approval_request'>>>();
is<Eq<'sys_run' extends SystemName ? true : false, true>>();
is<Eq<'sys_session' extends ModelName ? true : false, false>>();
const staff: Where<'sys_user'> = { kind: { eq: 'staff' }, active: { eq: true } };
// @ts-expect-error S1 a stored user's kind is staff, external or anonymous, unlike an actor's member kind
const member: Where<'sys_user'> = { kind: { eq: 'member' } };
// a member's team is a ref to sys_team: `actor.teams` / `actor.team_tree` compare it in a list
const inTree: Where<'sys_user'> = { team: { in: { var: 'actor.team_tree' } } };
// @ts-expect-error S1 a team operand only on a team field
const notTeam: Where<'sys_user'> = { email: { in: { var: 'actor.teams' } } };
void staff;
void member;
void inTree;
void notTeam;

// an instance is created naming its definition (and its member, when personal, or its listening scope); the host's
// fence is no column of it
is<
	Eq<
		Flat<CreateInput<'sys_integration'>>,
		{
			readonly integration: IntegrationName;
			readonly name: string;
			readonly owner?: Id<'sys_user'> | null;
			readonly listen?: Json;
			readonly classifier?: Json;
			readonly notifies?: boolean;
			readonly configuration?: Json;
		}
	>
>();
is<Eq<ColumnValue<'sys_message', 'integration'>, Id<'sys_integration'> | null>>();
is<
	Eq<
		Flat<UpdateInput<'sys_integration'>>,
		{
			readonly name?: string;
			readonly active?: boolean;
			readonly listen?: Json;
			readonly classifier?: Json;
			readonly notifies?: boolean;
			readonly configuration?: Json;
			readonly import_start?: Json;
		}
	>
>();
// @ts-expect-error S2 an instance's definition never changes
const moved: UpdateInput<'sys_integration'> = { integration: 'email' };
// @ts-expect-error S3 the host's fence is never readable
const fence: ReadField<'sys_integration'> = 'epoch';
void moved;
void fence;
