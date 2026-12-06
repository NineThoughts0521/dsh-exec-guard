/**
 * exec-guard 单元测试（node --test）。
 *
 * 覆盖：重定向正则（8 条真实样本）、wait_agent 超限/放行、job_output 遥测与日志探活、
 * verify-guard 冷却/放行/长休眠、以及三路 Fail-Open 兜底。
 * 运行：node --test
 */
import test from 'node:test'
import assert from 'node:assert/strict'

import { apply, __internals } from '../index.js'

const {
  detectRedirects,
  detectLongSleep,
  readsEnv,
  editedPathsOf,
  stripQuoted,
  basenameOf,
} = __internals

// ---------------------------------------------------------------- 测试脚手架

/** 造一个最小 cordis 上下文；只实现插件真正用到的接口。 */
function makeCtx(options = {}) {
  const handlers = new Map()
  const warnings = []
  const services = { agents: options.agents, subagents: options.subagents }
  const jobs = options.jobs ?? { get: () => undefined }
  const fs = options.fs ?? {
    resolve: async (path) => ({ path }),
    stat: async () => undefined,
  }
  const ctx = {
    jobs,
    fs,
    on(event, handler) {
      handlers.set(event, handler)
      return () => handlers.delete(event)
    },
    get(name) {
      const value = services[name]
      if (value instanceof Error) throw value
      return value
    },
    logger: { warn: (message) => warnings.push(String(message)) },
  }
  return { ctx, handlers, warnings, services }
}

/** 装好插件并返回触发器。 */
function boot(config) {
  const booted = makeCtx(config)
  apply(booted.ctx, config.config)
  const pre = (exec) => booted.handlers.get('tools/pre-execute')(exec, async () => ({ kind: 'allow' }))
  const post = (exec, result) => booted.handlers.get('tools/post-execute')(exec, result, async () => ({ kind: 'accept' }))
  return { ...booted, pre, post }
}

let callSeq = 0
/** 造一条工具调用。 */
function exec(name, args, agent = { id: 'session-test', session: { header: { cwd: 'C:\\proj' } } }) {
  return { name, arguments: args, agent, callId: `call-${++callSeq}`, signal: undefined, rootCallId: `call-${callSeq}` }
}

/** 把 post-execute 的返回 content 摊平成文本。 */
function textOf(decision) {
  return (decision?.content ?? []).map((block) => block.text ?? '').join('\n')
}

// ------------------------------------------------------------ A3 重定向正则

test('重定向正则：8 条真实样本全部判对（7 负 1 正）', () => {
  const samples = [
    // 1) 2>&1 + Tee-Object（Tee 有回显，不算丢失输出）
    ['pnpm test 2>&1 | Tee-Object -FilePath logs\\baseline-test.log; Write-Host "EXITCODE=$LASTEXITCODE"', []],
    // 2) 唯一要抓的正例：全量重定向到文件
    [
      `pwsh -NoLogo -NoProfile -ExecutionPolicy Bypass -File scripts\\probe.ps1 *> logs\\probe-result.log; Write-Host "EXIT=$LASTEXITCODE"`,
      [{ path: 'logs\\probe-result.log', kind: 'redirect' }],
    ],
    // 3) Out-File 目标是变量，静态无法绑定
    ['$log = Join-Path $env:USERPROFILE \'logs\\t0.log\'; "=== x ===" | Out-File -FilePath $log -Encoding utf8', []],
    // 4) `>` 出现在双引号字符串里 + `-gt` 比较符
    ['"=== C 盘 >1.5GB 单文件（Top 40） ===" ; Get-ChildItem C:\\ -Recurse | Where-Object { $_.Length -gt 1.5GB }', []],
    // 5) $null 赋值 + 2>&1 fd 复制
    ['$env:APP_CDN_BYPASS = $null; $env:APP_DECOUPLE = $null; uv run python bench.py 2>&1', []],
    // 6) curl 的 -o 落盘但不是 shell 重定向符
    ['curl.exe -L --fail --retry 3 --connect-timeout 20 -o "$dl\\ghidra.zip" "https://github.com/NationalSecurityAgency/ghidra"', []],
    // 7) 管道到 cmdlet，不落盘
    ['node --max-old-space-size=6144 analyze5.js "C:\\x.zstd" 2>&1 | Out-String -Width 400', []],
    // 8) 纯赋值 + 管道
    ['$ErrorActionPreference=\'SilentlyContinue\'; $out = \'C:\\scan.txt\'; Get-ChildItem C:\\ | Select-Object Name', []],
  ]
  assert.equal(samples.length, 8)
  for (const [command, expected] of samples) {
    assert.deepEqual(detectRedirects(command), expected, `样本判错：${command.slice(0, 60)}`)
  }
})

