/**
 * exec-guard —— 统一执行护栏：Wait-Guard（等待与观测）+ Verify-Guard（验证粒度与长休眠）。
 *
 * 设计前提（全部来自 dsh 0.2.2-rc.5 源码核实）：
 * - `wait_agent` 没有目标子代理/会话 ID 参数，它等的是**调用者自己的 next-step inbox**；
 *   所以"活性差值"按调用者子树的 `lastStepStartSeq` 聚合，而不是按某个 ID 查。
 * - `ctx.jobs.get(id, caller)` 对未知/外来 job 会抛错，`ctx.fs.stat(target)` 只回
 *   `{version,type,size?}`，没有 mtime，因此"日志静默时长"由插件自己采样 size 变化推导。
 * - `tools/pre-execute` 的 `PreToolDecision` 明确排除入参改写，所以限流只能 deny + 引导，
 *   绝不遮蔽官方工具、不改任何入参。
 *
 * 三条铁律：
 * 1. Fail-Open：任何钩子内部异常都被吞掉并记日志，绝不阻断工具执行、绝不让 turn 失败。
 * 2. 只读：不写会话事件、不改工具定义、不碰配置；尾注只追加文本块，不动原有内容。
 * 3. 客观陈述：静默/空转只陈述事实，不要求 kill——历史数据显示长静默恢复率很高。
 *
 * 安装：profile 的 cordis.patch.yml 以 insert 行挂载，阈值全部在该行的 config 里。
 * 移除：删掉那条 insert 行即可，插件本身不留任何持久状态。
 */

export const name = 'exec-guard'

/** `tools` 必需；`jobs` / `fs` 缺失时插件不激活（本项目两者恒在）。 */
export const inject = ['tools', 'jobs', 'fs']

/** 默认配置；patch 行的 config 逐项覆盖。所有值都做了容错，非法值退回默认而非抛错。 */
const DEFAULTS = {
  // ---- Wait-Guard ----
  /** 单次 `wait_agent` 允许的最大 timeout_ms，超出直接 deny。 */
  waitAgentMaxMs: 180000,
  /** `job_output` 单次等待上限；超限在 pre-execute 直接 deny（官方 waitCap 默认 600s，profile 覆盖不可靠）。 */
  jobOutputMaxMs: 120000,
  /** 静默超过该毫秒数时在尾注里点出"已静默"，纯事实陈述。 */
  silentWarnMs: 120000,
  /** 连续空轮询达到该次数时点出计数，纯事实陈述。 */
  emptyPollWarnCount: 2,
  /** 是否对绑定的重定向日志做 `ctx.fs.stat` 探活。 */
  logStatEnabled: true,
  // ---- Verify-Guard ----
  /** 两次全量/压测之间的最小间隔。 */
  fullTestCooldownMs: 300000,
  /** 只有上次全量耗时达到该值才算"重型"，避免误伤 2 秒跑完的小项目。 */
  minFullTestDurationMs: 15000,
  /** 冷却期内允许的改动文件数上限；超过则视为合理重跑，放行。 */
  maxEditedFilesForCooldown: 3,
  /** 放行口令；命中后跳过冷却拦截。 */
  fullVerifyMarker: '# full-verify',
  /** 无条件视为全量测试的命令模式（正则源串）。 */
  heavyTestPatterns: [
    // `test\b(?!:)` 排除 `test:unit` 这类子集（`:` 是非单词字符，单靠 \b 会误命中）。
    '(?:^|[;&|{(\\n]\\s*)(?:pnpm|npm|yarn)\\s+(?:run\\s+|exec\\s+)?test\\b(?!:)',
  ],
  /** 带可选测试目标的"全量族"：命中后还要看有没有具体文件参数。 */
  targetedTestPatterns: [
    '(?:^|[;&|]\\s*)node\\s+--test\\b',
    '(?:^|[;&|]\\s*)(?:python\\s+-m\\s+)?pytest\\b',
    '(?:^|[;&|]\\s*)cargo\\s+test\\b',
    // jest/vitest/mocha 的单文件用法很常见（`pnpm vitest run tests/a.test.ts`），
    // 必须和其他 runner 一样走"有没有具体目标"的判定，不能无条件算全量。
    '(?:^|[;&|{(\\n]\\s*)(?:npx\\s+|pnpm\\s+(?:exec\\s+|run\\s+)?)?(?:jest|vitest|mocha)\\b',
  ],
  /** 压测命令模式；必须锚定命令位，否则 `Get-Content test:stress.log` 会被硬拦。 */
  stressTestPatterns: ['(?:^|[;&|{(\\n]\\s*)(?:pnpm|npm|yarn)\\s+(?:run\\s+)?test:stress\\b'],
  /** 判定"指定了具体测试文件"的模式；命中则不视为全量。 */
  specificTargetPattern: String.raw`(?:[\w.\\/-]*[\\/])?(?:tests?[\\/][^\s"']*|[\w.-]+\.(?:test|spec)\.[cm]?[jt]sx?)\b`,
  /** 视为"改动文件"的工具名。 */
  editTools: ['edit', 'write', 'apply_patch', 'str_replace_editor'],
  /** 硬编码长休眠的判定阈值（毫秒）；同时给出秒/毫秒两种写法的检测。 */
  longSleepMs: 60000,
}

