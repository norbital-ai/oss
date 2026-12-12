import { commands } from 'vitest/browser';

declare module 'vitest/browser' {
	interface BrowserCommands {
		guardBrowser(): Promise<void>;
	}
}

await commands.guardBrowser();
