// `@norbital-ai/ui/brand`: the product's own marks for the shell, the host and the website, never
// a workspace's. `AccretionDisc` is the agent's orb and the full-surface loading mark; `attach_dot_field` draws any
// dot-field geometry; `NorbiusStrip` is Norbius's mark in the shell's chrome. `AccessFrame` is the access pages' one look
// (Fuselage's sign-in, a host's workspace picker) over `NorbiusField`, the band at page scale, around one `AccessCard`.
// `ConceptIcon` draws each Fuselage concept's one icon; `Icon` from the root also takes it as `concept:<name>`.
export { default as AccessCard } from './access-card.svelte';
export { default as AccessFrame } from './access-frame.svelte';
export { default as AccretionDisc } from './accretion-disc.svelte';
export { default as ConceptIcon } from './concept-icon.svelte';
export { CONCEPT_ICONS, concept_of, type ConceptName } from './concept-icons.js';
export { FEATURE_COLORS, type FeatureColorKey } from './feature-colors.js';
export { default as NorbiusStrip } from './norbius-strip.svelte';
