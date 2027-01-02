// Exhaustive formal verification of colocated app-shell kernel specifications (`src/**/*.verify.tla.ts`).
import { describePlatformTlaSpecs } from '../../fuselage-cli/src/verify/index.ts';

describePlatformTlaSpecs({
	label: 'App-Shell',
	testFileUrl: import.meta.url,
	minSpecs: 2
});
