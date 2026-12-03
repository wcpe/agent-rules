#!/usr/bin/env node
'use strict'
// 提交门（PreToolUse）：git add / git commit 时扫描文件名，命中禁止入库模式即硬阻断。
// 通用生效（不限项目类型）。提取不到文件列表则放行，绝不误拦。
// 规则真源：rules/forbidden-in-repo.md
const { execFileSync } = require('child_process')
const fs = require('fs')
const path = require('path')

function readStdin(cb) {
  let d = ''
  process.stdin.on('data', c => d += c)
  process.stdin.on('end', () => { try { cb(JSON.parse(d || '{}')) } catch (e) { cb({}) } })
  process.stdin.on('error', () => cb({}))
}

const PATTERNS = [
  { re: /(^|\/)plan[-\w]*\.md$/i, why: '计划文档禁止入库' },
  { re: /(^|\/)roadmap\.md$/i, why: '计划文档禁止入库' },
  { re: /(^|\/)(implementation|实施记录|执行报告|分析报告|重构报告|audit[-\w]*)\.md$/i, why: '实施/分析报告禁止入库' },
  { re: /(^|\/)(requirements?|需求)[-\w]*\.md$/i, why: '临时需求文档禁止入库' },
  { re: /\.(png|jpe?g|gif|webp|mp4|mov|webm|zip|tar|gz|jar)$/i, why: '二进制/验收证据禁止入库（产品资产例外请走白名单路径）', binary: true },
  { re: /(^|\/)\.env(\.|$)/i, why: '环境/凭据文件禁止入库' },
  { re: /(id_rsa|id_ed25519|\.pem|\.key|credentials|secret)/i, why: '密钥/凭据禁止入库' }
]

