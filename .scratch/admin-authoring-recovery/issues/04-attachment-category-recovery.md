# Recover attachment category picker without a page refresh

Status: resolved

Type: task

Blocked by: none

## Acceptance

Keep loading/failure/retry for the catalog, support in-editor retry when the popup fails to show while the current config supports it, and do not claim a confirmed cold-open root cause. Preserve timeout cleanup, scoped relay checks and saved choices; only explicit confirmation may mutate the template. Verify in the scoped plugin and relay seams.

## Comments

- Chromium verified a simulated catalog `503`, retry in the same opening, and Cancel without creating a slot. The real web relay test accepts a replacement only after the pinned helper detaches. These checks do not establish the cause of the reported first-open problem or real provider behavior.