test('重定向正则：真实落盘全部抓到', () => {
  const real = `pwsh -NoLogo -NoProfile -ExecutionPolicy Bypass -File scripts\\probe.ps1 *> logs\\probe-result.log; Write-Host "EXIT=$LASTEXITCODE"`
  assert.deepEqual(detectRedirects(real).map((hit) => hit.path), ['logs\\probe-result.log'])

  assert.deepEqual(detectRedirects('pnpm build > out.log').map((hit) => hit.path), ['out.log'])
  assert.deepEqual(detectRedirects('pnpm build >> out.log 2>&1').map((hit) => hit.path), ['out.log'])
  assert.deepEqual(detectRedirects('pwsh -File a.ps1 *> run.log').map((hit) => hit.path), ['run.log'])
  assert.deepEqual(detectRedirects('"x" | Out-File -FilePath "C:\\logs\\a b.log"').map((hit) => hit.path), ['C:\\logs\\a b.log'])
})

test('重定向正则：剥离引号后不残留字符串内容', () => {
  assert.equal(stripQuoted('"=== > x ===" ping').includes('>'), false)
  assert.equal(detectRedirects('echo "=> =>"').length, 0)
  assert.equal(detectRedirects('if (a >= b) { echo 1 }').length, 0)
})

// ---------------------------------------------------- A1 wait_agent 超限拦截

test('wait_agent 超限 deny，未超限放行', async () => {
  const harness = boot({})
  const denied = await harness.pre(exec('wait_agent', { timeout_ms: 300000 }))
  assert.equal(denied.kind, 'deny')
  assert.match(denied.reason, /上限为 180s/)
  assert.match(denied.reason, /并行处理其他独立任务/)

  const allowed = await harness.pre(exec('wait_agent', { timeout_ms: 120000 }))
  assert.deepEqual(allowed, { kind: 'allow' })

  // 不传 timeout_ms 时默认 30s，远低于上限
  assert.deepEqual(await harness.pre(exec('wait_agent', {})), { kind: 'allow' })
})

// ------------------------------------------- A2 wait_agent 活性差值尾注

test('wait_agent 超时返回时附 seqDelta 事实尾注', async () => {
  let stepSeq = 3
  const agents = {
    get: () => ({ id: 'session-test', status: 'running', session: {} }),
    turnBoundaryOf: () => ({ lastStepStartSeq: stepSeq }),
  }
  const harness = boot({ agents })

  const call = exec('wait_agent', { timeout_ms: 180000 })
  assert.deepEqual(await harness.pre(call), { kind: 'allow' })

  stepSeq = 7
  const out = await harness.post(call, { isError: false, content: [{ type: 'text', text: '{"timedOut":true}' }] })
  const body = textOf(out)
  assert.match(body, /\[exec-guard: subagent status=running=1\/idle=0, seqDelta=\+4 \(during \d+s wait\)\]/)
  assert.doesNotMatch(body, /no step progress observed/)
})

