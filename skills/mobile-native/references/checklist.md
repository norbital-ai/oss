# Mobile-native checklist

Symptom lookup, platform baseline and never-ship self-check distilled from Emil Kowalski's `mobile-native` guidance for Fuselage workspaces and `@norbital-ai/ui`.

## Symptom table

| Symptom on phone                                            | Fix and why                                                                                                                                                                                                                                       |
| ----------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Hover state stuck after tap                                 | Wrap hover rules in `@media (hover: hover) and (pointer: fine)` and add `:active` press feedback                                                                                                                                                  |
| Gray or blue flash on tap                                   | Set `-webkit-tap-highlight-color: transparent` paired with an explicit `:active` state                                                                                                                                                            |
| Bottom bar or sheet cut off by URL bar                      | Use `100dvh` for app shells, sheets and bottom-pinned UI; use `100svh` for heroes                                                                                                                                                                 |
| Page zooms on double-tap, pinch or input focus              | Keep the host viewport zoom lock (`maximum-scale=1, user-scalable=no`), base-layer `touch-action: pan-x pan-y` on all elements, Safari `gesturestart` lock via `bind_viewport`, and `font-size >= 16px` on inputs/textareas/selects on iOS/coarse |
| Tap feels laggy                                             | Base-layer `touch-action: pan-x pan-y` removes tap delay everywhere; pair with `:active` / `pointerdown` feedback in 100–160ms `ease-out`                                                                                                         |
| Pull-to-refresh or background page scrolls behind sheet     | Use `overscroll-behavior: contain` on inner scrollables and `overscroll-behavior: none` on root in standalone/app-shell contexts                                                                                                                  |
| Content collides with notch or home indicator               | Require `viewport-fit=cover` in host viewport meta and pad edges with `env(safe-area-inset-*, 0px)`, zeroing bottom inset when keyboard opens                                                                                                     |
| Long-press selects button label or pops link callout        | Add `user-select: none`, `-webkit-user-select: none` and `-webkit-touch-callout: none` on controls, tabs, chips and handles only                                                                                                                  |
| Horizontal swipe jitters page vertically (or vice versa)    | Set `touch-action: pan-y` on horizontal gesture surfaces, `pan-x` on vertical sheet handles, `none` only on 2D drag/canvas/slider surfaces; prefer CSS `scroll-snap-type` for carousels                                                           |
| Status bar color mismatches light or dark theme             | Keep per-scheme `<meta name="theme-color">` matching the top header background (not brand accent) and update it from JS on manual `.dark` toggle                                                                                                  |
| Signed decimal or negative number cannot be typed on iPhone | iOS `inputmode="numeric"` and `"decimal"` omit `-`; offer a sign toggle or signed-capable keyboard when `min` is unset or `< 0`, and normalize locale decimal commas                                                                              |
| Popover or submit button hidden under software keyboard     | Anchor popovers against `window.visualViewport` + `--keyboard-inset`, pin sheet actions in `<Sheet footer>`, and use `interactive-widget=resizes-content`                                                                                         |
| Hover-only action, tooltip or `title` unreachable on touch  | Surface essential info visibly or via tap-friendly disclosure/popover; never trap errors or actions inside hover-only CSS or HTML `title`                                                                                                         |
| Controls wrap awkwardly or overflow narrow panes            | Prefer container-driven auto-collapse (`ScopeBar`, `TabStrip`, `Cluster`, `Split`, responsive cards/day strips); remove fixed widths and `collapse="none"` cramped grids                                                                          |
| Works in Chrome emulation, broken on phone                  | Test over LAN/USB on real iOS (`Safari → Develop`) and Android (`chrome://inspect`), including keyboard open, landscape and installed PWA mode                                                                                                    |

## Platform baseline floor

The Fuselage host shell and `@norbital-ai/ui/base.css` own the document floor (`maximum-scale=1`, `user-scalable=no`, `viewport-fit=cover`, `interactive-widget=resizes-content`, synced `theme-color`, `-webkit-text-size-adjust: 100%`, `-webkit-tap-highlight-color: transparent`, base-layer `touch-action: pan-x pan-y` with Safari `gesturestart` lock in `bind_viewport`, `user-select: none` on buttons/chrome, and `16px` iOS input floor). Custom workspace surfaces, portals, iframes, canvases and widgets must preserve this floor and never override it with:

- smaller input fonts on iOS (`text-xs` / `12px` overriding editable fields without the `16px` floor)
- raw `100vh`, `h-screen`, `100vw` or viewport-offset math instead of `dvh`/`svh` and layout primitives
- raw `<select>`, unhinted numeric/code `<input>` elements, or non-editable `<span>` spinbuttons without a touch picker
- inline multi-column editable grids or popovers without a narrow/phone reflow or sheet fallback

## Never ship

| Never ship                                                                            | Ship instead                                                                                                         |
| ------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------- |
| `touch-action: auto` or omitting the host viewport zoom lock                          | Base-layer `touch-action: pan-x pan-y`, host `maximum-scale=1, user-scalable=no`, and `16px` minimum input font size |
| Ungated `:hover` or hover-only `title=` / `group-hover:opacity-100`                   | `@media (hover: hover) and (pointer: fine)` plus `:active` and touch-accessible actions/errors                       |
| `100vh` / `h-screen` on app shells, drawers or bottom bars                            | `100dvh` (and `100svh` on marketing heroes)                                                                          |
| Press feedback only on `click`                                                        | `:active` / `pointerdown` within 100–160ms `ease-out`                                                                |
| `touchmove` + `preventDefault()` to stop overscroll                                   | `overscroll-behavior: contain` (children) / `none` (standalone root)                                                 |
| `user-select: none` on `body` or readable data                                        | `user-select: none` + `-webkit-touch-callout: none` on controls and chrome only                                      |
| `touch-action: none` on elements users scroll past                                    | `pan-y` / `pan-x`, reserving `none` for true 2D drag/canvas/slider handles                                           |
| `env(safe-area-inset-*)` without `viewport-fit=cover` or `, 0px` fallback in `calc()` | Host `viewport-fit=cover` plus `env(safe-area-inset-*, 0px)` with one padding owner                                  |
| One static `theme-color` for both schemes                                             | Per-scheme `theme-color` synced dynamically when `.dark` toggles                                                     |
| User-agent or screen-width sniffing to detect touch                                   | `(hover)` and `(pointer)` media queries                                                                              |
| `inputmode="decimal"` / `"numeric"` on signed fields on iOS with no `-` path          | Sign toggle or signed keyboard when negative values are valid                                                        |
| Fixed pixel widths or `collapse="none"` multi-column grids on narrow panes            | Intrinsic `Grid`, `Cluster`, `ScopeBar`, `TabStrip`, `Split` and phone card/day-strip reflow                         |
| Truncated monetary amounts, numbers or validation errors                              | Full readable figures (`tabular-nums`, wrap/stack) and visible error text                                            |
| Declaring mobile done from Chrome device emulation alone                              | Explicit statement of what was checked in code vs what needs real phone verification                                 |
