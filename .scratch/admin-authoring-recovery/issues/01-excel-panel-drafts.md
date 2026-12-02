# Recover Excel Field, table and repair drafts

Status: resolved

Type: task

Blocked by: none

## Acceptance

List all unapplied panel changes by kind and original worksheet/range or existing binding label/Tag. Show target in blocked Save/Publish feedback. Provide accessible return to the exact pending editor item, and confirmed removal of only that draft. Keep the Save/Publish guard. Preserve pending repair column-order inputs when switching targets and return the repair target; never apply orders to another range silently. Keep workbook-local applied work separate. Verify through the real plugin bundle including return, discard and preservation.

## Comments

- Chromium/ONLYOFFICE: switched from `Form!A1:D5` to `F8`, saw the blocked Save name the original table, returned to its settings, and discarded that draft without saving.
- Bundle regressions cover cross-sheet targets, an unavailable target, per-item discard, repair order ownership and busy locking, and refusing an attachment retag when a second draft would block its required save.
- Follow-up: the single discard action now removes only the selected unapplied item immediately. Navigation away from the whole Form still requires confirmation when work would be lost.