test('wait_agent seqDelta 为 0 时标注无进展；timedOut:false 不加尾注', async () => {
  const agents = {
    get: () => ({ id: 'session-test', status: 'idle', session: {} }),
    turnBoundaryOf: () => ({ lastStepStartSeq: 5 }),
  }
  const harness = boot({ agents })

  const idleCall = exec('wait_agent', { timeout_ms: 60000 })
  await harness.pre(idleCall)
  const idleOut = await harness.post(idleCall, { isError: false, content: [{ type: 'text', text: '{"timedOut":true}' }] })
  assert.match(textOf(idleOut), /seqDelta=\+0/)
  assert.match(textOf(idleOut), /no step progress observed/)

  const okCall = exec('wait_agent', { timeout_ms: 60000 })
  await harness.pre(okCall)
  const okOut = await harness.post(okCall, { isError: false, content: [{ type: 'text', text: '{"timedOut":false}' }] })
  assert.equal(textOf(okOut), '')
})

// ------------------------------------------------ A3 pwsh 重定向绑定与提示

test('pwsh 后台 + 真实重定向 → 绑定日志并提示', async () => {
  const harness = boot({})
  const call = exec('pwsh', { command: 'pwsh -File probe.ps1 *> run.log' })
  await harness.pre(call)
  const out = await harness.post(call, { isError: false, content: [{ type: 'text', text: 'started background job pwsh-abc' }] })
  assert.match(textOf(out), /检测到输出重定向至 run\.log/)
})

test('pwsh 前台（未启动后台 job）不提示重定向', async () => {
  const harness = boot({})
  const call = exec('pwsh', { command: 'pnpm build > out.log' })
  await harness.pre(call)
  const out = await harness.post(call, { isError: false, content: [{ type: 'text', text: 'exit code: 0' }] })
  assert.doesNotMatch(textOf(out), /输出重定向/)
})

// ------------------------------------------------------ A4 job_output 遥测

test('job_output 超限等待被 deny，合规等待放行', async () => {
  const now = Date.now()
  const job = { id: 'j1', startedAt: now - 200000, status: 'running', output: { total: 0 } }
  const jobs = { get: () => job }
  const harness = boot({ jobs })

  // 官方 waitCap 默认 600s，profile 覆盖不可靠，插件主动兜住上限
  const denied = await harness.pre(exec('job_output', { job_id: 'j1', wait: true, timeout_ms: 600000 }))
  assert.equal(denied.kind, 'deny')
  assert.match(denied.reason, /等待上限为 120s/)
  assert.match(denied.reason, /调小 timeout_ms/)

  // 非阻塞读不受上限约束（wait 未传即不阻塞）
  assert.deepEqual(await harness.pre(exec('job_output', { job_id: 'j1', timeout_ms: 600000 })), { kind: 'allow' })

  const ok = exec('job_output', { job_id: 'j1', wait: true, timeout_ms: 120000 })
  assert.deepEqual(await harness.pre(ok), { kind: 'allow' })
  const out = await harness.post(ok, { isError: false, content: [{ type: 'text', text: '(no new output)\n[status: running]' }] })
  const body = textOf(out)
  assert.match(body, /emptyPolls=1/)
  assert.match(body, /deltaBytes=0/)
  assert.doesNotMatch(body, /clampedTo/)
  // 第一次空轮询未达 emptyPollWarnCount=2，不应出现"可结合…判断"的引导语
  assert.doesNotMatch(body, /可结合进程\/日志状态判断是否继续等待/)

  // 连续第二次空轮询达到阈值，才给引导语
  const again = exec('job_output', { job_id: 'j1', wait: true, timeout_ms: 120000 })
  await harness.pre(again)
  const out2 = await harness.post(again, { isError: false, content: [{ type: 'text', text: '(no new output)\n[status: running]' }] })
  assert.match(textOf(out2), /emptyPolls=2/)
  assert.match(textOf(out2), /可结合进程\/日志状态判断是否继续等待/)
})

