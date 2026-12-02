# Protect unsaved Admin authoring on navigation

Status: resolved

Type: task

Blocked by: 01, 02

## Acceptance

Use the existing app navigation and beforeunload guard conventions for native/unapplied editor settings, dirty Form metadata, and in-progress/unresolved saves. Stay leaves work intact; only deliberate discard allows app navigation. Do not clear work/checkpoints or send a save on leave. Verify accessible navigation controls with the route UI seam.

## Comments

- Chromium verified Escape retains the editor and pending table, and navigation no longer warns after the last unapplied draft is discarded. Route tests cover deliberate leave and the in-flight and unknown Word save states. A known original Word Operation is checked without a second POST.
