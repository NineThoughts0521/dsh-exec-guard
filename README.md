# dsh-exec-guard

Execution guard for [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness). One Host plugin, two guards: it bounds how long a single wait can block, tells you when a background job has gone quiet or is writing somewhere you cannot see, and keeps full test suites out of tight edit loops.

It never replaces a built-in tool. It hooks `tools/pre-execute` and `tools/post-execute` and only appends text or returns a denial.

```
[exec-guard: elapsed=131s, silent=54s, deltaBytes=0, emptyPolls=1] 可结合进程/日志状态判断是否继续等待
[exec-guard: subagent status=running=2/idle=0, seqDelta=+181 (during 150s wait)]
[exec-guard: 检测到输出重定向至 run.log，后台 job 增量输出可能不可见…]
[exec-guard: 本次全量/压测耗时 20.0s | 本会话累计 3 次，共 1.2 min]
```

## Why

A survey of 320 real sessions (~195k session events) showed that most time spent inside tools was not tool execution but waiting: `job_output` polls and `wait_agent` calls accounted for ~78 % of tool wall-clock, while every one of the 28 dead waits lasted at least 60 s and 25 of them sat on the full timeout cap. The same corpus showed 25 repeated full `build+test` runs inside a single session.

Two findings shaped the design:

1. **Silence alone cannot distinguish "slow" from "stuck".** Recovered silences reached 1874 s, longer than most stuck ones. So this plugin reports silence, and never treats it as a death sentence.
2. **A hook cannot rewrite arguments.** The `PreToolDecision` contract excludes input rewriting on purpose. So limits are enforced by denial plus guidance, not by silently shrinking `timeout_ms`.

## Install

This is a standard DSH bundle package: `package.json` declares `dsh.bundle.patch`, and `cordis.patch.yml` mounts one row.

**Plugins → Add plugin** and point it at a local checkout of this repository. That is the same path the bundle installer uses.

From a shell, `dsh plugin` forwards to pnpm inside the profile directory, so the argument is a pnpm dependency spec:

```bash
dsh plugin --profile <your-profile> install github:NineThoughts0521/dsh-exec-guard
```

Requirements: DeepSeek Harness `>=0.2.2-0 <0.3.0-0`, Node.js 24.9+ (inherited from the Host).

## Guards

### Wait guard

| Behaviour | Detail |
|---|---|
| `job_output` cap | `wait: true` with `timeout_ms > jobOutputMaxMs` is denied before dispatch |
| `wait_agent` cap | `timeout_ms > waitAgentMaxMs` is denied before dispatch |
| Progress tail | `elapsed` / `silent` / `deltaBytes` / `emptyPolls` on every `job_output` |
| Sub-agent activity | on a timed-out `wait_agent`, reports live agent status and how many step boundaries advanced during the wait |
| Redirect binding | a background job writing to a file gets its log size tracked and reported |

A job that has already reached a terminal state is never denied — its wait returns immediately, so blocking it would only cost a round trip.

### Verify guard

| Behaviour | Detail |
|---|---|
| Cooldown | a second full test within `fullTestCooldownMs` after a `>= minFullTestDurationMs` run, with `<= maxEditedFilesForCooldown` files changed, is denied |
| Small projects untouched | a run that finished in 2 s never arms the cooldown |
| Override | append `# full-verify` |
| Targeted runs pass | `node --test <file>`, `pytest <path>`, `cargo test <name>`, `pnpm vitest run <file>`, `pnpm exec jest <file>` |
| Cost line | each heavy run over the threshold reports its duration and the session total |
| Hard-coded sleeps | fixed `Start-Sleep`/`sleep`/`setTimeout` ≥ `longSleepMs` without an env read gets a suggestion |

## Configuration

```yaml
- insert:
    - id: exec-guard
      name: 'dsh-exec-guard'
      config:
        waitAgentMaxMs: 180000
        jobOutputMaxMs: 120000
        silentWarnMs: 120000
        emptyPollWarnCount: 2
        logStatEnabled: true
        fullTestCooldownMs: 300000
        minFullTestDurationMs: 15000
        maxEditedFilesForCooldown: 3
        fullVerifyMarker: '# full-verify'
        longSleepMs: 60000
```

Invalid values fall back to the default with a logged warning rather than failing to load.

## Safety

- **Fail-open** — every hook is wrapped; internal errors are logged and the original outcome returned. Loading is wrapped too.
- **Read-only** — no argument is mutated, no tool is shadowed, no session event is written. The only result change is an appended text block, merged into the existing one when possible so upstream truncation still applies.
- **Bounded memory** — bookkeeping is capped and pruned, keyed by call id / job id, and released on `agent/disposed`.

## Development

```bash
node --test
```

The suite covers redirect detection against real-world command shapes, denial and pass-through paths, telemetry arithmetic, cooldown activation and bypass, and failure injection on `ctx.jobs` / `ctx.fs` / `ctx.get('agents')`.

## Known limitations

- PowerShell prefix-abbreviated switches (`-Enc` for `-Encoding`) are matched literally; this can misidentify a redirect target in the telemetry line, never a denial.
- Redirect targets written as variables (`Out-File -FilePath $log`) cannot be bound statically.
- `pnpm test -- <file>` stays classified as a full run.
- The upstream `waitCap` (600 s) cannot be lowered by configuration; the plugin enforces its own ceiling via denial.

## License

MIT
