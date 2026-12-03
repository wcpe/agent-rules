import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync, execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync, rmSync, statSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const readJson = (...p) => JSON.parse(readFileSync(path.join(repoRoot, ...p), 'utf8'));

function runHook(input, { host = 'antigravity', cwd = repoRoot, env = {} } = {}) {
  return spawnSync('sh', [path.join(repoRoot, 'hooks', 'run-hook.sh'), '--host', host, 'guard-forbidden-files.js'], {
    cwd,
    input: JSON.stringify(input),
    encoding: 'utf8',
    env: { PATH: process.env.PATH, HOME: process.env.HOME, ...env },
  });
}

function initRepo(prefix) {
  const dir = mkdtempSync(path.join(tmpdir(), prefix));
  execFileSync('git', ['init', '-q'], { cwd: dir, stdio: 'ignore' });
  return dir;
}

function commitFiles(dir, files) {
  execFileSync('git', ['add', ...files], { cwd: dir, stdio: 'ignore' });
  execFileSync('git', ['commit', '-qm', 'test init'], {
    cwd: dir,
    stdio: 'ignore',
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: 'agent-rules-test',
      GIT_AUTHOR_EMAIL: 'agent-rules-test@example.invalid',
      GIT_COMMITTER_NAME: 'agent-rules-test',
      GIT_COMMITTER_EMAIL: 'agent-rules-test@example.invalid',
    },
  });
}

function devinInput(command, cwd) {
  return { tool_name: 'exec', tool_input: { command, cwd } };
}

