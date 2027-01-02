// Exhaustive formal verification of colocated UI kernel specifications (`src/**/*.verify.tla.ts`).
import { describePlatformTlaSpecs } from '../../fuselage-cli/src/verify/index.ts';

describePlatformTlaSpecs({
	label: 'UI',
	testFileUrl: import.meta.url,
	minSpecs: 17
});
