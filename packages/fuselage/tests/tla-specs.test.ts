// Exhaustive formal verification of colocated Fuselage kernel specifications (`src/**/*.verify.tla.ts`).
import { describePlatformTlaSpecs } from '../../fuselage-cli/src/verify/index.ts';

describePlatformTlaSpecs({
	label: 'Fuselage',
	testFileUrl: import.meta.url,
	minSpecs: 20,
	specTimeoutMs: 30_000,
	caseTimeoutMs: 45_000
});
