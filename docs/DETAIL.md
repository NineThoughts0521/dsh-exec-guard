# dsh-exec-guard

Two guards for DeepSeek Harness, installed as one Host plugin. It never replaces a built-in tool; it hooks `tools/pre-execute` and `tools/post-execute` and only ever appends text or returns a denial.

## Wait guard

**Bounded blocking.** A single `job_output(wait=true)` is capped at `jobOutputMaxMs` (default 120 s) and a single `wait_agent` at `waitAgentMaxMs` (default 180 s). Over-limit calls are denied before dispatch with a message telling you which knob to turn. This is the only way to bound them: the `PreToolDecision` contract explicitly excludes input rewriting because arguments are already logged, so a hook cannot quietly shrink your `timeout_ms`.

**Silence telemetry.** Every `job_output` result gets a factual tail:

```
[exec-guard: elapsed=131s, silent=54s, deltaBytes=0, emptyPolls=1]
```

`deltaBytes` is measured against the previous poll, not against this call's start, so it actually reports what arrived since you last looked.

**Redirected output is no longer invisible.** If a command started a background job and redirects its output to a file (`... *> run.log`, `cmd 2> err.log`), the plugin binds that path to the job and thereafter reports the file size plus how long it has been since it last grew. String contents, comments, `2>&1` file-descriptor duplication and `nul`-family device names are excluded.

**It states facts, it does not kill.** Silence in the measured corpus recovered after more than 1800 s in the longest case, and the recovered episodes were on average as long as the stuck ones. Any automatic "kill after N seconds of silence" rule would have killed healthy work, so this plugin never suggests that a job is dead — it reports elapsed, silent, delta and empty-poll count, and leaves the decision to you.

## Verify guard

**Cooldown on repeated full runs.** After a full test run that took at least `minFullTestDurationMs` (15 s), another full run within `fullTestCooldownMs` (5 min) is denied when at most `maxEditedFilesForCooldown` (3) files changed since. A run that took 2 s does not arm the cooldown, so small projects are unaffected. Stress commands (`test:stress` and friends) always require the marker.

**Explicit override.** Append `# full-verify` to the command to bypass the cooldown. In PowerShell that is a comment, so it does not change what runs.

**Per-runner target detection.** `node --test <file>`, `pytest <path>`, `cargo test <name>`, `pnpm vitest run <file>` and `pnpm exec jest <file>` count as targeted, not full. Only the argument segment after the runner (up to the first `|`, `;` or `>`) is inspected, so a log path that happens to contain `tests/` or `*.test.mjs` cannot be mistaken for a test target.

**Cost accounting.** Each heavy run that exceeds the threshold gets a tail with its own duration and the session total.

**Hard-coded sleeps.** Commands and written file contents that contain a fixed `Start-Sleep`/`sleep`/`setTimeout` of at least `longSleepMs` without reading an environment variable get a one-line suggestion to make the duration configurable and emit a heartbeat. Detection strips quoted strings and comments first, so examples in prose do not trigger it.

## Safety

- **Fail-open.** Every hook body is wrapped; an internal error is logged and the original decision is returned. Loading is wrapped too. A broken plugin degrades to "no guard", never to "tool fails".
- **Read-only.** No argument is mutated, no tool is shadowed or re-registered, no session event is written. The only change to a result is an appended text block — and when the result is a single text block the annotation is merged into it, so upstream truncation and finalization still apply.
- **Bounded memory.** All bookkeeping is capped and pruned, keyed by call id or job id, with session state released on `agent/disposed`.

## Configuration

All thresholds live in the bundle's patch row; see `cordis.patch.yml`. Invalid values fall back to the default and log a warning instead of failing to load.

## Known limitations

- PowerShell prefix-abbreviated switches (`-Enc` for `-Encoding`) are matched literally, so a redirect target can be misidentified in that case. This only affects the telemetry line, never a denial.
- A file redirect whose target is a variable (`Out-File -FilePath $log`) cannot be bound statically and is skipped.
- `pnpm test -- <file>` is treated as a full run; npm scripts may ignore the forwarded argument, so the guard stays conservative there.
- The plugin cannot lower the upstream `waitCap` (600 s) by configuration; it enforces its own limit with a denial instead.