/** 单 & 双引号内容（含 PowerShell 的 '' 转义），用于把字符串内容整体抹掉做粗判。 */
const QUOTED_RE = /'(?:[^']|'')*'|"(?:[^"\\]|\\.)*"/g
/** `Out-File` / `Set-Content` / `Add-Content` 这类目录式落盘（Tee-Object 有意排除：它有回显）。 */
const FILE_CMDLET_RE = /\b(?:Out-File|Set-Content|Add-Content)\b([^;|&\n]*)/gi
/** 后台 job 的启动文案，见 dsh-tool-pwsh/src/index.ts:518。 */
const JOB_STARTED_RE = /started background job\s+(\S+)/
/** `Out-File` 这类 cmdlet 中会吃掉下一个 token 的开关；扫描位置参数时必须跳过它们的值。 */
const CMDLET_VALUE_FLAGS = new Set([
  // `-NoClobber` 是开关（不吃值），不能放进来；`-Value` 是 Set/Add-Content 的主值参数。
  '-encoding', '-width', '-delimiter', '-stream', '-inputobject', '-credential', '-cert',
  '-value', '-tail', '-filter', '-include', '-exclude',
])

/** 设备名不是可探活的日志文件；`2>nul` 之类不能绑成路径。 */
const DEVICE_TARGET_RE = /^(?:nul|con|prn|aux|com\d|lpt\d)(?:\..*)?$/iu
const JOB_STATUS_RE = /\[status: ([a-z]+)(?:, ([^\]]*))?\]\s*$/
/** 空输出的规范文案，见 dsh-tool-jobs/src/index.ts:453。 */
const NO_OUTPUT = '(no new output)'
/** 终态集合；进入后清理该 job 的内存记录。 */
const TERMINAL = new Set(['completed', 'failed', 'killed'])

/** 把用户配置揉进默认值，逐项校验，非法项退回默认并记一条警告。 */
function normalize(raw, warn) {
  const settings = { ...DEFAULTS, ...(raw && typeof raw === 'object' ? raw : {}) }
  const numeric = [
    'waitAgentMaxMs', 'jobOutputMaxMs', 'silentWarnMs', 'fullTestCooldownMs',
    'minFullTestDurationMs', 'longSleepMs',
  ]
  for (const key of numeric) {
    const value = settings[key]
    if (!Number.isFinite(value) || value <= 0) {
      warn(`config.${key} 非法(${JSON.stringify(value)})，退回默认 ${DEFAULTS[key]}`)
      settings[key] = DEFAULTS[key]
    }
  }
  if (!Number.isInteger(settings.emptyPollWarnCount) || settings.emptyPollWarnCount < 1) {
    settings.emptyPollWarnCount = DEFAULTS.emptyPollWarnCount
  }
  if (!Number.isInteger(settings.maxEditedFilesForCooldown) || settings.maxEditedFilesForCooldown < 0) {
    settings.maxEditedFilesForCooldown = DEFAULTS.maxEditedFilesForCooldown
  }
  for (const key of ['heavyTestPatterns', 'targetedTestPatterns', 'stressTestPatterns', 'editTools']) {
    if (!Array.isArray(settings[key])) settings[key] = DEFAULTS[key]
  }
  if (typeof settings.specificTargetPattern !== 'string') settings.specificTargetPattern = DEFAULTS.specificTargetPattern
  if (typeof settings.fullVerifyMarker !== 'string' || settings.fullVerifyMarker === '') {
    settings.fullVerifyMarker = DEFAULTS.fullVerifyMarker
  }
  if (typeof settings.logStatEnabled !== 'boolean') settings.logStatEnabled = DEFAULTS.logStatEnabled
  return settings
}

/** 编译正则列表；任何一条编译失败只丢这一条，不影响其余。 */
function compileAll(sources, warn, label) {
  const compiled = []
  for (const source of sources) {
    try {
      compiled.push(new RegExp(source, 'i'))
    } catch (error) {
      warn(`${label} 正则编译失败(${source})：${error && error.message}`)
    }
  }
  return compiled
}

/** 剥掉引号内容，避免把 `"=== C 盘 >1.5GB ==="` 之类字符串里的 `>` 当重定向。 */
function stripQuoted(command) {
  // 用等长空白替换，保证替换后的下标仍能映射回原命令（classifyTest 要按位置切段）。
  return command.replace(QUOTED_RE, (match) => ' '.repeat(match.length))
}

