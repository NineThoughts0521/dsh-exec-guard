<div align="center">

<img src="icon.svg" width="96" height="96" alt="dsh-exec-guard">

<h1>dsh-exec-guard</h1>

<p><strong>Execution guard for DeepSeek Harness</strong><br>
为 DeepSeek Harness 提供执行护栏 —— 管住「怎么等、等多久、什么时候不该重复跑测试」</p>

<p>
<a href="LICENSE"><img src="https://img.shields.io/github/license/NineThoughts0521/dsh-exec-guard?color=blue" alt="License"></a>
<a href="https://github.com/NineThoughts0521/dsh-exec-guard/commits/main"><img src="https://img.shields.io/github/last-commit/NineThoughts0521/dsh-exec-guard" alt="Last commit"></a>
<a href="https://github.com/deepseek-ai/deepseek-harness"><img src="https://img.shields.io/badge/dsh-%E2%89%A50.2.2%20%3C0.3.0-6f42c1" alt="dsh version"></a>
<a href="https://nodejs.org"><img src="https://img.shields.io/badge/node-%E2%89%A524.9-339933" alt="node version"></a>
<a href="test/exec-guard.test.mjs"><img src="https://img.shields.io/badge/tests-36%20passing-brightgreen" alt="tests"></a>
</p>

<p><a href="#english"><strong>English</strong></a> · <a href="#zh"><strong>简体中文</strong></a></p>

</div>

---

<a id="english"></a>

## English

> Most of the time "the tool is slow" actually means "the agent is waiting".

A survey of 320 real sessions (~195k session events) showed that roughly **78 % of tool wall-clock was spent waiting** — `job_output` polls and `wait_agent` calls — while every one of the 28 dead waits lasted **at least 60 s**, and 25 of them sat on the full timeout cap. The same corpus contained 25 repeated full `build+test` runs inside a single session.

`dsh-exec-guard` is one Host plugin that fixes the waiting behaviour rather than the commands. It never replaces a built-in tool: it hooks `tools/pre-execute` and `tools/post-execute`, and only ever **appends text** or **returns a denial**.

### What it does

| | Guard | Behaviour |
|---|---|---|
| ⏱ | **Bounded waits** | `job_output(wait=true)` capped at `jobOutputMaxMs`, `wait_agent` at `waitAgentMaxMs`; over-limit calls are denied before dispatch |
| 📡 | **Silence telemetry** | every poll gets `elapsed / silent / deltaBytes / emptyPolls`, measured against the *previous* poll |
| 🔍 | **Redirect probe** | a background job writing to a file gets that file's size tracked and reported |
| 🧵 | **Sub-agent activity** | on a timed-out wait, reports live agent status and how many step boundaries advanced |
| 🧪 | **Test cooldown** | repeated full suites are held back during tight edit loops; `# full-verify` overrides |
| 🧾 | **Cost receipt** | each heavy run reports its own duration and the session total |
| 😴 | **Sleep lint** | hard-coded `Start-Sleep` / `sleep` / `setTimeout` without an env read gets a suggestion |

### What it looks like

```text
[exec-guard: elapsed=131s, silent=54s, deltaBytes=0, emptyPolls=1] 可结合进程/日志状态判断是否继续等待
[exec-guard: subagent status=running=2/idle=0, seqDelta=+181 (during 150s wait)]
[exec-guard: 检测到输出重定向至 run.log，后台 job 增量输出可能不可见…]
[exec-guard: 本次全量/压测耗时 20.0s | 本会话累计 3 次，共 1.2 min]
```

### Two findings that shaped the design

> **Silence cannot distinguish "slow" from "stuck".** Recovered silences reached 1874 s — longer than most stuck ones. Any "kill after N seconds of silence" rule would have killed healthy work. So this plugin **reports** silence and never treats it as a death sentence.

> **A hook cannot rewrite arguments.** The `PreToolDecision` contract excludes input rewriting on purpose, because arguments are already logged and presented. So limits are enforced by **denial plus guidance**, never by silently shrinking your `timeout_ms`.

### Install

Standard DSH bundle: `package.json` declares `dsh.bundle.patch`, and `cordis.patch.yml` mounts one row.

**Plugins → Add plugin**, pointing at a local checkout of this repository.

From a shell, `dsh plugin` forwards to pnpm inside the profile directory, so the argument is a pnpm dependency spec:

```bash
dsh plugin --profile <your-profile> install github:NineThoughts0521/dsh-exec-guard
```

Requirements: DeepSeek Harness `>=0.2.2-0 <0.3.0-0`, Node.js 24.9+ (inherited from the Host).

### Configuration

Every threshold lives in the bundle's patch row; nothing is hard-coded in the plugin.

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

### Safety

- 🛟 **Fail-open** — every hook is wrapped; internal errors are logged and the original outcome returned. Loading is wrapped too. A broken plugin degrades to *no guard*, never to *tool fails*.
- 👀 **Read-only** — no argument is mutated, no tool is shadowed, no session event is written. The only result change is an appended text block, merged into the existing one when possible so upstream truncation still applies.
- 🧹 **Bounded memory** — bookkeeping is capped and pruned, keyed by call id / job id, released on `agent/disposed`.

### Known limitations

- PowerShell prefix-abbreviated switches (`-Enc` for `-Encoding`) are matched literally; the telemetry line can misidentify a redirect target, never a denial.
- Redirect targets written as variables (`Out-File -FilePath $log`) cannot be bound statically.
- `pnpm test -- <file>` stays classified as a full run.
- The upstream `waitCap` (600 s) cannot be lowered by configuration; the plugin enforces its own ceiling via denial.

---

