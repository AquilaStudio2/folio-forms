# Preserve unapplied Word Field policy

Status: ready-for-agent
Blocked by: none

## Acceptance

Changing field selections preserves uncommitted required/prefill policy and never applies it to another content control. Show pending state and guard template Save/Publish until explicit apply or discard. Do not reapply a native Tag or make backend writes on selection. Verify with the Word plugin harness.

## Comments