/** 去掉包住路径的引号与 PowerShell 反引号转义。 */
function unquote(token) {
  if (typeof token !== 'string') return ''
  let text = token.trim()
  if ((text.startsWith('"') && text.endsWith('"')) || (text.startsWith("'") && text.endsWith("'"))) {
    text = text.slice(1, -1)
  }
  return text.replace(/[`"']+$/u, '').replace(/^[`"']+/u, '')
}

/**
 * 从重定向操作符位置往后读一个目标 token，支持带引号的路径。
 * @param {string} command 原始命令
 * @param {number} at 第一个 `>` 的下标
 * @returns {{ path: string, end: number }|undefined} 目标路径与该 token 的结束下标
 */
function readRedirectTarget(command, at) {
  let index = at + 1
  if (command[index] === '>') index += 1
  while (index < command.length && /\s/u.test(command[index])) index += 1
  if (index >= command.length) return undefined
  const quote = command[index] === '"' || command[index] === "'" ? command[index] : null
  if (quote !== null) {
    let token = ''
    let cursor = index + 1
    while (cursor < command.length) {
      if (command[cursor] === quote) {
        // PowerShell 用重复引号做转义，命中即继续。
        if (command[cursor + 1] === quote) {
          token += quote
          cursor += 2
          continue
        }
        return { path: token, end: cursor + 1 }
      }
      token += command[cursor]
      cursor += 1
    }
    return { path: token, end: cursor }
  }
  let token = ''
  let cursor = index
  while (cursor < command.length && !/[\s;|&()]/u.test(command[cursor])) {
    token += command[cursor]
    cursor += 1
  }
  return token === '' ? undefined : { path: token, end: cursor }
}

/**
 * 提取命令里真实的文件重定向目标。用手写扫描器而不是正则，是因为必须区分
 * "引号内的 `>`" 与真正的重定向操作符，同时还要保留带引号路径里的空格。
 * @param {string} command 原始命令
 * @returns {{ path: string, kind: 'redirect'|'cmdlet' }[]} 去重后的目标
 */
function detectRedirects(command) {
  if (typeof command !== 'string' || command === '') return []
  const found = new Map()
  const consider = (rawPath, kind) => {
    const value = unquote(rawPath)
    // `$null` 是丢弃、变量是动态目标、`nul` 之类是设备名，都无法绑定成可 stat 的日志。
    if (value === '' || value === '$null' || /^\$/u.test(value) || /^[|;&]/u.test(value)) return
    if (DEVICE_TARGET_RE.test(value)) return
    if (!found.has(value)) found.set(value, kind)
  }

  let index = 0
  let quote = null
  while (index < command.length) {
    const char = command[index]
    if (quote !== null) {
      if (char === quote) {
        if (command[index + 1] === quote) {
          index += 2
          continue
        }
        quote = null
      }
      index += 1
      continue
    }
    if (char === "'" || char === '"') {
      quote = char
      index += 1
      continue
    }
    if (char === '*' && command[index + 1] === '>') {
      const target = readRedirectTarget(command, index + 1)
      if (target !== undefined) {
        consider(target.path, 'redirect')
        index = target.end
      } else {
        index += 2
      }
      continue
    }
    if (char === '>') {
      const previous = command[index - 1] ?? ' '
      const next = command[index + 1] ?? ' '
      // 只有 `N>&M` 是 fd 复制；`2>file` / `1>file` 是真正的落盘重定向，必须抓。
      // `=>`、`->`、`>=`、`<` 这些运算符仍然排除。
      if (next === '&' || next === '=' || /[=\-<:&]/u.test(previous)) {
        index += 1
        continue
      }
      const target = readRedirectTarget(command, index)
      if (target !== undefined) {
        consider(target.path, 'redirect')
        index = target.end
      } else {
        index += 1
      }
      continue
    }
    index += 1
  }

  // 先在"去掉字符串与注释"的等长掩码上定位语句，再从原命令同区间取 token，
  // 这样既能排除 `Write-Host 'use Out-File x.log'` / `# Out-File x.log` 的误报，
  // 又不会丢掉带引号的真实路径。
  const masked = stripQuoted(command).replace(/(?:^|\s)#[^\n]*/gu, (segment) => ' '.repeat(segment.length))
  for (const match of masked.matchAll(FILE_CMDLET_RE)) {
    // match[0] 含 cmdlet 名 + 参数段，cmdlet 名的长度是两者之差。
    const start = (match.index ?? 0) + (match[0].length - match[1].length)
    const raw = command.slice(start, start + match[1].length)
    const tokens = raw.match(/"[^"]*"|'[^']*'|[^\s]+/gu) ?? []
    let target
    for (let i = 0; i < tokens.length; i++) {
      if (/^-(?:FilePath|Path)$/iu.test(tokens[i])) {
        target = tokens[i + 1]
        break
      }
    }
    if (target === undefined) {
      // 跳过带值开关和它们的值（`-Encoding utf8`、`-Width 200`），第一个剩下的才是位置参数。
      for (let i = 0; i < tokens.length; i++) {
        if (/^-\w/u.test(tokens[i])) {
          if (CMDLET_VALUE_FLAGS.has(tokens[i].toLowerCase())) i += 1
          continue
        }
        target = tokens[i]
        break
      }
    }
    if (target !== undefined) consider(target, 'cmdlet')
  }
  return [...found.entries()].map(([path, kind]) => ({ path, kind }))
}

/** 从写死的休眠里抽出毫秒数；找不到返回 undefined。 */
function detectLongSleep(text, thresholdMs) {
  if (typeof text !== 'string' || text === '') return undefined
  const minutes = []
  // `-Seconds 320`、`-Seconds:320`、以及位置参数 `Start-Sleep 320` 都要抓。
  for (const match of text.matchAll(/Start-Sleep\s+-Seconds\s*:?\s*(\d+)/gi)) minutes.push(Number(match[1]) * 1000)
  for (const match of text.matchAll(/Start-Sleep\s+-Milliseconds\s*:?\s*(\d+)/gi)) minutes.push(Number(match[1]))
  for (const match of text.matchAll(/Start-Sleep\s+(\d+)\b/gi)) minutes.push(Number(match[1]) * 1000)
  for (const match of text.matchAll(/(?:^|[;&|(]\s*)sleep\s+(\d+)\b/gi)) minutes.push(Number(match[1]) * 1000)
  for (const match of text.matchAll(/setTimeout\s*\(\s*[^,]+,\s*(\d{3,})\s*\)/g)) minutes.push(Number(match[1]))
  const worst = minutes.filter((value) => Number.isFinite(value)).sort((a, b) => b - a)[0]
  return worst !== undefined && worst >= thresholdMs ? worst : undefined
}

/** 命令里是否读了环境变量——读了就说明休眠时长可配，不该被提醒。注释里的不算。 */
function readsEnv(text) {
  if (typeof text !== 'string') return false
  const code = text.replace(/(?:^|\s)#[^\n]*/gu, ' ')
  return /\$env:|\$Env:|process\.env|os\.environ|Get-ChildItem\s+(?:-Path\s+)?Env:/i.test(code)
}

/** 从 `write`/`edit` 的入参里取目标路径。 */
function editedPathsOf(toolName, args, editTools) {
  if (!editTools.includes(toolName) || args === null || typeof args !== 'object') return []
  const paths = []
  for (const key of ['file_path', 'filePath', 'path', 'absolute_path']) {
    if (typeof args[key] === 'string' && args[key] !== '') paths.push(args[key])
  }
  if (Array.isArray(args.edits)) {
    for (const edit of args.edits) {
      if (edit && typeof edit.file_path === 'string' && edit.file_path !== '') paths.push(edit.file_path)
    }
  }
  if (toolName === 'apply_patch' && typeof args.input === 'string') {
    for (const match of args.input.matchAll(/\*\*\* (?:Update|Add|Delete) File: (.+)/g)) paths.push(match[1].trim())
  }
  return [...new Set(paths)]
}

/** Map 容量上限：先删最早插入的，防止冷路径泄漏。 */
function pruneMap(map, max) {
  while (map.size > max) {
    const oldest = map.keys().next()
    if (oldest.done) return
    map.delete(oldest.value)
  }
}

/** 一条尾注的渲染器：把多行说明合并成一个 text block。 */
function annotationBlock(lines) {
  if (!lines.length) return undefined
  return { type: 'text', text: lines.join('\n') }
}

/**
 * 装载入口：把 install 包一层，保证装载期异常也不会把这一行插件打挂。
 * @param {import('@deepseek-ai/cordis').Context} ctx 插件上下文
 * @param {Record<string, unknown> | undefined} config patch 行传入的 config
 */
export function apply(ctx, config) {
  try {
    install(ctx, config)
  } catch (error) {
    try {
      ctx.logger?.warn?.('exec-guard: 装载失败，本行插件已降级为无护栏（工具执行不受影响）', error)
    } catch {
      /* 日志本身失败也不能向上抛 */
    }
  }
}

/**
 * 安装护栏。
 * @param {import('@deepseek-ai/cordis').Context} ctx 插件上下文
 * @param {Record<string, unknown> | undefined} config patch 行传入的 config
 */
function install(ctx, config) {
  /** 记录一条警告；日志本身失败也不允许影响主流程。 */
  const warn = (message, error) => {
    try {
      ctx.logger?.warn?.(`exec-guard: ${message}`, error)
    } catch {
      /* 忽略 */
    }
  }

  const settings = normalize(config, warn)
  const heavyPatterns = compileAll(settings.heavyTestPatterns, warn, 'heavyTestPatterns')
  const targetedPatterns = compileAll(settings.targetedTestPatterns, warn, 'targetedTestPatterns')
  const stressPatterns = compileAll(settings.stressTestPatterns, warn, 'stressTestPatterns')
  let specificTarget = undefined
  try {
    specificTarget = new RegExp(settings.specificTargetPattern, 'i')
  } catch (error) {
    warn('specificTargetPattern 编译失败，退回"无具体目标即全量"', error)
  }
  const longSleepThreshold = settings.longSleepMs

  /** 每次工具调用的 pre-execute 快照，post-execute 消费后删除。 */
  const preStates = new Map()
  /** jobId -> { startedAt, lastOutputAt, lastTotal, emptyPolls, log } */
  const jobStates = new Map()
  /** sessionId -> { edited:Set<string>, heavyCount, heavyTotalMs, lastHeavyAt, lastFullDurationMs } */
  const sessions = new Map()

  const sessionState = (agent) => {
    const id = agent && agent.id
    if (typeof id !== 'string') return undefined
    let state = sessions.get(id)
    if (state === undefined) {
      state = { edited: new Set(), heavyCount: 0, heavyTotalMs: 0, lastHeavyAt: 0, lastFullDurationMs: 0 }
      sessions.set(id, state)
      pruneMap(sessions, 200)
    }
    return state
  }

  /** 读 job 投影；未知/外来 job 会抛错，一律当作"读不到"。 */
  const jobView = (jobId, agent) => {
    try {
      if (typeof jobId !== 'string' || jobId === '') return undefined
      return ctx.jobs.get(jobId, agent && agent.id)
    } catch {
      return undefined
    }
  }

  /**
   * 采样调用者子树的步进基线。只读 `status` 与 `lastStepStartSeq`，
   * 不订阅 `agent/status`、不扫会话事件。
   */
  const snapshotActivity = async (agent, signal) => {
    const snapshot = { at: Date.now(), agents: new Map() }
    try {
      const registry = ctx.get('agents')
      if (!registry || !agent) return snapshot
      const collect = (candidate) => {
        if (!candidate) return
        let steps
        try {
          steps = registry.turnBoundaryOf?.(candidate.session)?.lastStepStartSeq
        } catch {
          steps = undefined
        }
        let status = 'unknown'
        try {
          status = candidate.status
        } catch {
          status = 'unknown'
        }
        if (typeof steps === 'number') snapshot.agents.set(candidate.id, { status, steps })
        else snapshot.agents.set(candidate.id, { status, steps: undefined })
      }
      collect(registry.get?.(agent.id))
      const subagents = ctx.get('subagents')
      if (subagents && typeof subagents.rootOf === 'function' && typeof subagents.listDescendants === 'function') {
        const root = subagents.rootOf(agent)
        const entries = await subagents.listDescendants(root.id, signal)
        for (const entry of Array.isArray(entries) ? entries : []) {
          if (!entry || entry.kind === 'diagnostic' || entry.mode !== 'continuable') continue
          collect(registry.get?.(entry.id))
        }
      }
    } catch (error) {
      warn('snapshotActivity 失败，活性尾注降级跳过', error)
    }
    return snapshot
  }

  /** 比较两次快照，得出"有几次 step 边界推进"。 */
  const diffActivity = (before, after) => {
    let delta = 0
    let compared = 0
    let running = 0
    let idle = 0
    for (const [id, next] of after.agents) {
      if (next.status === 'running') running++
      else if (next.status === 'idle') idle++
      const previous = before.agents.get(id)
      if (!previous || typeof previous.steps !== 'number' || typeof next.steps !== 'number') continue
      compared++
      if (next.steps > previous.steps) delta += next.steps - previous.steps
    }
    return { delta, compared, running, idle }
  }

  /** 解析 job_output 结果文本里的 body 与 status。 */
  const parseJobOutput = (text) => {
    if (typeof text !== 'string') return undefined
    const match = JOB_STATUS_RE.exec(text)
    if (!match) return undefined
    const body = text.slice(0, match.index)
    return { status: match[1], detail: match[2], empty: body.trim() === NO_OUTPUT || body.trim() === '' }
  }

  /** 是否命中全量/压测；返回 `{ heavy, stress }`。 */
  const classifyTest = (command) => {
    if (typeof command !== 'string' || command === '') return { heavy: false, stress: false }
    const stripped = stripQuoted(command)
    for (const pattern of stressPatterns) {
      if (pattern.test(stripped)) return { heavy: true, stress: true }
    }
    for (const pattern of heavyPatterns) {
      if (pattern.test(stripped)) return { heavy: true, stress: false }
    }
    for (const pattern of targetedPatterns) {
      const match = pattern.exec(stripped)
      if (!match) continue
      // 只看 runner 之后、第一个管道/分号/重定向之前的参数段：
      // 否则 `node --test 2>&1 | Tee-Object -FilePath logs/regression.test.mjs.log`
      // 会因为日志路径里带 `tests/`/`*.test.mjs` 而被误判成"指定了具体测试"。
      const segment = command.slice(match.index + match[0].length).split(/[|;>]/u)[0]
      // `-k` / `--test-name-pattern` / `--grep` / `--filter` 这类缩小范围的开关同样不算全量。
      const narrowed = /(?:-k\s|--test-name-pattern|--grep\b|--filter\b)/iu.test(segment)
      const targeted = narrowed || (specificTarget !== undefined && specificTarget.test(segment))
      return { heavy: !targeted, stress: false }
    }
    return { heavy: false, stress: false }
  }

  /** 把重定向目标绑到 jobId 上，供后续 `job_output` 探活。 */
  const bindRedirectLog = async (jobId, targets, agent) => {
    if (!jobId || targets.length === 0) return undefined
    const state = jobStates.get(jobId) || { startedAt: Date.now(), lastOutputAt: Date.now(), lastTotal: 0, emptyPolls: 0 }
    jobStates.set(jobId, state)
    pruneMap(jobStates, 500)
    const first = targets[0]
    let cwd
    try {
      // Session 暴露的是 header（dsh-session/src/index.ts:583）；meta 只是创建会话的入参，
      // 运行时对象上没有 meta.cwd，readme 里那套写法会让探活永远拿不到基准目录。
      cwd = agent?.session?.header?.cwd
    } catch {
      cwd = undefined
    }
    try {
      const target = await ctx.fs.resolve(first.path, cwd === undefined ? undefined : { cwd })
      state.log = { target, display: first.path, lastSize: undefined, lastSizeAt: Date.now(), lastVersion: undefined }
    } catch (error) {
      warn(`日志路径解析失败，跳过探活：${first.path}`, error)
      return undefined
    }
    return first.path
  }

  /** 对绑定的日志做一次 stat 探活，返回模型可见的一行事实。 */
  const probeLog = async (state) => {
    if (!settings.logStatEnabled || !state || !state.log) return undefined
    const entry = state.log
    try {
      const info = await ctx.fs.stat(entry.target)
      if (info === undefined) {
        return `[log: ${basenameOf(entry.display)} 不存在]`
      }
      const size = typeof info.size === 'number' ? info.size : 0
      const now = Date.now()
      if (entry.lastSize !== size || entry.lastVersion !== info.version) {
        entry.lastSize = size
        entry.lastVersion = info.version
        entry.lastSizeAt = now
      }
      const idleSeconds = Math.max(0, Math.round((now - entry.lastSizeAt) / 1000))
      return `[log: ${basenameOf(entry.display)} size=${size}B, growth=${entry.lastSizeAt === now ? 'just now' : `${idleSeconds}s ago`}]`
    } catch (error) {
      warn('日志 stat 失败，跳过探活', error)
      return undefined
    }
  }

  // ---------------------------------------------------------------- pre-execute
  ctx.on('tools/pre-execute', async (exec, next) => {
    try {
      const decision = await guardPre(exec)
      if (decision !== undefined) return decision
    } catch (error) {
      warn('pre-execute 异常，放行', error)
    }
    return next()
  })

  /**
   * pre-execute 主逻辑：只产出"拒绝"或"快照"。
   * @returns {Promise<{kind:'deny', reason:string}|undefined>} 拒绝决定或 undefined（继续）
   */
  async function guardPre(exec) {
    if (!exec || typeof exec.name !== 'string') return undefined
    const args = exec.arguments && typeof exec.arguments === 'object' ? exec.arguments : {}
    const state = sessionState(exec.agent)

    if (exec.name === 'wait_agent') {
      const timeout = Number(args.timeout_ms ?? 30000)
      const limit = settings.waitAgentMaxMs
      if (Number.isFinite(timeout) && timeout > limit) {
        return {
          kind: 'deny',
          reason: `单次 wait_agent 上限为 ${Math.round(limit / 1000)}s，请调小 timeout_ms 或先并行处理其他独立任务。`,
        }
      }
      preStates.set(exec.callId, { kind: 'wait', snapshot: await snapshotActivity(exec.agent, exec.signal), at: Date.now() })
      pruneMap(preStates, 500)
      return undefined
    }

    if (exec.name === 'job_output') {
      const jobId = typeof args.job_id === 'string' ? args.job_id : ''
      const now = Date.now()
      const view = jobView(jobId, exec.agent)
      // 已终态的 job 会立即返回，不该为一个不会阻塞的调用发 deny 白丢一次往返。
      const settled = view !== undefined && TERMINAL.has(view.status)
      // 官方工具的 waitCap 默认 600s，而 profile 里按 id 覆盖 `tool-jobs` 配置并不可靠
      // （实测对该行打 patch 后仍然等满 131s/30s，说明覆盖没落到活动的插件实例上）。
      // 所以这里主动兜住上限：只拦真正会阻塞的 wait===true，超限直接 deny 让模型自己调小。
      const requested = Number(args.timeout_ms)
      if (!settled && args.wait === true && Number.isFinite(requested) && requested > settings.jobOutputMaxMs) {
        return {
          kind: 'deny',
          reason: `单次 job_output 等待上限为 ${Math.round(settings.jobOutputMaxMs / 1000)}s，`
            + '请调小 timeout_ms 重试（不传则按默认短等待走）。',
        }
      }
      let jobState = jobStates.get(jobId)
      if (jobState === undefined) {
        jobState = { startedAt: view?.startedAt ?? now, lastOutputAt: now, lastTotal: 0, emptyPolls: 0 }
        jobStates.set(jobId, jobState)
        pruneMap(jobStates, 500)
      } else if (view && typeof view.startedAt === 'number') {
        jobState.startedAt = view.startedAt
      }
      // 基线取"上一次轮询记录的 total"，而不是本次调用开始时的 total：
      // 后者已经把本轮新产出的字节算进去了，会让 deltaBytes 永远为 0。
      preStates.set(exec.callId, { kind: 'job', jobId, beforeTotal: jobState.lastTotal, at: now })
      pruneMap(preStates, 500)
      return undefined
    }

    if (exec.name === 'pwsh') {
      const command = typeof args.command === 'string' ? args.command : ''
      if (command.includes(settings.fullVerifyMarker)) return undefined
      const verdict = classifyTest(command)
      if (!verdict.heavy) return undefined
      const lastDuration = state ? state.lastFullDurationMs : 0
      const editedCount = state ? state.edited.size : 0
      const sinceLast = state && state.lastHeavyAt ? (Date.now() - state.lastHeavyAt) / 1000 : Infinity
      const cooldownHit = state !== undefined
        && state.lastHeavyAt > 0
        && lastDuration >= settings.minFullTestDurationMs
        && Date.now() - state.lastHeavyAt < settings.fullTestCooldownMs
        && editedCount <= settings.maxEditedFilesForCooldown
      // 压测无条件拦（它本身就是重复执行）；全量测试按耗时+间隔+改动面三重判据。
      // 两者文案必须分开：压测不吃"改动面"这个条件，混在一起会让模型误以为改得少就能放行。
      if (verdict.stress) {
        return {
          kind: 'deny',
          reason: '压测一律需要显式放行：请在命令末尾加上 '
            + `${settings.fullVerifyMarker} 重试。按工作流规范，迭代期先跑受影响的单个测试文件，`
            + '把多轮压测留到收口前集中执行。',
        }
      }
      if (cooldownHit) {
        const files = state ? [...state.edited].slice(0, 5) : []
        const fileText = files.length ? files.join(', ') : '无'
        return {
          kind: 'deny',
          reason: `距上次全量仅 ${Math.round(sinceLast)} 秒且仅改动 ${editedCount} 个文件（${fileText}）。`
            + '按工作流规范，迭代期请先运行受影响的单个测试文件；若当前为最终收口验收，'
            + `请在命令末尾加上 ${settings.fullVerifyMarker} 重试。`,
        }
      }
      preStates.set(exec.callId, { kind: 'pwsh', at: Date.now(), heavy: verdict.heavy, stress: verdict.stress, command })
      pruneMap(preStates, 500)
      return undefined
    }

    return undefined
  }

  // --------------------------------------------------------------- post-execute
  ctx.on('tools/post-execute', async (exec, result, next) => {
    const decision = await next()
    try {
      const lines = await guardPost(exec, result)
      if (!lines.length) return decision
      // 只在"接受"语义下追加；block/替换由别的策略负责，不抢它的决定。
      // 用 Object.hasOwn 而不是 !== undefined：别的插件返回 `{kind:'accept', value: undefined}`
      // （own property 存在）时，再补 content 会构造出 pipeline 拒绝的非法决策。
      if (!decision || decision.kind !== 'accept' || Object.hasOwn(decision, 'value')) return decision
      const base = Array.isArray(decision.content) ? decision.content : result?.content
      if (!Array.isArray(base)) return decision
      const block = annotationBlock(lines)
      if (block === undefined) return decision
      // 官方 finalizeContent 只在"恰好一个 text block"时做 outputLimitBytes 截断
      // （dsh-tool-jobs/src/index.ts:184-198），所以能合并进原块就绝不新开块。
      if (base.length === 1 && base[0] !== null && typeof base[0] === 'object'
        && base[0].type === 'text' && typeof base[0].text === 'string') {
        return { ...decision, content: [{ type: 'text', text: `${base[0].text}\n${block.text}` }] }
      }
      return { ...decision, content: [...base, block] }
    } catch (error) {
      warn('post-execute 异常，放行原结果', error)
      return decision
    }
  })

  /**
   * post-execute 主逻辑：只产出"要追加的文本行"。
   * @returns {Promise<string[]>} 0 到多条事实尾注
   */
  async function guardPost(exec, result) {
    if (!exec || typeof exec.name !== 'string') return []
    if (result && result.isError === true) return []
    const args = exec.arguments && typeof exec.arguments === 'object' ? exec.arguments : {}
    const text = Array.isArray(result?.content)
      ? result.content.map((block) => (block && typeof block.text === 'string' ? block.text : '')).join('')
      : ''
    const lines = []
    const pre = preStates.get(exec.callId)
    if (pre !== undefined) preStates.delete(exec.callId)
    const state = sessionState(exec.agent)

    // ---- A2: wait_agent 活性差值 ----
    if (exec.name === 'wait_agent' && pre && pre.kind === 'wait') {
      let parsed
      try {
        parsed = JSON.parse(text.trim())
      } catch {
        parsed = undefined
      }
      if (parsed && parsed.timedOut === true) {
        const after = await snapshotActivity(exec.agent, undefined)
        const diff = diffActivity(pre.snapshot, after)
        const elapsed = Math.max(1, Math.round((after.at - pre.at) / 1000))
        const status = diff.running + diff.idle > 0 ? `running=${diff.running}/idle=${diff.idle}` : 'unknown'
        // 一次比较都没成功时（拿不到 lastStepStartSeq）不能断言"没有进展"。
        const noProgress = diff.compared > 0 && diff.delta === 0 ? ' (no step progress observed)' : ''
        lines.push(`[exec-guard: subagent status=${status}, seqDelta=+${diff.delta} (during ${elapsed}s wait)]${noProgress}`)
      }
    }

    // ---- A3: pwsh 重定向 → 日志绑定 + 提示 ----
    if (exec.name === 'pwsh') {
      const command = typeof args.command === 'string' ? args.command : ''
      const started = JOB_STARTED_RE.exec(text)
      const targets = detectRedirects(command)
      if (started && targets.length > 0) {
        const jobId = started[1]
        const bound = await bindRedirectLog(jobId, targets, exec.agent)
        if (bound !== undefined) {
          const others = targets.length > 1 ? `（另有 ${targets.length - 1} 处重定向）` : ''
          lines.push(`[exec-guard: 检测到输出重定向至 ${bound}${others}，后台 job 增量输出可能不可见，后续轮询将自动附带该文件大小与修改时间]`)
        }
      }
      // ---- B3: 重型测试成本账单 ----
      if (pre && pre.kind === 'pwsh' && pre.heavy) {
        const duration = Date.now() - pre.at
        if (state) {
          state.heavyCount += 1
          state.heavyTotalMs += duration
          state.lastHeavyAt = Date.now()
          // 只有真的跑满阈值的才算"上一次全量"；否则一次被误判成全量的 2s 快命令
          // 会把冷却判据清零，让后续重复全量漏拦。
          if (duration >= settings.minFullTestDurationMs) state.lastFullDurationMs = duration
          state.edited.clear()
        }
        if (duration >= settings.minFullTestDurationMs) {
          const totalMinutes = state ? (state.heavyTotalMs / 60000).toFixed(1) : '?'
          const count = state ? state.heavyCount : 1
          lines.push(`[exec-guard: 本次全量/压测耗时 ${(duration / 1000).toFixed(1)}s | 本会话累计 ${count} 次，共 ${totalMinutes} min]`)
        }
      }
      // ---- B4: 硬编码长休眠 ----
      // 先剥引号，避免 `Write-Host 'Start-Sleep -Seconds 320'` 这类字符串被误报。
      const sleepMs = detectLongSleep(stripQuoted(command), longSleepThreshold)
      if (sleepMs !== undefined && !readsEnv(stripQuoted(command))) {
        lines.push(`[exec-guard: 命令内有写死休眠 ${(sleepMs / 1000).toFixed(0)}s 且未读取环境变量，建议改为可配 + 10~15s 心跳打印]`)
      }
    }

    // ---- A4: job_output 遥测 ----
    if (exec.name === 'job_output') {
      const jobId = typeof args.job_id === 'string' ? args.job_id : ''
      const parsed = parseJobOutput(text)
      const jobState = jobStates.get(jobId)
      if (parsed && jobState) {
        const view = jobView(jobId, exec.agent)
        const afterTotal = typeof view?.output?.total === 'number' ? view.output.total : undefined
        const beforeTotal = pre && pre.kind === 'job' ? pre.beforeTotal : 0
        // `beforeTotal` 是上一次轮询记录的 total；差值即"本轮新看到的字节"。
        const delta = typeof afterTotal === 'number' ? Math.max(0, afterTotal - (beforeTotal ?? 0)) : 0
        const now = Date.now()
        if (delta > 0) {
          jobState.lastOutputAt = now
        }
        if (typeof afterTotal === 'number') jobState.lastTotal = afterTotal
        const stillRunning = !TERMINAL.has(parsed.status)
        // 未观测到 total 时既不能说"没有新输出"，也不能推进空轮询计数。
        if (typeof afterTotal === 'number') {
          jobState.emptyPolls = delta === 0 && stillRunning ? jobState.emptyPolls + 1 : 0
        }
        const elapsed = Math.max(0, Math.round((now - jobState.startedAt) / 1000))
        const silent = Math.max(0, Math.round((now - jobState.lastOutputAt) / 1000))
        const observed = typeof afterTotal === 'number'
        const parts = [`elapsed=${elapsed}s`, `silent=${silent}s`]
        if (observed) {
          parts.push(`deltaBytes=${delta}`, `emptyPolls=${jobState.emptyPolls}`)
        } else {
          // 读不到 job 投影时不能把"没观测到"说成"没有新输出"。
          parts.push('output=unknown')
        }
        const longSilent = silent * 1000 >= settings.silentWarnMs
        const manyEmpty = observed && jobState.emptyPolls >= settings.emptyPollWarnCount
        const tail = parsed.empty && stillRunning && (longSilent || manyEmpty)
          ? ' 可结合进程/日志状态判断是否继续等待'
          : ''
        lines.push(`[exec-guard: ${parts.join(', ')}]${tail}`)
        const logLine = await probeLog(jobState)
        if (logLine !== undefined) lines.push(logLine)
        if (TERMINAL.has(parsed.status)) jobStates.delete(jobId)
      }
    }

    // ---- B1: 变更记账 + 写入侧的硬编码休眠扫描 ----
    if (state) {
      const paths = editedPathsOf(exec.name, args, settings.editTools)
      for (const path of paths) state.edited.add(path)
      if (paths.length > 0) {
        const content = typeof args.content === 'string' ? args.content : typeof args.new_string === 'string' ? args.new_string : ''
        const sleepMs = detectLongSleep(stripQuoted(content), longSleepThreshold)
        if (sleepMs !== undefined && !readsEnv(stripQuoted(content))) {
          lines.push(`[exec-guard: 写入内容含写死休眠 ${(sleepMs / 1000).toFixed(0)}s 且未读取环境变量，建议改为可配 + 10~15s 心跳打印]`)
        }
      }
    }

    return lines
  }

  // 会话结束即释放该会话的记账，避免长跑进程里累积。
  ctx.on('agent/disposed', ({ agent } = {}) => {
    try {
      if (agent && typeof agent.id === 'string') sessions.delete(agent.id)
    } catch (error) {
      warn('agent/disposed 清理失败', error)
    }
  })
}

/** 取路径最后一段，兼容 Windows/POSIX 分隔符。 */
function basenameOf(value) {
  if (typeof value !== 'string' || value === '') return '(unknown)'
  const trimmed = value.replace(/[\\/]+$/u, '')
  const index = Math.max(trimmed.lastIndexOf('\\'), trimmed.lastIndexOf('/'))
  return index >= 0 ? trimmed.slice(index + 1) : trimmed
}

/** 仅供单元测试使用的内部函数；loader 只读 name/inject/Config/apply。 */
export const __internals = {
  detectRedirects,
  detectLongSleep,
  readsEnv,
  editedPathsOf,
  stripQuoted,
  basenameOf,
  settingsDefaults: DEFAULTS,
}
