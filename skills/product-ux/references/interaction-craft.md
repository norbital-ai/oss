# Interaction craft and UI audit standard

Generic craft rules for motion, interruptibility, gestures, rendering performance, layout stability, mobile-native behavior and worst-case data resilience. Apply these when authoring or auditing `@norbital-ai/ui`, `@norbital-ai/fuselage`, host shells and workspace pages. Fix repeated defects in the owning shared primitive first, not at individual call sites.

## 1. Motion restraint and frequency gate

Judge every animation by how often a person sees it before choosing a curve or duration. When unsure whether motion helps, delete it.

| Frequency | Decision |
| --- | --- |
| 100+ times/day or keyboard-initiated (command palette/Find, shortcuts, focus jumps, arrow navigation, tab switches, in-app route hops) | None of your own: any added duration reads as latency. Top-level app switches cut immediately (`0ms`); sibling sub-pages and tabs enter with a crisp `100ms` directional micro-slide (`±10px` ease-out, immediate unmount of the old view, zero ghosting). |
| Tens of times/day (hover fills, list row highlights, frequent toggles, warm toolbar tooltips) | Remove or cap to a near-imperceptible tonal/opacity shift (≤150ms); never hover scale, lift or shadow growth; skip delay and motion once one tooltip in a group is open. |
| Occasional (dialogs, sheets, drawers, popovers, dropdowns, toasts, disclosures) | Crisp standard transition inside the kit's motion budget. |
| Rare or first-time (onboarding, milestone completion, empty-state illustration) | Subtle emphasis allowed; never block input while playing. |

- **Named purpose required:** every animation must serve one job — feedback, spatial consistency, state indication or preventing a jarring change. Decoration on functional data (charts redrawing on refresh, counters counting up on load, table rows fading in on every query, infinite pulse/shimmer on idle chrome) is a defect.
- **Duration budgets:** button press feedback `100–160ms` (`--motion-fast: 120ms`); tooltips and small popovers `125–200ms` (`--motion-base: 180ms`); dropdowns, selects and disclosures `150–250ms`; edge-attached sheets, dialogs and drawers `200–300ms` (`--motion-slow: 260ms`; full-screen edge drawers up to `400ms` max only with steep ease-out); toasts `250–400ms`. Never exceed `300ms` on ordinary UI controls.
- **Safe removal:** when deleting an animation, delete its hidden start state (`opacity: 0`), `animationend`/`transitionend` listeners, duration-matched timers and post-motion focus delays together so elements never stay invisible or stall.

## 2. Easing, physicality, origin and choreography

- **Easing by motion kind:** entering or exiting → strong `ease-out` (`var(--ease-out)` or `cubic-bezier(0.23, 1, 0.32, 1)`); on-screen movement/morph → `ease-in-out` (`cubic-bezier(0.77, 0, 0.175, 1)`); hover/color change → `ease`; continuous progress or hold-to-confirm → `linear`; edge-attached sheets/disclosures → critically damped spring (`var(--ease-spring-snappy)`, zero overshoot so docked edges never detach). **Never use `ease-in` on UI** — starting slow delays the exact moment the person is watching.
- **Never animate from `scale(0)`:** nothing in the physical world appears from nothing. Start and end scaled overlays near full size (`scale(0.95)`–`scale(0.97)` paired with `opacity: 0`).
- **Origin-aware anchored overlays:** popovers, dropdowns, menus and tooltips set `transform-origin` toward their trigger side (`origin-top`, `origin-bottom`, side-aware origin or `var(--transform-origin)`), never default center. Centered modals are exempt and keep center origin.
- **Symmetric spatial paths:** drawers, sheets and toasts exit along the same edge they entered so swipe/dismiss feels natural without instruction.
- **Asymmetric enter/exit timing:** deliberate user actions (hold-to-confirm fill: linear time) move at an honest pace; system cancel, release and exit snap back faster (`exit ≤ enter`, e.g., release `160–200ms` ease-out).
- **Choreography restraint:** at most one entrance per container — when a panel, sheet or popover opens, its content is already there; never animate a container and stagger its children. Never stagger high-frequency menus, command results or daily lists. Where a rare group entrance earns a stagger, keep delays short and non-uniform (`30–80ms` steps, total `≤300ms`), cap after the first few items and never block clicks. Exits are simultaneous and shorter than entrances.
- **Reduced motion (`prefers-reduced-motion: reduce`):** remove translation, scale, spring overshoot, parallax and choreography delays while preserving clear non-vestibular state feedback (instant swap or short opacity/color change). Respect `prefers-reduced-transparency` and `prefers-contrast` whenever translucency is used.