test('job_output 有新输出时清零空轮询并更新 silent', async () => {
  const now = Date.now()
  let total = 0
  const jobs = { get: () => ({ id: 'j2', startedAt: now - 60000, status: 'running', output: { total } }) }
  const harness = boot({ jobs })

  const call1 = exec('job_output', { job_id: 'j2', wait: true })
  await harness.pre(call1)
  await harness.post(call1, { isError: false, content: [{ type: 'text', text: '(no new output)\n[status: running]' }] })

  total = 512
  const call2 = exec('job_output', { job_id: 'j2', wait: true })
  await harness.pre(call2)
  const out = await harness.post(call2, { isError: false, content: [{ type: 'text', text: 'hello\n[status: running]' }] })
  assert.match(textOf(out), /deltaBytes=512/)
  assert.match(textOf(out), /emptyPolls=0/)
})

test('job_output 终态时清理内存记录', async () => {
  const now = Date.now()
  const jobs = { get: () => ({ id: 'j3', startedAt: now, status: 'completed', output: { total: 10 } }) }
  const harness = boot({ jobs })
  const call = exec('job_output', { job_id: 'j3', wait: true })
  await harness.pre(call)
  const out = await harness.post(call, { isError: false, content: [{ type: 'text', text: 'done\n[status: completed, exit code: 0]' }] })
  assert.match(textOf(out), /elapsed=/)
})

test('重定向日志 stat 探活尾注', async () => {
  let size = 0
  const fs = {
    resolve: async (path) => ({ path }),
    stat: async () => ({ version: `v${size}`, type: 'file', size }),
  }
  const now = Date.now()
  const jobs = { get: () => ({ id: 'pwsh-abc', startedAt: now - 30000, status: 'running', output: { total: 0 } }) }
  const harness = boot({ jobs, fs })

  const pwshCall = exec('pwsh', { command: 'pwsh -File probe.ps1 *> run.log' })
  await harness.pre(pwshCall)
  await harness.post(pwshCall, { isError: false, content: [{ type: 'text', text: 'started background job pwsh-abc' }] })

  size = 4096
  const jobCall = exec('job_output', { job_id: 'pwsh-abc', wait: true })
  await harness.pre(jobCall)
  const out = await harness.post(jobCall, { isError: false, content: [{ type: 'text', text: '(no new output)\n[status: running]' }] })
  assert.match(textOf(out), /\[log: run\.log size=4096B, growth=just now\]/)
})

// -------------------------------------------------------- B 验证粒度护栏