const ALLOWLIST_FILE = '.agent-rules-allowlist'
const unquote = s => String(s || '').replace(/^["']|["']$/g, '')
const slash = s => String(s || '').replace(/\\/g, '/').replace(/^\.\//, '')

function git(args, cwd) {
  return execFileSync('git', ['-c', 'core.quotepath=false', ...args], {
    cwd,
    encoding: 'utf8',
    timeout: 5000,
    maxBuffer: 1024 * 1024,
  })
}

function repoRootFor(cwd) {
  try {
    return git(['rev-parse', '--show-toplevel'], cwd).trim() || cwd
  } catch (e) {
    return cwd
  }
}

function canonicalDir(dir) {
  try {
    return fs.realpathSync(dir)
  } catch (e) {
    return dir
  }
}

function globToRegExp(glob) {
  const source = slash(glob).replace(/^\/+/, '')
  let out = ''
  for (let i = 0; i < source.length; i++) {
    const ch = source[i]
    if (ch === '*') {
      if (source[i + 1] === '*') {
        while (source[i + 1] === '*') i++
        if (source[i + 1] === '/') {
          i++
          out += '(?:.*/)?'
        } else {
          out += '.*'
        }
      } else {
        out += '[^/]*'
      }
    } else if (ch === '?') {
      out += '[^/]'
    } else {
      out += ch.replace(/[\\^$.*+?()[\]{}|]/g, '\\$&')
    }
  }
  return new RegExp('^' + out + '$')
}

function loadAllowlist(root) {
  try {
    return fs.readFileSync(path.join(root, ALLOWLIST_FILE), 'utf8')
      .split(/\r?\n/)
      .map(line => line.trim())
      .filter(line => line && !line.startsWith('#'))
      .map(globToRegExp)
  } catch (e) {
    return []
  }
}

const allowlistCache = new Map()
function allowlistFor(root) {
  if (!allowlistCache.has(root)) allowlistCache.set(root, loadAllowlist(root))
  return allowlistCache.get(root)
}

function forbiddenMatch(file, allowlist) {
  const normalized = slash(file).replace(/^\/+/, '')
  for (const p of PATTERNS) {
    if (!p.re.test(normalized)) continue
    if (p.binary && allowlist.some(re => re.test(normalized))) continue
    return p
  }
  return null
}

function parseStatusZ(out) {
  const parts = String(out || '').split('\0').filter(Boolean)
  const files = []
  for (let i = 0; i < parts.length; i++) {
    const entry = parts[i]
    const xy = entry.slice(0, 2)
    const file = entry.slice(3)
    if (!file) continue
    if ('RC'.includes(xy[0])) i++
    if (xy.includes('D')) continue
    files.push(file)
  }
  return files
}

function parseNameStatusZ(out) {
  const parts = String(out || '').split('\0').filter(Boolean)
  const files = []
  for (let i = 0; i < parts.length;) {
    const status = parts[i++]
    if (!status) continue
    if (/^[RC]/.test(status)) {
      i++
      const destination = parts[i++]
      if (destination) files.push(destination)
      continue
    }
    const file = parts[i++]
    if (!status.startsWith('D') && file) files.push(file)
  }
  return files
}

function checkRepoRelativeFiles(files, cwd) {
  const root = repoRootFor(cwd)
  const allowlist = allowlistFor(root)
  for (const file of files) {
    const match = forbiddenMatch(file, allowlist)
    if (match) return { match, file }
  }
  return null
}

function checkPathspec(file, cwd) {
  const root = repoRootFor(cwd)
  const allowlist = allowlistFor(root)
  const base = canonicalDir(cwd)
  const relative = slash(path.relative(root, path.resolve(base, file)))
  const match = forbiddenMatch(relative, allowlist)
  return match ? { match, file: relative } : null
}

function tokenizeShellWords(input) {
  const tokens = []
  let text = ''
  let quoted = false
  let started = false
  const push = () => {
    if (started) tokens.push({ text, quoted })
    text = ''
    quoted = false
    started = false
  }
  for (let i = 0; i < input.length; i++) {
    const ch = input[i]
    if (/\s/.test(ch)) {
      push()
      continue
    }
    started = true
    if (ch === "'") {
      quoted = true
      i++
      while (i < input.length && input[i] !== "'") {
        text += input[i]
        i++
      }
      continue
    }
    if (ch === '"') {
      quoted = true
      i++
      while (i < input.length && input[i] !== '"') {
        if (input[i] === '\\' && i + 1 < input.length && /["\\$`]/.test(input[i + 1])) {
          text += input[i + 1]
          i += 2
          continue
        }
        text += input[i]
        i++
      }
      continue
    }
    if (ch === '\\' && i + 1 < input.length) {
      quoted = true
      text += input[i + 1]
      i++
      continue
    }
    text += ch
  }
  push()
  return tokens
}

function stripShellRedirections(tokens) {
  const exact = /^(?:\d+)?(?:>>?|<<?|&>>?|>&|<&)$/
  const attached = /^(?:\d+)?(?:>>?|<<?|&>>?|>&|<&).+$/
  const out = []
  let skipNext = false
  for (const token of tokens) {
    if (skipNext) {
      skipNext = false
      continue
    }
    if (!token.quoted && exact.test(token.text)) {
      skipNext = true
      continue
    }
    if (!token.quoted && attached.test(token.text)) continue
    out.push(token.text)
  }
  return out
}

function isPathspecSelector(file) {
  return file.startsWith(':') || /[*?[]/.test(file)
}

function scanWorkingTree(cwd, pathspecs) {
  const args = ['status', '--porcelain=v1', '-z', '--untracked-files=all']
  if (pathspecs.length) args.push('--', ...pathspecs)
  return parseStatusZ(git(args, cwd))
}

readStdin(function (input) {
  const isAntigravity = process.env.AGENT_HOOK_HOST === 'antigravity' || Boolean(input.toolCall)
  const writeAndExit = function (payload, code) {
    process.stdout.write(payload, function () { process.exit(code) })
  }
  const allow = function () {
    if (isAntigravity) {
      writeAndExit(JSON.stringify({ decision: 'allow' }) + '\n', 0)
      return
    }
    process.exit(0)
  }
  const block = function (why, file) {
    const reason = '[agent-rules 提交门] ' + why + '：' + file + '\n规则见 rules/forbidden-in-repo.md。过程材料放 .tmp/ 或库外。'
    if (isAntigravity) {
      // Antigravity 要求退出码为 0 并通过 stdout JSON 返回 decision: deny；非 0 会被当作 hook 异常而 fail-open
      writeAndExit(JSON.stringify({ decision: 'deny', reason: reason }) + '\n', 0)
      return
    }
    console.error(reason)
    writeAndExit(JSON.stringify({ decision: 'block', reason: reason }) + '\n', 2)
  }

  try {
    const ti = (input.toolCall && input.toolCall.args) || input.tool_input || {}
    const cmd = String(ti.CommandLine || ti.command || '')
    const ARG = '("[^"]+"|\'[^\']+\'|[^\\s;&|]+)'
    const gitAnyRe = new RegExp('\\bgit\\s+(?:-C\\s+' + ARG + '\\s+)?(add|commit)\\b')
    if (!gitAnyRe.test(cmd)) return allow()

    let base = String(
      ti.Cwd || ti.workdir || ti.cwd || input.cwd ||
      (Array.isArray(input.workspacePaths) && input.workspacePaths[0]) ||
      process.cwd()
    )

    // 按命令分隔符分段处理，正确跟踪每段内的 cd 与多个 git add / git commit
    const segments = cmd.split(/\s*(?:&&|\|\||;)\s*/)
    const addRe = new RegExp('\\bgit\\s+(?:-C\\s+' + ARG + '\\s+)?add\\s+(.+)')
    const commitRe = new RegExp('\\bgit\\s+(?:-C\\s+' + ARG + '\\s+)?commit\\b')
    const cdRe = new RegExp('^cd\\s+' + ARG + '$')
    for (const seg of segments) {
      const trimmed = seg.trim()
      if (!trimmed) continue
      const cdm = trimmed.match(cdRe)
      if (cdm) {
        base = path.resolve(base, unquote(cdm[1]))
        continue
      }
      const am = trimmed.match(addRe)
      if (am) {
        const addDir = am[1] ? path.resolve(base, unquote(am[1])) : base
        const tokens = stripShellRedirections(tokenizeShellWords(am[2])).filter(Boolean)
        const pathspecs = []
        const scanSpecs = new Set()
        let scanAll = false
        let scanDot = false
        let endOfOptions = false
        for (const token of tokens) {
          if (!endOfOptions && token === '--') {
            endOfOptions = true
            continue
          }
          if (!endOfOptions && token.startsWith('-')) {
            if (token === '--all' || (!token.startsWith('--') && token.includes('A'))) scanAll = true
            continue
          }
          pathspecs.push(token)
          const normalized = slash(token).replace(/\/+$/, '')
          if (normalized === '.') {
            scanDot = true
            continue
          }
          if (isPathspecSelector(token)) {
            scanSpecs.add(token)
            continue
          }
          const direct = checkPathspec(token, addDir)
          if (direct) return block(direct.match.why, direct.file)
          try {
            if (fs.statSync(path.resolve(canonicalDir(addDir), token)).isDirectory()) scanSpecs.add(token)
          } catch (e) { /* 路径尚不存在或不是目录 */ }
        }

        const scanned = []
        if (scanAll) scanned.push(...scanWorkingTree(addDir, pathspecs))
        if (scanDot) scanned.push(...scanWorkingTree(addDir, ['.']))
        for (const spec of scanSpecs) scanned.push(...scanWorkingTree(addDir, [spec]))
        const hit = checkRepoRelativeFiles([...new Set(scanned)], addDir)
        if (hit) return block(hit.match.why, hit.file)
      }
      const cm = trimmed.match(commitRe)
      if (cm) {
        const commitDir = cm[1] ? path.resolve(base, unquote(cm[1])) : base
        try {
          const out = git(['diff', '--cached', '--name-status', '-z'], commitDir)
          const hit = checkRepoRelativeFiles(parseNameStatusZ(out), commitDir)
          if (hit) return block(hit.match.why, hit.file)
        } catch (e) { /* 放行 */ }
      }
    }
  } catch (e) { /* 静默放行 */ }
  allow()
})
