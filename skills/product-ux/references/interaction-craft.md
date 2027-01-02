# Interaction craft

For custom widgets, and for judging any screen. The kit already meets these rules: compose it first.

## Motion

1. Judge motion by how often a person sees it, and delete it when in doubt.
   - Keyboard actions, arrow navigation, tab switches and anything done 100 times a day: none of your own.
   - Hover fills, row highlights and frequent toggles: a change of tone or opacity of at most 150 ms, never scale, lift or shadow.
   - Dialogs, sheets, popovers, menus and toasts: the kit's transition.
   - First-time and milestone moments: subtle emphasis that never blocks input.
2. Give every animation one job: feedback, spatial continuity, a state, or softening a jump. Never animate functional data on load or refresh.
3. Stay within 100–160 ms for a press or active indicator glide, 125–200 ms for a tooltip, popover or auto-height change, 150–250 ms for a menu, disclosure, route push/pop or full-screen record morph, and 200–300 ms for a sheet or dialog. Compose the kit's built-in snappy motion primitives (`<AutoHeight>`, `<Surface auto_height>`, `<Carousel>`, `<Sheet>`, `<Tabs>`, `<SegmentedControl>`, `bind_auto_height`, `bind_active_indicator`) instead of hand-rolling CSS transitions.
4. Ease out on entering and leaving, ease in and out for movement on screen, linear for continuous progress. Never `ease-in`.
5. Start and end an overlay near full size with opacity, never at `scale(0)`. Grow it from its trigger's side; a modal keeps its centre. Leave along the edge it entered by, at least as fast.
6. Animate one thing for each container. Its content is there when it opens. Stagger only a rare group entrance, 300 ms in all.
7. Under `prefers-reduced-motion` drop movement, scale and delay, and keep an instant or opacity change.
8. When removing an animation, remove its hidden start state, listeners and timers with it.

## Interruption and gestures

1. Animate from the current state on screen: transitions or springs, never keyframes that restart. Change state on input, never after motion: no guard, disabled trigger or queued click while something moves.
2. Apply `pointer-events: none` to a closing overlay at once, and cancel its timers when the state flips back.
3. Respond on press, not on release.
4. While a pointer drags, follow it one to one without a transition. Capture the pointer, keep the grab offset, ignore a second touch, and resist softly past the edge.
5. On release decide by distance or velocity, and hand the velocity to the settle. Derive backdrop and scale from the drag's progress.
6. Keep a click apart from the end of a drag.

## Rendering

1. Animate `transform` and `opacity` only. Measured-height disclosures and `clip-path` reveals are the exceptions.
2. List the exact properties, never `transition-all`.
3. In a pointer, scroll or frame handler write to the moving element alone: no reactive state, and no custom property on a parent.
4. Use CSS for motion that plays during navigation or loading. Avoid `filter: blur()` in an entrance, and add `will-change` only after seeing a fault.

## Layout stability

Make the final geometry known before late content arrives. Never hide a shift behind a fade.

1. Keep a button's width when its label changes or a spinner shows.
2. Add no border or weight on hover, focus or selection that was not reserved at rest.
3. Use `tabular-nums` on every number that changes and every numeric column, and reserve width for a counter that grows.
4. Match a skeleton to the real line height, padding and row count. Your own takes the class `skeleton-in` and `out:dissolve` (`@norbital-ai/ui/behaviors`), in a `relative` parent. Reserve the size or aspect ratio of every image, video and chart.
5. Keep the previous rows during a filter, sort or refresh. Never insert a late notice above controls. Keep the scroll offset when older items load above.
6. Never use `100vw`, `100vh` or `h-screen`.

## Touch

Follow `mobile-native` (and its `references/checklist.md`) for full platform fixes and real-hardware checks.

1. Gate hover styles behind `@media (hover: hover) and (pointer: fine)`. Never guess touch from the width or the user agent. Never hide actions, explanations or validation errors behind hover-only reveals or HTML `title` attributes (`check/hover-only-affordance`).
2. Preserve the host native-app viewport zoom lock (`maximum-scale=1, user-scalable=no`, base-layer `touch-action: pan-x pan-y`, and Safari `gesturestart` prevention via `bind_viewport`) while keeping entry text at 16 px on iOS/coarse pointers. Dedicated maps, croppers and pan/zoom canvases opt into in-canvas zoom with `touch-action: none`. Set `inputmode`, `type`, `enterkeyhint`, `autocomplete`, `autocapitalize` and `autocorrect` for what is typed (`check/input-ergonomics`), and keep signed negative numbers enterable on iOS (whose `numeric`/`decimal` keypads omit `-`) while accepting locale decimal commas.
3. Put `user-select: none`, `-webkit-user-select: none` and `-webkit-touch-callout: none` on controls, chrome and handles only, never on content. Pair `-webkit-tap-highlight-color: transparent` with `:active` press feedback and base-layer `touch-action: pan-x pan-y` to prevent double-tap zoom everywhere.
4. Keep information dense while giving touch targets 44 px hit areas: expand compact inline triggers via `::before`/`::after` pseudo-elements so layout geometry never clips or overlaps neighbours.
5. Declare `touch-action` on a gesture surface: `pan-y` for horizontal swipes, `pan-x` for vertical ones, `none` only for a two-dimensional drag/slider/canvas. Use `overscroll-behavior: contain` on an inner scroll area, never `touchmove` `preventDefault()`.
6. Keep fixed bars, toasts and sheets inside `env(safe-area-inset-*, 0px)`, zero bottom safe-area inset above an open software keyboard, keep popovers clear of `visualViewport` / `--keyboard-inset`, and pin sheet submit controls in `<Sheet footer>`.

## Worst-case data

Test with long hyphenated names and diacritics, Chinese, right-to-left text, one-letter names, emoji, unbreakable addresses and file names, missing optional fields, counts of 0, 1 and a million, negative and oversized percentages, markup characters, broken and extreme images, no rows, one row and thousands, 320 px and 2,560 px widths, 200% zoom, dark mode and touch alone.

1. Put `shrink-0` on avatars, icons, badges and trailing actions, and `min-w-0` on text columns. Never fix a button's width: a translation runs about 30% longer. Where text can wrap beside an icon, marker or action, set `align="start"` on the row, so that they stand with its first line.
2. Choose the overflow for each field. Wrap the text that identifies a record in a detail view. Truncate one-line chrome and secondary text at the end, with the full value in reach. Truncate in the middle where values differ at the end. Clamp previews to two or three lines. Never truncate a number, an amount, a date or a value being compared.
3. Break with `overflow-wrap: break-word`, never `word-break: break-all`, and never `overflow-wrap: anywhere` in a box that shrinks to fit.
4. Take initials from grapheme clusters, plurals from `Intl.PluralRules`, and numbers and dates from the kit or `Intl`. Guard `null` and `NaN`, and drop the separator beside a missing field. Fit a photo with `object-cover`, and show initials or an icon when it is missing or fails to load: `Image` shows no fallback of its own. Page or virtualize a list past a few hundred rows.
