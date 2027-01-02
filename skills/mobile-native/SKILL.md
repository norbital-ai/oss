---
name: mobile-native
agent: true
authoring: true
description: Make screens and custom widgets feel native on phones with CSS, touch, viewport, scroll, safe-area, auto-collapse, keyboard entry and real-hardware fixes.
---

Distilled from Emil Kowalski's `mobile-native` rules for Fuselage workspaces and `@norbital-ai/ui`. Open `references/checklist.md` for the symptom table, baseline floor and never-ship check. Compose `@norbital-ai/ui` and `@norbital-ai/ui/behaviors` first; apply these rules to every custom surface, widget, input, canvas and overlay, and review with `product-ux` and `workspace-eval`.

## Hard rules

1. **Scope every fix to its cause.** Apply rules narrowly where the reason applies (`user-select: none` on controls, never on body or content).
2. **Capability queries over device sniffing.** Use `@media (hover: hover) and (pointer: fine)`, `(pointer: coarse)`, `env()`, `dvh`/`svh` and `@container`, never user-agent or width sniffing to guess touch.
3. **Touch and mouse coexist.** Gate hover by capability; keep touch, mouse and keyboard paths working together.
4. **Lock browser viewport zoom like a native app.** The host locks viewport zoom (`maximum-scale=1, user-scalable=no`, base-layer `touch-action: pan-x pan-y`, Safari `gesturestart` lock in `bind_viewport`) while keeping `>= 16px` inputs on iOS/coarse; maps, croppers and pan/zoom canvases opt in with `touch-action: none`.
5. **Distinguish code checks from real hardware.** Emulation misses sticky hover, tap flash, URL-bar height shifts, iOS input zoom, click delay, rubber-banding, safe areas and the soft keyboard. State what code verified and what needs a real phone.

## Platform and interaction fixes

6. **Eliminate sticky hover and hover-only UI.** Gate `:hover` behind `@media (hover: hover) and (pointer: fine)` and pair controls with `:active` / `pointerdown` feedback (100–160ms `ease-out`). Never hide actions, tooltips or errors behind `title=` or `group-hover:opacity-100` without touch access.
7. **Silence tap flash only with `:active` feedback.** Pair `-webkit-tap-highlight-color: transparent` with an explicit pressed state.
8. **Use `dvh` and `svh`.** Use `100dvh` for app shells, sheets, drawers and bottom bars, `100svh` for heroes; never `100vh`, `h-screen` or `100vw`.
9. **Make touch keying-in effortless.** Keep inputs, textareas, selects and `[contenteditable]` at `>= 16px` on iOS/coarse. Set exact `inputmode`, `type`, `enterkeyhint`, `autocomplete`, `autocapitalize="none"`, `autocorrect="off"` and `spellcheck="false"`. Because iOS `numeric`/`decimal` keypads omit `-`, offer a sign toggle or signed keyboard for negatives and accept decimal commas. Keep field chrome and errors visible, pin sheet actions in `<Sheet footer>`, and clear `visualViewport` and `--keyboard-inset`.
10. **Stay dense with 44px touch targets and zero tap lag.** Base-layer `touch-action: pan-x pan-y` blocks double-tap and viewport zoom while keeping scroll smooth; respond on press and expand compact 32px inline triggers to 44px via `::before`/`::after` only where neighbours cannot overlap.
11. **Own overscroll, safe areas, selection, gesture axes and `theme-color`.** Use `overscroll-behavior: contain` on inner scrollables and `none` on root only in standalone/app-shell contexts (never non-passive `touchmove` `preventDefault()`). Pad fixed chrome with `env(safe-area-inset-*, 0px)`, zeroing bottom inset when the keyboard opens. Put `user-select: none`, `-webkit-user-select: none` and `-webkit-touch-callout: none` on controls and handles only. Set `touch-action` to `pan-y`, `pan-x`, or `none` for 2D drags, use `scroll-snap-type` for carousels, and sync `theme-color` to the active background.
12. **Auto-collapse over awkward wrapping.** Use container-driven collapsing (`ScopeBar`, `TabStrip`, `SegmentedControl`, `Cluster`, `Split`, mobile cards and day strips) instead of fixed widths, `collapse="none"` cramped grids or truncated numbers and errors.
