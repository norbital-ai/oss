// Whose browser a call drives (`BrowserPort`'s profiles): a run's, or a person's.
import { BROWSER_RUN_PROFILE, person_browser_profile } from '@norbital-ai/host-api';
import type { Authority, EngineActor } from '../contracts.ts';

/** An automation's browser identity: stable per automation (its sealed sign-ins), one tab per run. */
export const automationBrowserProfile = (automation: string, run: string): string =>
	`${BROWSER_RUN_PROFILE}${automation}\u0000${run}`;

/** One browser identity per person, each conversation in its own tab of it, and one per system agent's task; none for an envoy's sender. */
export const browserProfile = (actor: EngineActor, conversation: string): string | undefined => {
	switch (actor.kind) {
		case 'member':
			return person_browser_profile(actor.id, conversation);
		case 'system':
			return `${BROWSER_RUN_PROFILE}${conversation}`;
		default:
			return undefined;
	}
};

/** Whether a person may sign in to sites by hand for Norbius to use: the workspace's own staff whose policies give the browser, as themselves. */
export const signsIn = (a: Authority): boolean =>
	a.actor.kind === 'member' &&
	!a.actor.external &&
	a.preview === undefined &&
	a.agent === undefined &&
	a.render !== true &&
	(a.admin || a.capabilities.tools.includes('browser'));