test('verify-guard：全量冷却拦截、# full-verify 放行、改动面过大放行', async () => {
  const realNow = Date.now
  let clock = 1_000_000
  Date.now = () => clock
  try {
    const harness = boot({})
    const agent = { id: 'session-verify', session: { header: { cwd: 'C:\\proj' } } }

    // 1) 首次全量：放行，跑 20s
    const first = exec('pwsh', { command: 'pnpm test' }, agent)
    assert.deepEqual(await harness.pre(first), { kind: 'allow' })
    clock += 20000
    const firstOut = await harness.post(first, { isError: false, content: [{ type: 'text', text: 'all pass' }] })
    assert.match(textOf(firstOut), /本次全量\/压测耗时 20\.0s \| 本会话累计 1 次/)

    // 2) 改 2 个文件
    for (const file of ['src/a.ts', 'src/b.ts']) {
      const editCall = exec('edit', { file_path: file }, agent)
      await harness.pre(editCall)
      await harness.post(editCall, { isError: false, content: [{ type: 'text', text: 'ok' }] })
    }

    // 3) 5 秒后再跑全量 → 拦截
    clock += 5000
    const blocked = await harness.pre(exec('pwsh', { command: 'pnpm test' }, agent))
    assert.equal(blocked.kind, 'deny')
    assert.match(blocked.reason, /仅 5 秒且仅改动 2 个文件（src\/a\.ts, src\/b\.ts）/)
    assert.match(blocked.reason, /# full-verify 重试/)

    // 4) 带放行口令 → 通过
    const bypass = await harness.pre(exec('pwsh', { command: 'pnpm test # full-verify' }, agent))
    assert.deepEqual(bypass, { kind: 'allow' })

    // 5) 再改 2 个文件（累计 4 > 3）→ 视为合理重跑，放行
    for (const file of ['src/c.ts', 'src/d.ts']) {
      const editCall = exec('edit', { file_path: file }, agent)
      await harness.pre(editCall)
      await harness.post(editCall, { isError: false, content: [{ type: 'text', text: 'ok' }] })
    }
    assert.deepEqual(await harness.pre(exec('pwsh', { command: 'pnpm test' }, agent)), { kind: 'allow' })

    // 6) 单文件测试不算重型，任何时候都放行
    assert.deepEqual(await harness.pre(exec('pwsh', { command: 'node --test tests/a.test.mjs' }, agent)), { kind: 'allow' })
  } finally {
    Date.now = realNow
  }
})

test('verify-guard：2 秒跑完的小项目不误拦', async () => {
  const realNow = Date.now
  let clock = 2_000_000
  Date.now = () => clock
  try {
    const harness = boot({})
    const agent = { id: 'session-small', session: { header: { cwd: 'C:\\small' } } }

    const first = exec('pwsh', { command: 'pnpm test' }, agent)
    await harness.pre(first)
    clock += 2000
    await harness.post(first, { isError: false, content: [{ type: 'text', text: 'pass' }] })

    clock += 1000
    assert.deepEqual(await harness.pre(exec('pwsh', { command: 'pnpm test' }, agent)), { kind: 'allow' })
  } finally {
    Date.now = realNow
  }
})

test('verify-guard：不带文件参数的 node --test 视为全量并拦截', async () => {
  const realNow = Date.now
  let clock = 3_000_000
  Date.now = () => clock
  try {
    const harness = boot({})
    const agent = { id: 'session-node', session: { header: { cwd: 'C:\\proj' } } }

    const first = exec('pwsh', { command: 'node --test' }, agent)
    await harness.pre(first)
    clock += 30000
    await harness.post(first, { isError: false, content: [{ type: 'text', text: 'pass' }] })

    clock += 2000
    const blocked = await harness.pre(exec('pwsh', { command: 'node --test' }, agent))
    assert.equal(blocked.kind, 'deny')
  } finally {
    Date.now = realNow
  }
})

test('verify-guard：压测命令无条件拦截（需 # full-verify 放行）', async () => {
  const harness = boot({})
  const agent = { id: 'session-stress', session: { header: { cwd: 'C:\\proj' } } }
  const blocked = await harness.pre(exec('pwsh', { command: '1..3 | ForEach-Object { pnpm test:stress }' }, agent))
  assert.equal(blocked.kind, 'deny')
  // 压测文案不吃"改动面"条件，必须明确要求口令
  assert.match(blocked.reason, /压测一律需要显式放行/)
  assert.match(blocked.reason, /# full-verify/)
  assert.doesNotMatch(blocked.reason, /Infinity/)
  assert.deepEqual(await harness.pre(exec('pwsh', { command: 'pnpm test:stress # full-verify' }, agent)), { kind: 'allow' })
})

// -------------------------------------------------------- B4 长休眠检测

test('长休眠检测：命中 / 环境变量豁免 / 阈值以下不报', () => {
  assert.equal(detectLongSleep('Start-Sleep -Seconds 320', 60000), 320000)
  assert.equal(detectLongSleep('sleep 120', 60000), 120000)
  assert.equal(detectLongSleep('await setTimeout(fn, 90000)', 60000), 90000)
  assert.equal(detectLongSleep('Start-Sleep -Seconds 10', 60000), undefined)
  assert.equal(detectLongSleep('Start-Sleep -Milliseconds 500', 60000), undefined)

  assert.equal(readsEnv('$n = $env:PROBE_SECONDS; Start-Sleep -Seconds $n'), true)
  assert.equal(readsEnv('const n = process.env.PROBE_SECONDS'), true)
  assert.equal(readsEnv('Start-Sleep -Seconds 320'), false)
})

test('写入内容里的长休眠也会被提醒', async () => {
  const harness = boot({})
  const call = exec('write', { file_path: 'probe.ps1', content: 'Start-Sleep -Seconds 320\nWrite-Output done' })
  await harness.pre(call)
  const out = await harness.post(call, { isError: false, content: [{ type: 'text', text: 'created' }] })
  assert.match(textOf(out), /写入内容含写死休眠 320s/)
})

// ------------------------------------------------------------- Fail-Open

test('Fail-Open：jobs.get 抛错时 job_output 仍放行并正常返回', async () => {
  const jobs = { get: () => { throw new Error('boom') } }
  const harness = boot({ jobs })
  const call = exec('job_output', { job_id: 'x', wait: true, timeout_ms: 60000 })
  assert.deepEqual(await harness.pre(call), { kind: 'allow' })
  const out = await harness.post(call, { isError: false, content: [{ type: 'text', text: '(no new output)\n[status: running]' }] })
  assert.equal(out.kind, 'accept')
})

test('Fail-Open：fs.resolve/stat 抛错时 pwsh 结果不受影响', async () => {
  const fs = {
    resolve: async () => { throw new Error('no fs') },
    stat: async () => { throw new Error('no stat') },
  }
  const harness = boot({ fs })
  const call = exec('pwsh', { command: 'pwsh -File probe.ps1 *> run.log' })
  await harness.pre(call)
  const out = await harness.post(call, { isError: false, content: [{ type: 'text', text: 'started background job pwsh-abc' }] })
  assert.equal(out.kind, 'accept')
  assert.equal(textOf(out), '')
})

test('Fail-Open：ctx.get("agents") 抛错时 wait_agent 仍正常', async () => {
  const harness = boot({ agents: new Error('agents gone') })
  const call = exec('wait_agent', { timeout_ms: 60000 })
  assert.deepEqual(await harness.pre(call), { kind: 'allow' })
  const out = await harness.post(call, { isError: false, content: [{ type: 'text', text: '{"timedOut":true}' }] })
  assert.equal(out.kind, 'accept')
})

test('Fail-Open：内部异常不阻断 next()', async () => {
  const harness = boot({ jobs: { get: () => { throw new Error('boom') } } })
  let nextCalled = false
  const decision = await harness.handlers.get('tools/pre-execute')(
    { name: 'job_output', arguments: { job_id: 'x' }, callId: 'c9', agent: { id: 's' } },
    async () => { nextCalled = true; return { kind: 'allow' } },
  )
  assert.equal(nextCalled, true)
  assert.deepEqual(decision, { kind: 'allow' })
})

test('不允许改写入参：pre-execute 只可能 deny 或放行', async () => {
  const harness = boot({})
  const call = exec('wait_agent', { timeout_ms: 999999 })
  const decision = await harness.pre(call)
  assert.deepEqual(Object.keys(decision).sort(), ['kind', 'reason'])
  assert.equal(call.arguments.timeout_ms, 999999, '入参必须保持模型原值')
})

// --------------------------------------------------- reviewer 要求的补充回归

test('重定向识别：2>file / 1>file / Out-File -Append 都要抓到', () => {
  assert.deepEqual(detectRedirects('cmd 2> err.log').map((hit) => hit.path), ['err.log'])
  assert.deepEqual(detectRedirects('cmd 1> "out log.txt"').map((hit) => hit.path), ['out log.txt'])
  assert.deepEqual(detectRedirects('cmd 2>&1').length, 0)
  assert.deepEqual(detectRedirects('cmd 2>&1 > x.log').map((hit) => hit.path), ['x.log'])
  assert.deepEqual(detectRedirects('"out" | Out-File -Append x.log').map((hit) => hit.path), ['x.log'])
})

test('尾注合并进原 text block，不新开块（保住 outputLimitBytes 截断）', async () => {
  const now = Date.now()
  const jobs = { get: () => ({ id: 'j9', startedAt: now, status: 'running', output: { total: 0 } }) }
  const harness = boot({ jobs })
  const call = exec('job_output', { job_id: 'j9', wait: true, timeout_ms: 60000 })
  await harness.pre(call)
  const out = await harness.post(call, { isError: false, content: [{ type: 'text', text: '(no new output)\n[status: running]' }] })
  assert.equal(out.content.length, 1, '必须仍是单块')
  assert.match(out.content[0].text, /^\(no new output\)\n\[status: running\]\n\[exec-guard:/)
})

test('只读命令含 test:stress 子串、以及子集测试命令，都不误拦', async () => {
  const harness = boot({})
  const agent = { id: 'session-subset', session: { header: { cwd: 'C:\\proj' } } }
  assert.deepEqual(await harness.pre(exec('pwsh', { command: 'Get-Content test:stress.log' }, agent)), { kind: 'allow' })
  assert.deepEqual(await harness.pre(exec('pwsh', { command: 'Select-String -Path package.json -Pattern test:stress' }, agent)), { kind: 'allow' })
  assert.deepEqual(await harness.pre(exec('pwsh', { command: 'pnpm test:unit' }, agent)), { kind: 'allow' })
  assert.deepEqual(await harness.pre(exec('pwsh', { command: 'node --test "tests/a.test.mjs"' }, agent)), { kind: 'allow' })
})

test('长休眠：位置参数与 -Seconds: 语法都识别，字符串内不报', () => {
  assert.equal(detectLongSleep('Start-Sleep 320', 60000), 320000)
  assert.equal(detectLongSleep('Start-Sleep -Seconds:320', 60000), 320000)
  assert.equal(detectLongSleep(stripQuoted("Write-Host 'Start-Sleep -Seconds 320'"), 60000), undefined)
  // 注释里的 $env: 不算"读了环境变量"
  assert.equal(readsEnv('# nothing $env:FOO here\nStart-Sleep -Seconds 320'), false)
})

test('重定向识别：cmdlet 带值开关不当下标，字符串/注释里的 Out-File 不算', () => {
  assert.deepEqual(detectRedirects('Out-File -Encoding utf8 x.log').map((hit) => hit.path), ['x.log'])
  assert.deepEqual(detectRedirects('Out-File -Width 200 x.log').map((hit) => hit.path), ['x.log'])
  assert.deepEqual(detectRedirects('Out-File -Append x.log').map((hit) => hit.path), ['x.log'])
  assert.deepEqual(detectRedirects('Write-Host "use Out-File x.log"').length, 0)
  assert.deepEqual(detectRedirects('# Out-File x.log').length, 0)
})

test('重定向识别：2>nul 等设备名不绑定成日志', () => {
  assert.deepEqual(detectRedirects('cmd 2>nul').length, 0)
  assert.deepEqual(detectRedirects('cmd >nul').length, 0)
  assert.deepEqual(detectRedirects('cmd 2> nul').length, 0)
})

test('全量判定只看 runner 参数段：日志路径里带 tests/ 不能绕过冷却', async () => {
  const realNow = Date.now
  let clock = 4_000_000
  Date.now = () => clock
  try {
    const harness = boot({})
    const agent = { id: 'session-seg', session: { header: { cwd: 'C:\\proj' } } }
    const first = exec('pwsh', { command: 'node --test' }, agent)
    await harness.pre(first)
    clock += 30000
    await harness.post(first, { isError: false, content: [{ type: 'text', text: 'pass' }] })
    clock += 1000
    // 日志路径里出现 tests/ 与 .test.mjs，仍应判为全量并拦
    const blocked = await harness.pre(exec(
      'pwsh',
      { command: 'node --test 2>&1 | Tee-Object -FilePath logs/regression.test.mjs.log' },
      agent,
    ))
    assert.equal(blocked.kind, 'deny')
    // 真·单文件在引号里，仍要放行
    assert.deepEqual(await harness.pre(exec('pwsh', { command: 'node --test "tests/a.test.mjs"' }, agent)), { kind: 'allow' })
  } finally {
    Date.now = realNow
  }
})

test('pnpm exec/run 前缀的 jest/vitest 也算全量', async () => {
  const realNow = Date.now
  let clock = 5_000_000
  Date.now = () => clock
  try {
    const harness = boot({})
    const agent = { id: 'session-runner', session: { header: { cwd: 'C:\\proj' } } }
    // 首次全量必须放行（否则小项目永远跑不起来）；先武装冷却。
    const first = exec('pwsh', { command: 'pnpm test' }, agent)
    await harness.pre(first)
    clock += 30000
    await harness.post(first, { isError: false, content: [{ type: 'text', text: 'pass' }] })
    clock += 1000
    assert.equal((await harness.pre(exec('pwsh', { command: 'pnpm vitest run' }, agent))).kind, 'deny')
    assert.equal((await harness.pre(exec('pwsh', { command: 'pnpm exec jest' }, agent))).kind, 'deny')
    // 单文件用法必须放行，否则与"先跑受影响单文件"的引导自相矛盾
    assert.deepEqual(await harness.pre(exec('pwsh', { command: 'pnpm vitest run tests/a.test.ts' }, agent)), { kind: 'allow' })
    assert.deepEqual(await harness.pre(exec('pwsh', { command: 'npx jest tests/b.test.ts' }, agent)), { kind: 'allow' })
  } finally {
    Date.now = realNow
  }
})

test('cmdlet 开关取舍：-NoClobber 是开关、-Value 吃值', () => {
  assert.deepEqual(detectRedirects('Out-File -NoClobber x.log').map((hit) => hit.path), ['x.log'])
  assert.deepEqual(detectRedirects('Set-Content -Value hi x.log').map((hit) => hit.path), ['x.log'])
})

test('已终态的 job 用超大 timeout_ms 也不 deny（不会阻塞，白丢往返）', async () => {
  const now = Date.now()
  const jobs = { get: () => ({ id: 'done1', startedAt: now - 1000, status: 'completed', output: { total: 42 } }) }
  const harness = boot({ jobs })
  assert.deepEqual(await harness.pre(exec('job_output', { job_id: 'done1', wait: true, timeout_ms: 600000 })), { kind: 'allow' })
})

test('job_output 读不到 job 投影时标注 output=unknown，不谎报 deltaBytes=0', async () => {
  const harness = boot({ jobs: { get: () => undefined } })
  const call = exec('job_output', { job_id: 'ghost', wait: true, timeout_ms: 60000 })
  assert.deepEqual(await harness.pre(call), { kind: 'allow' })
  const out = await harness.post(call, { isError: false, content: [{ type: 'text', text: '(no new output)\n[status: running]' }] })
  assert.match(textOf(out), /output=unknown/)
  assert.doesNotMatch(textOf(out), /deltaBytes=/)
  // 未观测时也不能推进空轮询计数
  assert.doesNotMatch(textOf(out), /emptyPolls=/)
})

// ------------------------------------------------------------------ 工具函数

test('editedPathsOf 覆盖各编辑工具的路径字段', () => {
  assert.deepEqual(editedPathsOf('edit', { file_path: 'a.ts' }, ['edit']), ['a.ts'])
  assert.deepEqual(editedPathsOf('write', { file_path: 'b.ts' }, ['write']), ['b.ts'])
  assert.deepEqual(editedPathsOf('str_replace_editor', { path: 'c.ts' }, ['str_replace_editor']), ['c.ts'])
  assert.deepEqual(editedPathsOf('apply_patch', { input: '*** Begin Patch\n*** Update File: d.ts\n' }, ['apply_patch']), ['d.ts'])
  assert.deepEqual(editedPathsOf('pwsh', { command: 'ls' }, ['edit']), [])
})

test('basenameOf 兼容 Windows 与 POSIX 分隔符', () => {
  assert.equal(basenameOf('C:\\a\\b\\run.log'), 'run.log')
  assert.equal(basenameOf('/var/log/x.log'), 'x.log')
  assert.equal(basenameOf('run.log'), 'run.log')
  assert.equal(basenameOf('C:\\a\\'), 'a')
})
