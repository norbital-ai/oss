// Exhaustive formal verification of colocated store kernel specifications (`src/**/*.verify.tla.ts`).
import { describePlatformTlaSpecs } from '../../fuselage-cli/src/verify/index.ts';

describePlatformTlaSpecs({
	label: 'Store',
	testFileUrl: import.meta.url,
	minSpecs: 19
});
