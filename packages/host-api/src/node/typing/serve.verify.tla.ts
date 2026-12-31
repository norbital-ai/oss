// Direct-import formal verification of production `serve.kernel.ts`: two askers, each with a folder of their own that may
// go once they are not asking, and the one service at the known socket, started from whichever of them found nobody there.
// Assumed of the socket's folder (`taken` in `serve.ts`): of several services started at once one links the known name,
// and the others end.
import { goesOn } from './serve.kernel.ts';

type Who = 'a' | 'b';
/** `dialled`: it found nobody and started its own; `asked`: its question is with whoever has the known socket. */
type Phase = 'resting' | 'dialled' | 'asked' | 'answered';

let folders: Readonly<Record<Who, boolean>> = { a: true, b: true };
/** Whose folder the service at the known socket was started from; `null`: nobody listens there. */
let known: Who | null = null;
/** Services that listen at a name of their own and have not tried for the known one yet. */
let started: ReadonlyArray<Who> = [];
let phase: Readonly<Record<Who, Phase>> = { a: 'resting', b: 'resting' };
let answeredWithoutItsFolder = false;

const serves = (from: Who): boolean =>
	goesOn({ ours: true, rooted: folders[from], idleMs: 0, idleLimitMs: 1 });
const to = (who: Who, next: Phase): void => {
	phase = { ...phase, [who]: next };
};

/** `started` in `client.ts`: someone answers, or the asker starts a service from their own folder. */
export const ask = (who: Who) => {
	if (phase[who] !== 'resting' || !folders[who]) return;
	if (known !== null) return to(who, 'asked');
	started = [...started, who];
	to(who, 'dialled');
};

/** A started service tries for the known name. */
export const take = (who: Who) => {
	if (!started.includes(who)) return;
	started = started.filter((each) => each !== who);
	if (known === null) known = who;
};

/** The asker's wait for someone at the known socket ends: whoever took it, their question goes there. */
export const reach = (who: Who) => {
	if (phase[who] !== 'dialled' || known === null) return;
	to(who, 'asked');
};

/** The question arrives. A service that does not go on ends instead, and the asker asks again. */
export const arrive = (who: Who) => {
	if (phase[who] !== 'asked') return;
	if (known === null) return to(who, 'resting');
	if (!serves(known)) {
		known = null;
		return to(who, 'resting');
	}
	if (!folders[known]) answeredWithoutItsFolder = true;
	to(who, 'answered');
};

/** The service's own look, every few seconds. */
export const look = () => {
	if (known !== null && !serves(known)) known = null;
};

/** A check that copied a workspace ends and takes its copy away: never while it is still asking. */
export const remove = (who: Who) => {
	if (phase[who] !== 'resting' && phase[who] !== 'answered') return;
	folders = { ...folders, [who]: false };
};

/** Whoever is answered is answered by a service that still has the folder it was started from. */
export const nobodyIsAnsweredFromAFolderThatIsGone = () => !answeredWithoutItsFolder;