<a id="zh"></a>

## 简体中文

> 「工具很慢」这件事，大多数时候其实是「它在等」。

对 320 个真实会话（约 19.5 万条会话事件）的统计显示：**工具墙钟时间里约 78 % 是在等待**（`job_output` 轮询与 `wait_agent`），28 次空等**全部至少 60 秒**、其中 25 次顶满超时上限；同一个语料里，单个会话出现过 25 次重复的全量 `build+test`。

`dsh-exec-guard` 是一个 Host 插件，改的是**等待方式**，不是命令本身。它不替换任何官方工具——只挂 `tools/pre-execute` 与 `tools/post-execute`，并且只做两件事：**追加文本** 或 **返回拒绝**。

### 它做什么

| | 模块 | 行为 |
|---|---|---|
| ⏱ | **等待上限** | 单次 `job_output(wait=true)` 封顶 `jobOutputMaxMs`，`wait_agent` 封顶 `waitAgentMaxMs`；超限在派发前直接拒绝 |
| 📡 | **静默遥测** | 每次轮询附 `elapsed / silent / deltaBytes / emptyPolls`，增量按**上一次**轮询算 |
| 🔍 | **重定向探活** | 后台任务若把输出写进文件，自动记住该文件并报告大小增长 |
| 🧵 | **子代理活性** | 等待超时时报告活动 agent 的状态，以及这段等待里步进了几个 step |
| 🧪 | **测试冷却** | 紧凑编辑循环里拦住重复全量；`# full-verify` 可显式放行 |
| 🧾 | **成本账单** | 每次重型测试报告自身耗时与本会话累计 |
| 😴 | **长休眠提醒** | 写死的 `Start-Sleep` / `sleep` / `setTimeout` 且未读环境变量时给建议 |

### 实际输出长什么样

```text
[exec-guard: elapsed=131s, silent=54s, deltaBytes=0, emptyPolls=1] 可结合进程/日志状态判断是否继续等待
[exec-guard: subagent status=running=2/idle=0, seqDelta=+181 (during 150s wait)]
[exec-guard: 检测到输出重定向至 run.log，后台 job 增量输出可能不可见…]
[exec-guard: 本次全量/压测耗时 20.0s | 本会话累计 3 次，共 1.2 min]
```

### 两条来自数据的结论

> **静默不能区分「慢」和「卡死」。** 语料里恢复最长的一次静默到过 1874 秒，比多数卡死还长。任何「静默 N 秒就杀」的规则都会杀掉正常的长构建。所以本插件只**陈述**静默，从不把它当死亡判决。

> **钩子改不了入参。** `PreToolDecision` 明确排除入参改写——参数已经落日志、已经展示给用户了。所以限流只能靠**拒绝 + 引导**，绝不偷偷把你的 `timeout_ms` 改小。

### 安装

标准 DSH bundle：`package.json` 声明 `dsh.bundle.patch`，`cordis.patch.yml` 插入一行。

**Plugins → Add plugin**，指向本仓库的本地检出即可。

命令行里 `dsh plugin` 会转发给 pnpm，所以参数是 pnpm 依赖规范：

```bash
dsh plugin --profile <你的 profile> install github:NineThoughts0521/dsh-exec-guard
```

要求：DeepSeek Harness `>=0.2.2-0 <0.3.0-0`，Node.js 24.9+（随 Host 继承）。

### 配置

所有阈值都在 patch 行里，插件内不留硬编码。

```yaml
- insert:
    - id: exec-guard
      name: 'dsh-exec-guard'
      config:
        waitAgentMaxMs: 180000   # 单次 wait_agent 上限
        jobOutputMaxMs: 120000   # 单次 job_output(wait) 上限
        silentWarnMs: 120000     # 静默引导语触发阈值
        emptyPollWarnCount: 2    # 连续空轮询引导阈值
        logStatEnabled: true     # 是否做重定向日志探活
        fullTestCooldownMs: 300000    # 全量测试冷却窗口
        minFullTestDurationMs: 15000  # 低于此耗时不算「重型」，小项目不受影响
        maxEditedFilesForCooldown: 3  # 改动面超过此数视为合理重跑
        fullVerifyMarker: '# full-verify'  # 放行口令
        longSleepMs: 60000       # 硬编码长休眠判定阈值
```

非法值会退回默认值并记一条警告，不会导致插件加载失败。

### 安全边界

- 🛟 **Fail-Open**：每个钩子都包了 try；内部异常只记日志并返回原决策，加载期也有兜底。插件坏掉的结果是「没有护栏」，绝不会是「工具报错」。
- 👀 **只读**：不改入参、不遮蔽工具、不写会话事件。唯一的结果改动是追加一段文本；当结果本身只有一个 text block 时合并进去，保证上游的截断与 finalize 仍然生效。
- 🧹 **内存有界**：所有记账按 call id / job id 键控，有上限、有淘汰，agent 释放时清理。

### 已知限制

- PowerShell 前缀缩写开关（`-Enc` 之于 `-Encoding`）按字面匹配，遥测行可能认错重定向目标——但只影响提示，不会产生拒绝。
- 目标写成变量的重定向（`Out-File -FilePath $log`）无法静态绑定。
- `pnpm test -- <file>` 仍按全量处理。
- 上游 `waitCap`（600 秒）无法通过配置下调，插件用自己的拒绝兜住上限。

---

<div align="center">

<p><strong>MIT</strong> · <a href="LICENSE">LICENSE</a> · <a href="docs/DETAIL.md">详细说明</a> · <a href="https://github.com/NineThoughts0521/dsh-exec-guard/issues">问题反馈</a></p>

</div>
