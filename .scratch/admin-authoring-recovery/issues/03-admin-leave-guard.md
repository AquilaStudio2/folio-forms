# Protect unsaved Admin authoring on navigation

Status: ready-for-agent
Blocked by: 01, 02 (integrated acceptance only)

## Acceptance

Use the existing app navigation and beforeunload guard conventions for native/unapplied editor settings, dirty Form metadata, and in-progress/unresolved saves. Stay leaves work intact; only deliberate discard allows app navigation. Do not clear work/checkpoints or send a save on leave. Verify accessible navigation controls with the route UI seam.

## Comments