## 3. Interruptibility and direct-manipulation gestures

- **Always animate from the current on-screen state:** rapidly triggered or reversible UI (toasts, toggles, menus, popovers, drawers, accordions, tabs) must use interruptible CSS transitions (with `@starting-style` or state attributes) or velocity-preserving springs — never `@keyframes` that restart from zero on re-trigger. Reserve `@keyframes` for non-reversible loops (spinners, marquees) or one-shot motion.
- **State changes on input, never after motion:** never add `isAnimating` guards, disabled triggers during transitions, or queued clicks. Apply `pointer-events: none` to closing overlays and backdrops immediately on exit so underlying controls remain clickable. Cancel pending timers and guard stale unmount callbacks whenever state flips back.
- **Respond on press, not release:** give pressable controls immediate `:active` / `pointerdown` feedback (`100–160ms` ease-out tonal shift or subtle press scale `0.97` where sanctioned) rather than waiting for `click`.
- **Two-phase gestures (track vs release):**
  - **Track phase (pointer down):** track 1:1 with the pointer with zero CSS transition or spring lag (disable transitions while dragging, e.g. `data-swiping`). Capture the pointer (`setPointerCapture`), preserve the initial grab offset, ignore secondary touch pointers once a drag begins, and apply progressive rubber-band resistance past boundaries (`rubber_band`) instead of hard stops.
  - **Release phase (pointer up):** decide commit or dismiss on **distance OR velocity** (a fast flick dismisses even over a short distance; use `create_velocity_tracker` and `nearest_snap_point`). Hand off release velocity into spring settle (`step_spring`). Allow subtle overshoot only after physical drag momentum; button-triggered close gets zero bounce. Derive linked visuals (backdrop opacity, scale) from drag progress rather than separate timers so mid-flight reversal stays locked in sync.

## 4. Rendering and animation performance

- **Compositor-only properties by default:** animate `transform` and `opacity` only. Never animate layout properties (`width`, `height`, `top`, `left`, `right`, `bottom`, `margin`, `padding`, `border-width`) or paint-heavy properties (`box-shadow` every frame). Documented exceptions: `clip-path` reveals and measured-height disclosures/accordions (`disclosure_slide` or `interpolate-size: allow-keywords` on `<details>`).
- **Never `transition: all` (`transition-all`):** always list exact properties (`transition-colors`, `transition-opacity`, `transition-transform`). `all` silently animates unintended geometry changes off-GPU.
- **No per-frame inherited CSS variables or reactive state churn:** updating a CSS custom property on a parent during drag or scroll triggers style recalculation across every descendant; write `transform` directly on the moving element and avoid per-frame reactive state re-renders inside `pointermove`, `scroll` or `requestAnimationFrame` loops.
- **Off-main-thread under load:** use CSS transitions/animations or WAAPI (not `requestAnimationFrame` JS loops) for motion that plays during navigation, hydration or data fetching.
- **Clocks and formatters:** a value following a minute clock recomputes every tick; derive row projections from the day clock and read the fine clock only where time shows (`check/minute-clock`). Build `Intl` formatters once per locale and options, never per call, row or render (`check/intl-per-call`).
- **Blur and `will-change` discipline:** avoid `filter: blur()` in enter/exit keyframes (it forces main-thread repaints, especially in Safari) and keep any intentional transition blur tiny (`≤8px`, never `>20px`). Add `will-change: transform` only on the specific animating element after observing a 1px layer-handoff shift or measured frame drop, never broadly.

## 5. Layout stability (zero CLS on load and interaction)

Fix the cause by making final geometry known before late content arrives. Never mask a shift by fading, hiding or delaying content.

