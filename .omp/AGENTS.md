# Project instructions

## Code exploration

Use CodeGraph first for code flow, relationships, callers, callees, and change impact.

## Code changes

- Use the root `package.json` scripts to format and lint code before committing.
- Preserve input validation, error handling that prevents data loss, and accessible HTML with labelled controls and keyboard access.
- Use refs as props instead of `React.forwardRef`.

## Changes to persisted data

- Identify affected existing and new data during planning. Test a fixture saved before the change and a fixture created by the new code; keep the pre-change fixture intact.
- Verify that the new state is correct, obsolete state is gone, and unrelated data survives saving and reopening. For XLSX row changes, add and delete rows in real ONLYOFFICE and check both that validation works at the new cells and that stale rules are absent from the old cells. Report untested cases explicitly.
- State whether the change prevents new failures or also repairs existing data. Treat repair of existing Production data as separate work that requires explicit approval.

## Workflow references

- Issues and specs: read the [issue tracker](../docs/agents/issue-tracker.md) before publishing local Markdown.
- Ticket status changes: read the [triage labels](../docs/agents/triage-labels.md).
- Domain exploration or architecture changes: read the [domain docs](../docs/agents/domain.md) first.
- Application, integration, or deployment changes: read [workflow maintenance](../docs/agents/system-workflow.md), review the affected flows, and update the system map in the same change before committing.
