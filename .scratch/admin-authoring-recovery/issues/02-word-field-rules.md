# Preserve unapplied Word Field policy

Status: resolved

Type: task

Blocked by: none

## Acceptance

Changing field selections preserves uncommitted required/prefill policy and never applies it to another content control. Show pending state and guard template Save/Publish until explicit apply or discard. Do not reapply a native Tag or make backend writes on selection. Verify with the Word plugin harness.

## Comments

- Bundle and web regressions cover native control identity, failed Apply preserving drafts, waiting for saved rules, and blocking Word Save/Publish while policy is pending or being written. No live Word document was changed.