test('Antigravity 插件清单符合 schema 且与其余三端版本一致', () => {
  const agy = readJson('.antigravity-plugin', 'plugin.json');
  assert.equal(agy.$schema, 'https://antigravity.google/schemas/v1/plugin.json');
  assert.match(agy.name, /^[a-z0-9]+(-[a-z0-9]+)*$/);
  assert.equal(agy.version, readJson('.devin-plugin', 'plugin.json').version);
  assert.equal(agy.version, readJson('.claude-plugin', 'plugin.json').version);
  assert.equal(agy.version, readJson('.codex-plugin', 'plugin.json').version);
  assert.match(agy.author.url, /^https:\/\//);

  const devinHooks = readJson('hooks.json');
  assert.equal(devinHooks.PreToolUse[0].matcher, '^exec$');
  assert.match(devinHooks.PreToolUse[0].hooks[0].command, /--host devin/);

  const antigravityHooks = readJson('adapters', 'antigravity', 'hooks.json');
  assert.ok(antigravityHooks['agent-rules-forbidden-files']);
  assert.equal(antigravityHooks['agent-rules-forbidden-files'].PreToolUse[0].matcher, 'run_command');
  assert.match(antigravityHooks['agent-rules-forbidden-files'].PreToolUse[0].hooks[0].command, /--host antigravity/);
});

test('rules/ 下所有规则文件均带合法 YAML frontmatter 且单文件不超过 24KB', () => {
  const rulesDir = path.join(repoRoot, 'rules');
  const files = readdirSync(rulesDir).filter((f) => f.endsWith('.md'));
  assert.ok(files.length > 0);
  for (const f of files) {
    const full = path.join(rulesDir, f);
    const content = readFileSync(full, 'utf8');
    assert.match(content, /^---\r?\ntrigger:\s*(always_on|model_decision|glob|manual)\r?\n---/, `${f} 缺少合法 trigger frontmatter`);
    assert.ok(statSync(full).size <= 24000, `${f} 超出 Antigravity 单文件 24KB 限制`);
  }
});

test('Antigravity PreToolUse 拦截禁止入库文件时返回 exit 0 + decision:deny，合规命令返回 decision:allow', () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'ar-agy-'));
  try {
    execFileSync('git', ['init', '-q'], { cwd: dir, stdio: 'ignore' });
    writeFileSync(path.join(dir, 'PLAN.md'), '# plan\n');
    writeFileSync(path.join(dir, 'README.md'), '# ok\n');

    const blockAdd = runHook({
      toolCall: { name: 'run_command', args: { CommandLine: 'git add PLAN.md', Cwd: dir } },
      workspacePaths: [dir],
    });
    assert.equal(blockAdd.status, 0, 'Antigravity hook 阻断时必须返回 exit 0');
    assert.equal(JSON.parse(blockAdd.stdout).decision, 'deny');

    const blockChained = runHook({
      toolCall: { name: 'run_command', args: { CommandLine: 'git add README.md && git add PLAN.md && git commit -m "chore: x"', Cwd: dir } },
      workspacePaths: [dir],
    });
    assert.equal(blockChained.status, 0);
    assert.equal(JSON.parse(blockChained.stdout).decision, 'deny', '链式 git add 后续禁止文件必须拦截');

    writeFileSync(path.join(dir, '需求.md'), '# 临时需求\n');
    const blockChinese = runHook({
      toolCall: { name: 'run_command', args: { CommandLine: 'git add .', Cwd: dir } },
      workspacePaths: [dir],
    });
    assert.equal(blockChinese.status, 0);
    assert.equal(JSON.parse(blockChinese.stdout).decision, 'deny', '中文过程文档不得因 quotepath 转义漏检');

    execFileSync('git', ['add', 'PLAN.md'], { cwd: dir, stdio: 'ignore' });
    const blockCommit = runHook({
      toolCall: { name: 'run_command', args: { CommandLine: 'git commit -m "chore: x"', Cwd: dir } },
      workspacePaths: [dir],
    });
    assert.equal(blockCommit.status, 0);
    assert.equal(JSON.parse(blockCommit.stdout).decision, 'deny');

    execFileSync('git', ['rm', '--cached', 'PLAN.md'], { cwd: dir, stdio: 'ignore' });
    execFileSync('git', ['add', 'README.md'], { cwd: dir, stdio: 'ignore' });
    const allowCommit = runHook({
      toolCall: { name: 'run_command', args: { CommandLine: 'git commit -m "docs: x"', Cwd: dir } },
      workspacePaths: [dir],
    });
    assert.equal(allowCommit.status, 0);
    assert.deepEqual(JSON.parse(allowCommit.stdout), { decision: 'allow' });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('Devin 提交门覆盖批量暂存、删除清理与产品资产白名单', () => {
  const dirs = [];
  const makeRepo = (prefix) => {
    const dir = initRepo(prefix);
    dirs.push(dir);
    return dir;
  };

  try {
    const bulkDir = makeRepo('ar-devin-bulk-');
    writeFileSync(path.join(bulkDir, 'PLAN.md'), '# plan\n');
    for (const flag of ['-A', '--all']) {
      const redirection = flag === '--all' ? ' 2>&1' : '';
      const blocked = runHook(
        devinInput(`git add ${flag}${redirection} && git commit -m "docs: x"`, bulkDir),
        { host: 'devin' },
      );
      assert.equal(blocked.status, 2, `${flag} 批量暂存必须阻断未入库的 PLAN.md`);
      assert.equal(JSON.parse(blocked.stdout).decision, 'block');
      assert.match(JSON.parse(blocked.stdout).reason, /PLAN\.md/);
    }

    const cleanCommit = runHook(devinInput('git commit -m "docs: x"', bulkDir), { host: 'devin' });
    assert.equal(cleanCommit.status, 0);
    assert.equal(cleanCommit.stdout, '');

    const deleteDir = makeRepo('ar-devin-delete-');
    writeFileSync(path.join(deleteDir, 'PLAN.md'), '# plan\n');
    commitFiles(deleteDir, ['PLAN.md']);
    execFileSync('git', ['rm', '-q', 'PLAN.md'], { cwd: deleteDir, stdio: 'ignore' });
    const allowDeletion = runHook(devinInput('git commit -m "chore: 移除误入库计划文档"', deleteDir), { host: 'devin' });
    assert.equal(allowDeletion.status, 0, 'staged 删除 PLAN.md 的清理提交必须放行');
    assert.equal(allowDeletion.stdout, '');

    const assetDir = makeRepo('ar-devin-asset-');
    mkdirSync(path.join(assetDir, 'assets'), { recursive: true });
    mkdirSync(path.join(assetDir, 'evidence'), { recursive: true });
    writeFileSync(path.join(assetDir, '.agent-rules-allowlist'), 'assets/logo.png\n');
    writeFileSync(path.join(assetDir, 'assets', 'logo.png'), 'png\n');
    writeFileSync(path.join(assetDir, 'evidence', 'logo.png'), 'png\n');

    const allowLogo = runHook(devinInput('git add assets/logo.png', assetDir), { host: 'devin' });
    assert.equal(allowLogo.status, 0, '白名单内的产品 logo 必须放行');
    assert.equal(allowLogo.stdout, '');

    const blockEvidence = runHook(devinInput('git add evidence/logo.png', assetDir), { host: 'devin' });
    assert.equal(blockEvidence.status, 2, '同类型验收截图仍必须阻断');
    assert.equal(JSON.parse(blockEvidence.stdout).decision, 'block');

    const allowGlob = runHook(devinInput("git add 'assets/*.png'", assetDir), { host: 'devin' });
    assert.equal(allowGlob.status, 0, '完全命中白名单资产的引用 glob 必须放行');
    assert.equal(allowGlob.stdout, '');

    writeFileSync(path.join(assetDir, 'assets', 'evidence.png'), 'png\n');
    const blockMixedGlob = runHook(devinInput("git add 'assets/*.png'", assetDir), { host: 'devin' });
    assert.equal(blockMixedGlob.status, 2, '混合选择中的未白名单图片必须阻断');
    assert.match(JSON.parse(blockMixedGlob.stdout).reason, /assets\/evidence\.png/);

    const symlinkTarget = makeRepo('ar-devin-symlink-target-');
    mkdirSync(path.join(symlinkTarget, 'assets'), { recursive: true });
    writeFileSync(path.join(symlinkTarget, '.agent-rules-allowlist'), 'assets/logo.png\n');
    writeFileSync(path.join(symlinkTarget, 'assets', 'logo.png'), 'png\n');
    const symlinkDir = path.join(tmpdir(), 'ar-devin-symlink-link');
    rmSync(symlinkDir, { recursive: true, force: true });
    symlinkSync(symlinkTarget, symlinkDir, 'dir');
    dirs.push(symlinkDir);
    const allowThroughSymlink = runHook(devinInput('git add assets/logo.png', symlinkDir), { host: 'devin', cwd: symlinkDir });
    assert.equal(allowThroughSymlink.status, 0, '经软链工作树暂存精确白名单资产必须放行');
    assert.equal(allowThroughSymlink.stdout, '');

    const angleDir = makeRepo('ar-devin-angle-');
    mkdirSync(path.join(angleDir, '<drafts>'), { recursive: true });
    writeFileSync(path.join(angleDir, '<drafts>', 'PLAN.md'), '# plan\n');
    const blockQuotedAngle = runHook(devinInput("git add -- '<drafts>/PLAN.md'", angleDir), { host: 'devin' });
    assert.equal(blockQuotedAngle.status, 2, '引用包裹的尖括号路径不得被当作重定向丢弃');
    assert.equal(JSON.parse(blockQuotedAngle.stdout).decision, 'block');


    const excludeDir = makeRepo('ar-devin-exclude-');
    mkdirSync(path.join(excludeDir, 'rules'), { recursive: true });
    mkdirSync(path.join(excludeDir, 'notes'), { recursive: true });
    writeFileSync(path.join(excludeDir, 'README.md'), '# ok\n');
    writeFileSync(path.join(excludeDir, 'rules', 'PLAN.md'), '# excluded plan\n');
    writeFileSync(path.join(excludeDir, 'notes', 'PLAN.md'), '# unrelated plan\n');

    const allowUnrelated = runHook(devinInput("git add README.md ':(exclude)rules/'", excludeDir), { host: 'devin' });
    assert.equal(allowUnrelated.status, 0, '组合排除选择不得扫描选择外的无关禁用文件');
    assert.equal(allowUnrelated.stdout, '');

    const excludeOnlyDir = makeRepo('ar-devin-exclude-only-');
    mkdirSync(path.join(excludeOnlyDir, 'rules'), { recursive: true });
    writeFileSync(path.join(excludeOnlyDir, 'README.md'), '# ok\n');
    writeFileSync(path.join(excludeOnlyDir, 'rules', 'PLAN.md'), '# excluded plan\n');

    const allowExcluded = runHook(devinInput("git add . ':(exclude)rules/'", excludeOnlyDir), { host: 'devin' });
    assert.equal(allowExcluded.status, 0, '显式排除的禁用文件不得阻断本次暂存');
    assert.equal(allowExcluded.stdout, '');

    const blockIncluded = runHook(devinInput('git add .', excludeOnlyDir), { host: 'devin' });
    assert.equal(blockIncluded.status, 2, '未排除时禁用文件仍必须阻断');
    assert.equal(JSON.parse(blockIncluded.stdout).decision, 'block');

    const cleanupDir = makeRepo('ar-devin-cleanup-');
    mkdirSync(path.join(cleanupDir, 'secrets'), { recursive: true });
    writeFileSync(path.join(cleanupDir, 'secrets', 'notes.txt'), 'cleanup\n');
    commitFiles(cleanupDir, ['secrets/notes.txt']);
    rmSync(path.join(cleanupDir, 'secrets', 'notes.txt'));
    const cleanupCwd = path.join(cleanupDir, 'secrets');
    const allowCleanup = runHook(devinInput('git add .', cleanupCwd), { host: 'devin', cwd: cleanupCwd });
    assert.equal(allowCleanup.status, 0, '目录名命中禁用词时删除清理仍必须放行');
    assert.equal(allowCleanup.stdout, '');

    const ignoredDir = makeRepo('ar-devin-ignored-');
    writeFileSync(path.join(ignoredDir, '.gitignore'), '.env\n');
    writeFileSync(path.join(ignoredDir, '.env'), 'TOKEN=x\n');
    const blockForcedIgnored = runHook(devinInput('git add -f .env', ignoredDir), { host: 'devin' });
    assert.equal(blockForcedIgnored.status, 2, 'force 暂存被忽略凭据文件仍必须阻断');
    assert.equal(JSON.parse(blockForcedIgnored.stdout).decision, 'block');
  } finally {
    for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
  }
});

test('sync.sh --antigravity 拒绝删除已存在的非软链插件目录', () => {
  const fakeHome = mkdtempSync(path.join(tmpdir(), 'ar-home-'));
  try {
    const existingDir = path.join(fakeHome, '.gemini', 'config', 'plugins', 'agent-rules');
    execFileSync('mkdir', ['-p', existingDir]);
    writeFileSync(path.join(existingDir, 'local-edit.txt'), 'keep me\n');

    const r = spawnSync('bash', [path.join(repoRoot, 'sync.sh'), '--antigravity'], {
      cwd: repoRoot,
      encoding: 'utf8',
      env: { PATH: process.env.PATH, HOME: fakeHome },
    });
    assert.notEqual(r.status, 0, '非软链目录不得被强制删除');
    assert.equal(readFileSync(path.join(existingDir, 'local-edit.txt'), 'utf8'), 'keep me\n');
  } finally {
    rmSync(fakeHome, { recursive: true, force: true });
  }
});

test('Claude Code 协议兼容保持不变（阻断返回 exit 2 + decision:block），Devin 下跳过 antigravity hook', () => {
  const claudeDir = initRepo('ar-claude-');
  try {
    writeFileSync(path.join(claudeDir, '.env'), 'TOKEN=x\n');
    const claudeBlock = runHook(
      { tool_name: 'Bash', tool_input: { command: 'git add .env' } },
      { host: 'claude', cwd: claudeDir },
    );
    assert.equal(claudeBlock.status, 2);
    assert.equal(JSON.parse(claudeBlock.stdout).decision, 'block');
  } finally {
    rmSync(claudeDir, { recursive: true, force: true });
  }

  const devinSkip = runHook(
    { toolCall: { name: 'run_command', args: { CommandLine: 'git add .env' } } },
    { host: 'antigravity', env: { DEVIN_PLUGIN_ROOT: repoRoot } },
  );
  assert.equal(devinSkip.status, 0);
  assert.equal(devinSkip.stdout, '');
});