- **Buttons whose label or icon changes:** buttons that swap copy (`Save` → `Saving…`, `Copy` → `Copied!`) or show a loading spinner must keep stable width — stack labels in one grid cell with inactive copies `visibility: hidden`, or keep the label `visibility: hidden` beneath an overlaid spinner.
- **Hover, focus and active chrome:** never introduce a `1–2px` border or heavier font weight only on hover/active/selection; keep a transparent border at rest (or use `outline`/`box-shadow`) and reserve bold width when switching weights on inline tabs or links.
- **Numbers, timers and live counters:** apply `tabular-nums` on every updating number, price, duration, timer, counter and numeric table column; reserve `min-width` in `ch` or right-align growing counters (`9` → `10`) so neighbours stay still.
- **Skeleton and media parity:** skeletons must match real `line-height`, padding, borders, gaps and typical row/line count (prefer loading state inside the real component layout). The kit's own appear only once a read has taken a moment and fade over the content that replaces them; one you draw takes `skeleton-in` and `out:dissolve` (`@norbital-ai/ui/behaviors`) in a `relative` parent. Reserve explicit dimensions or `aspect-ratio` on every image/avatar/video/chart wrapper before bytes load (`<Image>`, fixed avatar box).
- **Async refresh and scroll stability:** keep previous rows visible during filter, sort or page refresh with a quiet pending indicator rather than collapsing to a spinner and re-expanding. Never inject late banners, notices or inline validation errors into layout flow above controls — overlay them (toast/validation slot) or reserve their space up front. When prepending older items (chat/logs), preserve scroll offset (`scrollHeight` delta).
- **Viewport and scrollbar stability:** never use `100vw` (includes classic scrollbar width and causes horizontal shift — use `100%`). Use `100dvh` for interactive app shells and overlays that track browser chrome/keyboard; use `100svh` for static hero sections so scrolling never resizes them; never use legacy `100vh` / `h-screen`. Verify scroll-lock (`lock_scroll`) does not shift the page when dialogs open under always-visible scrollbars.

## 6. Mobile-native platform rules

