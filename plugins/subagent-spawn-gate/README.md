# Subagent Spawn Gate

Asks before every subagent spawn and lets you change its model, effort, and prompt first. Runs on a normal OMP binary; tested on OMP 19.8.15.

See the [changelog](CHANGELOG.md) for release history.

## Install

```sh
omp plugin marketplace add tremklekmz/tremklekmz-omp-plugins
omp plugin install subagent-spawn-gate@tremklekmz-omp-plugins
```

From a checkout: `omp plugin link ./plugins/subagent-spawn-gate`. Exit OMP completely and launch it again afterwards.

## The dialog

- **Approve:** spawn with the choices shown.
- **Approve this and the remaining N:** batches only. The choices shown apply to this subagent; the rest spawn as requested.
- **Model:** search the models you are signed in to. Picking one resets the effort.
- **Effort:** the levels the chosen model supports.
- **Edit prompt:** the subagent gets the edited text. For a stepped task, `---` lines separate the steps.
- **Reject:** the subagent does not run and the agent is told you refused. Escape does the same.

`(default)` means OMP's usual choice; OMP resolves it only after approval, so the dialog cannot name it.

## Effort cap

OMP keeps a subagent from thinking harder than its parent by default. The dialog marks levels that will be lowered and shows the level that will run. To lift the cap, set this in OMP's config:

```yaml
task:
  capEffortAtParent: false
```

With `subagent-effort-guard` also installed and the cap lifted, an effort above the parent's asks a second time, because that plugin checks the resolved effort independently.

## Limits

- **Main session `task` calls** wait for you indefinitely.
- **Nested subagents** ask through the main session's UI. The whole call has 25 seconds; unanswered spawns are refused.
- **Eval `agent()` and `workpool()`** also have 25 seconds, and OMP does not expose their prompt, so it is neither shown nor editable.
- **Headless runs** (`omp -p`) refuse every spawn. So do nested spawns from subagents OMP placed on a worker thread (nine or more at once), which cannot reach the UI.
- **Vibe mode workers are not gated.** They do not pass through OMP's spawn hook.

The 25 seconds come from OMP: it stops waiting for an extension after 30 seconds, and in `before_subagent_spawn` it then lets the spawn through.

## Recorded verification

OMP 19.8.15 with a local scripted provider, checking the subagent's first request:

- RPC UI: model, effort, and prompt overrides; the cap on and off; a mixed approve/reject batch; approve-all; a 35-second wait before answering; nested approval and timeout; eval `agent()` timeout.
- Terminal UI: the dialog, model search, effort list, and approve-all, with `subagent-effort-guard` loaded.
- `omp -p`: spawn refused.

Not exercised: `workpool()`, stepped tasks, worker-thread subagents, and Tern's native dialogs.
