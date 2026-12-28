# Changelog

Release history for `subagent-spawn-gate`. Versions match this plugin's `package.json` and marketplace catalog entry.

## Unreleased

## 1.0.0

### Added

- Approval dialog before every subagent spawn, with model, effort, and prompt overrides.
- Searchable model picker listing the models you are signed in to.
- "Approve this and the remaining N" for `task` batches.
- Notice when `task.capEffortAtParent` will lower the chosen effort, with the level the subagent will run at.
- Approval of nested subagents through the main session's UI.
