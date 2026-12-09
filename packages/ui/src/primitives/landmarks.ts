import { getContext, setContext } from 'svelte';
import type { UiContext } from '../client/contract.js';

type Landmarks = UiContext['ui']['landmarks'];
const LANDMARKS = Symbol.for('norbital.ui.landmarks');
/** The page's walkthrough landmarks, set by the shell above every page for a control that takes no `ctx` (`Tabs`). */
export const provide_landmarks = (landmarks: Landmarks) => setContext(LANDMARKS, landmarks);
export const use_landmarks = () => getContext<Landmarks>(LANDMARKS);
