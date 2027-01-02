// Type corpus for the settings a page and a script hold: each is what the server decodes, so none drifts from it.
import type { InvitationInput } from '../../src/engine/identity/members.ts';
import type { SETTINGS_OPS } from '../../src/protocol/workspace-client.ts';
import type { Invitee, Settings } from '../../src/decl/workspace-client.ts';
import './registry.ts';

type Eq<A, B> = (<T>() => T extends A ? 1 : 2) extends <T>() => T extends B ? 1 : 2 ? true : false;
const is = <T extends true>(..._proof: T extends true ? [] : never): void => {};
type Decoded = typeof InvitationInput.Type;

// every setting a page has is one a script may call
is<Eq<(typeof SETTINGS_OPS)[number], keyof Settings>>();

// an invitation names all the server takes, the person's record among it
is<Eq<keyof Invitee, keyof Decoded>>();
is<Eq<Invitee['party'], Decoded['party']>>();
declare const settings: Settings;
void settings.inviteMany({
	invitations: [{ email: 'a@example.test', party: { model: 'customers', id: 'c1' } }]
});
// @ts-expect-error a record is named by its model and its id
void settings.inviteMany({ invitations: [{ email: 'a@example.test', party: { id: 'c1' } }] });

// an alert change names the alerts it changes, and no other key
void settings.set_alerts({ deployments: false, ai_spend_threshold_pct: null });
// @ts-expect-error there is no such alert
void settings.set_alerts({ weather: true });