- **Capability queries over device sniffing:** gate hover-only styles and hover animations behind `@media (hover: hover) and (pointer: fine)` (or Tailwind v4's hover-capable variant) so touch taps never stick in `:hover`, while hybrid devices (iPad + trackpad, touch laptop) work seamlessly. Never branch on user-agent strings or viewport width to guess touch capability.
- **Eliminate web tells:** set `-webkit-tap-highlight-color: transparent` paired with intentional `:active` press feedback, `touch-action: manipulation` on interactive controls to kill the 300ms double-tap zoom delay without breaking pinch zoom, and `-webkit-text-size-adjust: 100%` to prevent landscape text inflation.
- **Never disable pinch zoom:** `user-scalable=no` and `maximum-scale=1` are accessibility failures. Prevent iOS focus zoom by keeping editable input font size `≥16px` (`1rem`) on `@media (pointer: coarse)`, and declare semantic virtual-keyboard attributes (`inputmode="numeric"` for codes, `inputmode="decimal"` for amounts, `type="email"` / `type="tel"`, `autocapitalize="none"` and `autocorrect="off"` on codes/usernames, `enterkeyhint="search"|"send"|"done"`).
- **Touch selection and gesture axes:** set `user-select: none` and `-webkit-touch-callout: none` on interactive chrome, buttons, tabs, chips and drag handles only — never on `body` or readable content users copy. Declare explicit `touch-action` on custom gesture surfaces (`pan-y` for horizontal swipes, `pan-x` for vertical sheet handles, `none` only on full 2D drag/canvas surfaces). Use `overscroll-behavior: contain` on inner scrollable sheets/sidebars/chat panes and `overscroll-behavior: none` on standalone app shells; never use non-passive `touchmove` `preventDefault()` hacks.
- **Safe areas and status bar:** pair `viewport-fit=cover` (and `interactive-widget=resizes-content` where supported) with `env(safe-area-inset-*, 0px)` on fixed headers, bottom bars, toasts and sheets. Provide light and dark `theme-color` meta tags matching the top chrome surface and keep them in sync when the user toggles themes.

## 7. Worst-case data and overflow resilience

Test every surface with realistic adversarial data, not friendly demo fixtures: long hyphenated names with diacritics, Vietnamese tall marks, CJK, RTL (`dir="rtl"`), single-letter names, emoji/ZWJ sequences, unbreakable emails/URLs/UUIDs/filenames, missing optional fields, counts `0` / `1` / `1,284` / `1,000,000`, negative or out-of-range percentages (`-3%`, `142%`), raw HTML/markdown characters, broken or extreme-aspect-ratio images, `0` / `1` / page-size / `1,000+` rows, `320px` width, `2560px` width, `200%` browser zoom, dark mode and touch-only input.

- **Flex and grid safety:** put `flex-shrink: 0` (`shrink-0`) on avatars, icons, badges, status dots and trailing actions; put `min-width: 0` (`min-w-0` / `minmax(0, 1fr)`) on text columns so long values wrap or truncate instead of pushing trailing menus off-screen. Never fix button widths — translations expand ~30%.
- **Per-field overflow strategy (choose per field, never globally):**
  - **Wrap** primary identifying text in detail views (names, titles); switch flex rows from `items-center` to `items-start` when sibling text can wrap across lines.
  - **Truncate at end** one-line chrome and secondary metadata (chips, tabs, table cells, descriptions) with the full value exposed via `title`, tooltip or detail view.
  - **Truncate in middle** when strings differ at the suffix (filenames with version/extension, hashes, paths, shared-domain emails).
  - **Clamp** (`line-clamp-2`/`3`) multi-line previews for predictable card heights; keep enough `line-height` so diacritics and tall scripts never clip under `overflow: hidden`.
  - **Never truncate** numbers, monetary amounts, dates or compared values.
  - **Word breaking:** use `overflow-wrap: break-word` (never `word-break: break-all`, and never `overflow-wrap: anywhere` inside shrink-to-fit boxes like table cells or `inline-flex` fields, which collapses them to one character per line).
- **Formatting and fallbacks:** derive avatar initials from grapheme clusters (`Intl.Segmenter`) skipping name suffixes rather than naive `.charAt(0)` or `.split(' ')`; guard missing/404 images with `object-fit: cover` and initials/icon fallback; use `Intl.PluralRules` / distinct singular-plural copy (never `"1 items"`); use `Intl.NumberFormat` / `Intl.DateTimeFormat` and guard `null`/`NaN`; omit orphaned dashes or separators when optional fields are absent; paginate or virtualize unpaginated lists above a few hundred rows.

## 8. Systematic audit protocol

Run this sweep when auditing shared primitives (`@norbital-ai/ui`, `@norbital-ai/fuselage`), host shells or workspace screens:

1. **Inventory surfaces and motion tokens:** list CSS tokens, keyframes, transition/animation classes, gesture handlers, overlays, viewport/meta tags and data-dense lists/forms. Note frequency tier (100+/day vs tens/day vs occasional vs rare) for every animated surface.
2. **Static sweeps (high-signal triggers):**
   - **Motion and performance:** `transition-all` / `transition:\s*all`, `ease-in\b` (excluding `ease-in-out`), `scale-0` / `scale\(0\)`, `duration-(300|500|700|1000)` on non-modal UI, `@keyframes` / `animate-in` / `animate-out` on rapidly toggled or keyboard-triggered surfaces, `setProperty\('--` inside pointer/drag/scroll handlers, animated `width`/`height`/`top`/`left`/`margin`/`padding`/`box-shadow`/`filter:\s*blur`, unused `@keyframes`.
   - **Interruptibility:** `isAnimating` / `animating` input guards, missing `pointer-events-none` on exiting overlays, uncancelled `setTimeout` paired with transitions.
   - **Layout stability:** `h-screen` / `100vh` / `100vw`, hover/active border-width or font-weight changes, dynamic button labels or inline spinners without width reservation, missing `tabular-nums` on live counts/amounts/timers, raw `<img>` without dimensions or `<Image>`, late in-flow notices.
   - **Mobile-native:** `user-scalable=no` / `maximum-scale=1`, ungated `:hover` transforms/reveals in raw CSS, `user-select: none` on content containers, missing `touch-action` on drag handles or swipe tracks, inputs missing `inputmode`/`type`/`enterkeyhint`, missing `viewport-fit=cover` or dual `theme-color`.
   - **Load cost:** page reads with `limit` ≥ 1000 or none, lists reading a wide model whole, read → read chains, relation columns whose labels the query does not join, statically imported drawers/sheets/dialogs, minute clocks in row projections, `new Intl.*` in functions or markup (`fuselage check` notes each as advice).
   - **Worst-case data:** avatars/icons/trailing actions missing `shrink-0`, flex/grid text columns missing `min-w-0`, fixed button widths (`w-[...]`), `word-break: break-all` or `overflow-wrap: anywhere` on shrink-to-fit boxes, naive initials (`[0]`, `charAt(0)`), hardcoded English plurals (`${n} items`), unguarded raw floats or missing fallbacks.
3. **Vet before editing:** verify every hit at its `file:line`. Reject settled design decisions (for example, centered origin on modals, intentional measured-height accordions, `overflow-wrap: break-word` over `anywhere`, hairline borders over shadows).
4. **Prioritize and fix at source:** rank findings by severity (**Broken / Mis-tap** > **Feel-breaking / Jank** > **Ugly / Polish** > **Fragile**) and fix shared primitives in `@norbital-ai/ui` / `@norbital-ai/fuselage` before touching individual workspace call sites.
5. **Report cleanly:** present findings in one concise Before / After / Why table citing `file:line`, followed by verified checks (build, lint, tests, browser checks) and any items that still require real-device verification (sticky hover, tap latency, iOS keyboard, 120Hz gesture feel).
