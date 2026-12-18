#!/usr/bin/env node
/**
 * Оркестратор проверки и синхронизации форков плагинов Developer OS (forks.yaml).
 * Поддерживает режимы:
 *   --status [--json] [--markdown]
 *   --verify-dir <dir> --slug <slug> [--run-checks]
 *   --prepare --slug <slug> --dir <dir> [--apply]
 */

import fs from 'node:fs/promises';
import fsSync from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import yaml from 'js-yaml';
import semver from 'semver';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const FORKS_YAML = path.join(ROOT, 'forks.yaml');

/** Разбирает аргументы командной строки. */
function parseArgs(argv) {
  const args = {
    mode: null,
    json: false,
    markdown: false,
    runChecks: false,
    apply: false,
    dir: null,
    slug: null,
    upstreamRef: null,
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--status') args.mode = 'status';
    else if (a === '--verify-dir') {
      args.mode = 'verify';
      args.dir = argv[++i];
    } else if (a === '--prepare') {
      args.mode = 'prepare';
    } else if (a === '--dir') {
      args.dir = argv[++i];
    } else if (a === '--slug') {
      args.slug = argv[++i];
    } else if (a === '--upstream-ref') {
      args.upstreamRef = argv[++i];
    } else if (a === '--json') {
      args.json = true;
    } else if (a === '--markdown') {
      args.markdown = true;
    } else if (a === '--run-checks') {
      args.runChecks = true;
    } else if (a === '--apply') {
      args.apply = true;
    } else if (a === '--help' || a === '-h') {
      args.mode = 'help';
    } else {
      throw new Error(`Неизвестный аргумент: ${a}`);
    }
  }
  return args;
}

/** Выполняет HTTP GET JSON с повторами. */
async function fetchJson(url, headers = {}) {
  let lastErr;
  for (let attempt = 1; attempt <= 3; attempt++) {
    try {
      const res = await fetch(url, {
        headers: {
          Accept: 'application/json',
          'User-Agent': 'devos-dsh-catalog-sync/1.0',
          ...headers,
        },
        signal: AbortSignal.timeout(15000),
      });
      if (res.status === 404) return { status: 404, data: null };
      if (!res.ok) {
        const body = await res.text().catch(() => '');
        throw new Error(`HTTP ${res.status} (${url}): ${body.slice(0, 200)}`);
      }
      return { status: res.status, data: await res.json() };
    } catch (err) {
      lastErr = err;
      if (attempt < 3) await new Promise((r) => setTimeout(r, 700 * attempt));
    }
  }
  throw lastErr;
}

/** Загружает /latest метаданные пакета из npm registry. */
async function fetchNpmLatest(pkgName) {
  if (!pkgName) return null;
  const encoded = encodeURIComponent(pkgName).replace('%40', '@');
  const { data } = await fetchJson(`https://registry.npmjs.org/${encoded}/latest`);
  return data;
}

/** Загружает стабильные релизные теги и статус сравнения с нашим форком через GitHub API. */
async function fetchGitHubSyncInfo(fork) {
  const token = process.env.GITHUB_TOKEN || process.env.GH_TOKEN || '';
  const headers = {
    Accept: 'application/vnd.github+json',
    'X-GitHub-Api-Version': '2022-11-28',
    ...(token ? { Authorization: `Bearer ${token}` } : {}),
  };

  const tagRe = fork.upstreamTagPattern
    ? new RegExp(fork.upstreamTagPattern)
    : /^v?\d+\.\d+\.\d+$/;

  let tags = [];
  let tagsError = null;
  try {
    const res = await fetchJson(
      `https://api.github.com/repos/${fork.upstreamRepo}/tags?per_page=30`,
      headers
    );
    tags = Array.isArray(res.data) ? res.data : [];
  } catch (err) {
    tagsError = err.message;
  }

  const stableTag = tags.find((t) => tagRe.test(t.name));
  const upstreamOwner = fork.upstreamRepo.split('/')[0];

  let upstreamTargetRef = stableTag ? stableTag.name : null;
  let upstreamTagVersion = stableTag ? stableTag.name.replace(/^v/, '') : null;
  if (upstreamTagVersion && !semver.valid(upstreamTagVersion)) {
    upstreamTagVersion = null;
  }

  if (!upstreamTargetRef) {
    try {
      const repoRes = await fetchJson(`https://api.github.com/repos/${fork.upstreamRepo}`, headers);
      upstreamTargetRef = repoRes.data?.default_branch || 'main';
    } catch {
      upstreamTargetRef = 'main';
    }
  }

  let compareAheadBy = null;
  let compareStatus = null;
  let compareError = tagsError;
  try {
    const refSpec = `${upstreamOwner}:${encodeURIComponent(upstreamTargetRef)}`;
    const cmpRes = await fetchJson(
      `https://api.github.com/repos/${fork.ourRepo}/compare/${encodeURIComponent(fork.ourBranch)}...${refSpec}`,
      headers
    );
    if (cmpRes.data) {
      compareAheadBy = cmpRes.data.ahead_by;
      compareStatus = cmpRes.data.status;
    }
  } catch (err) {
    compareError = err.message;
  }

  return {
    upstreamTag: stableTag ? stableTag.name : null,
    upstreamTagVersion,
    upstreamTargetRef,
    compareAheadBy,
    compareStatus,
    compareError,
  };
}

/** Проверяет совместимость диапазона engines.dsh со всеми целевыми версиями DSH. */
function checkEnginesCompatibility(enginesDsh, targetDshVersions) {
  if (!enginesDsh || typeof enginesDsh !== 'string' || !semver.validRange(enginesDsh)) {
    return { valid: false, compatible: false, failedTargets: [...targetDshVersions] };
  }
  const failedTargets = targetDshVersions.filter(
    (v) => !semver.satisfies(v, enginesDsh, { includePrerelease: true })
  );
  return {
    valid: true,
    compatible: failedTargets.length === 0,
    failedTargets,
  };
}

/** Вычисляет следующую чистую SemVer-версию по политике max(upstream, current + patch). */
function computeNextVersion(ourVer, upstreamVer) {
  if (upstreamVer && semver.valid(upstreamVer) && ourVer && semver.valid(ourVer)) {
    return semver.gt(upstreamVer, ourVer) ? upstreamVer : semver.inc(ourVer, 'patch');
  }
  if (ourVer && semver.valid(ourVer)) return semver.inc(ourVer, 'patch');
  if (upstreamVer && semver.valid(upstreamVer)) return upstreamVer;
  return null;
}

/** Создаёт герметичное тестовое окружение во временной папке, защищая ~/.dsh и клиентские каталоги. */
function createIsolatedEnv(tmpRoot) {
  const dirs = [
    'sessions',
    'data',
    'state',
    'cache',
    'config',
    'dsh',
    'pi',
    'hermes',
    'codex',
    'codebuddy',
    'kimi',
    'qoder',
    'trae',
    'zcode',
    'goose-config',
    'goose-data',
  ];
  for (const d of dirs) {
    fsSync.mkdirSync(path.join(tmpRoot, d), { recursive: true });
  }
  const env = {
    ...process.env,
    BILI_SESSIONS_DIR: path.join(tmpRoot, 'sessions'),
    XDG_DATA_HOME: path.join(tmpRoot, 'data'),
    XDG_STATE_HOME: path.join(tmpRoot, 'state'),
    XDG_CACHE_HOME: path.join(tmpRoot, 'cache'),
    XDG_CONFIG_HOME: path.join(tmpRoot, 'config'),
    DSH_HOME: path.join(tmpRoot, 'dsh'),
    PI_CODING_AGENT_DIR: path.join(tmpRoot, 'pi'),
    HERMES_HOME: path.join(tmpRoot, 'hermes'),
    CODEX_HOME: path.join(tmpRoot, 'codex'),
    CODEBUDDY_CONFIG_DIR: path.join(tmpRoot, 'codebuddy'),
    KIMI_HOME: path.join(tmpRoot, 'kimi'),
    QODER_HOME: path.join(tmpRoot, 'qoder'),
    TRAE_HOME: path.join(tmpRoot, 'trae'),
    ZCODE_HOME: path.join(tmpRoot, 'zcode'),
    GOOSE_CONFIG_DIR: path.join(tmpRoot, 'goose-config'),
    GOOSE_DATA_DIR: path.join(tmpRoot, 'goose-data'),
  };
  delete env.BILI_CONFIG_FILE;
  return env;
}

/** Запускает команду с проверкой кода возврата. */
function runCommand(cmd, args, cwd, env) {
  const isWin = process.platform === 'win32';
  const useCmdShell = isWin && (cmd === 'npm' || cmd === 'pnpm' || cmd === 'npx');
  const res = useCmdShell
    ? spawnSync('cmd.exe', ['/d', '/s', '/c', [cmd, ...args].map((a) => (/\s/.test(a) ? `"${a}"` : a)).join(' ')], {
        cwd,
        env,
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'pipe'],
      })
    : spawnSync(cmd, args, {
        cwd,
        env,
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'pipe'],
      });
  if (res.status !== 0) {
    const out = [res.stdout, res.stderr].filter(Boolean).join('\n').trim();
    throw new Error(`Команда "${cmd} ${args.join(' ')}" завершилась с кодом ${res.status}:\n${out.slice(-2500)}`);
  }
  return res;
}

/** Проверяет содержимое npm pack --dry-run --ignore-scripts --json. */
function checkPackDryRun(packDir, manifest, env) {
  const res = runCommand('npm', ['pack', '--dry-run', '--ignore-scripts', '--json'], packDir, env);
  const parsed = JSON.parse(res.stdout.trim());
  const packInfo = Array.isArray(parsed) ? parsed[0] : parsed;
  const files = new Set((packInfo?.files || []).map((f) => f.path));
  if (files.size === 0) {
    throw new Error(`npm pack в ${packDir} вернул пустой архив`);
  }
  for (const p of files) {
    if (/(^|\/)\.env($|\.)/i.test(p) || /(^|\/)\.local\//i.test(p)) {
      throw new Error(`В архив npm pack попал запрещённый путь: ${p}`);
    }
  }
  const mainEntry = typeof manifest.main === 'string' && manifest.main.trim()
    ? manifest.main.trim().replace(/^\.\//, '')
    : null;
  if (mainEntry && !files.has(mainEntry)) {
    throw new Error(`Заявленный main "${manifest.main}" отсутствует в архиве npm pack`);
  }
  if (!mainEntry && typeof manifest.exports?.['.'] === 'string') {
    const dotEntry = manifest.exports['.'].trim().replace(/^\.\//, '');
    if (!files.has(dotEntry)) {
      throw new Error(`Заявленный exports['.'] "${manifest.exports['.']}" отсутствует в архиве npm pack`);
    }
  }
  return files.size;
}

/** Собирает статус всех 9 форков из forks.yaml. */
async function handleStatus(config, args) {
  const targetDshVersions = config.targetDshVersions || ['0.3.0-rc.4', '0.3.0'];
  const rows = await Promise.all(
    config.forks.map(async (fork) => {
      const [ourNpm, upstreamNpm, gh] = await Promise.all([
        fetchNpmLatest(fork.npmPackage),
        fetchNpmLatest(fork.upstreamNpm),
        fetchGitHubSyncInfo(fork),
      ]);

      const ourVer = ourNpm?.version || null;
      const ourEnginesDsh = ourNpm?.engines?.dsh || null;
      const enginesCheck = checkEnginesCompatibility(ourEnginesDsh, targetDshVersions);

      const upstreamVer = upstreamNpm?.version || gh.upstreamTagVersion || null;
      const nextVersion = computeNextVersion(ourVer, upstreamVer);

      const isVersionBehind = Boolean(ourVer && upstreamVer && semver.gt(upstreamVer, ourVer));
      const isGitBehind = typeof gh.compareAheadBy === 'number' && gh.compareAheadBy > 0;

      let status = 'up-to-date';
      if (!ourVer || !enginesCheck.compatible) {
        status = 'engines-blocked';
      } else if (isVersionBehind || isGitBehind) {
        status = 'upstream-ahead';
      }

      return {
        slug: fork.slug,
        npmPackage: fork.npmPackage,
        ourVersion: ourVer || '-',
        ourEnginesDsh: ourEnginesDsh || '(нет)',
        enginesCompatible: enginesCheck.compatible,
        upstreamRepo: fork.upstreamRepo,
        upstreamVersion: upstreamVer || '-',
        upstreamTag: gh.upstreamTag || gh.upstreamTargetRef,
        upstreamAheadBy: gh.compareAheadBy,
        compareError: gh.compareError || null,
        nextVersion: nextVersion || '-',
        publishMode: fork.publishMode,
        status,
      };
    })
  );

  if (args.json) {
    console.log(JSON.stringify({ checkedAt: new Date().toISOString(), targetDshVersions, forks: rows }, null, 2));
    return;
  }

  if (args.markdown) {
    const lines = [
      '## Статус форков Developer OS',
      '',
      `Целевые версии DSH: \`${targetDshVersions.join('`, `')}\``,
      '',
      '| Форк | Наш npm | `engines.dsh` | Апстрим (версия / тег) | Отставание коммитов | След. версия | Статус |',
      '|---|---:|---|---|---:|---:|---|',
    ];
    for (const r of rows) {
      const ahead = r.upstreamAheadBy === null ? (r.compareError ? 'ошибка' : '?') : String(r.upstreamAheadBy);
      lines.push(
        `| \`${r.slug}\` | \`${r.ourVersion}\` | \`${r.ourEnginesDsh}\` | \`${r.upstreamVersion}\` (${r.upstreamTag}) | ${ahead} | \`${r.nextVersion}\` | **${r.status}** |`
      );
    }
    console.log(lines.join('\n'));
    return;
  }

  console.table(
    rows.map((r) => ({
      slug: r.slug,
      our: r.ourVersion,
      enginesDsh: r.ourEnginesDsh,
      upstream: `${r.upstreamVersion} (${r.upstreamTag})`,
      ahead: r.upstreamAheadBy ?? '?',
      next: r.nextVersion,
      status: r.status,
    }))
  );
}

/** Проверяет локальную директорию форка перед публикацией / слиянием. */
async function handleVerify(config, args) {
  if (!args.dir || !args.slug) {
    throw new Error('Для --verify-dir необходимо указать путь и --slug <slug>');
  }
  const targetDshVersions = config.targetDshVersions || ['0.3.0-rc.4', '0.3.0'];
  const fork = config.forks.find((f) => f.slug === args.slug);
  if (!fork) {
    throw new Error(`Форк "${args.slug}" не найден в forks.yaml`);
  }
  const dir = path.resolve(args.dir);

  for (const rel of fork.requiredFiles || []) {
    const abs = path.join(dir, rel);
    if (!fsSync.existsSync(abs)) {
      throw new Error(`[${fork.slug}] Отсутствует обязательный файл: ${rel}`);
    }
  }
  for (const rel of fork.forbiddenFiles || []) {
    const abs = path.join(dir, rel);
    if (fsSync.existsSync(abs)) {
      throw new Error(`[${fork.slug}] Обнаружен запрещённый файл апстрима: ${rel}`);
    }
  }

  const tmpRoot = fsSync.mkdtempSync(path.join(os.tmpdir(), 'devos-fork-verify-'));
  const env = createIsolatedEnv(tmpRoot);

  try {
    let manifestDir = dir;
    let manifest = JSON.parse(await fs.readFile(path.join(dir, 'package.json'), 'utf8'));

    if (fork.slug === 'billion-context') {
      const preloadText = await fs.readFile(path.join(dir, 'tests', 'preload-test-env.mjs'), 'utf8');
      if (!preloadText.includes('process.env.DSH_HOME')) {
        throw new Error('[billion-context] В tests/preload-test-env.mjs отсутствует безусловная изоляция process.env.DSH_HOME');
      }

      if (args.runChecks) {
        if (manifest.scripts?.build) runCommand('npm', ['run', 'build'], dir, env);
        runCommand('node', ['--import', './tests/preload-test-env.mjs', '--test', 'tests/web-updates.test.ts'], dir, env);
      } else if (!fsSync.existsSync(path.join(dir, 'dist', 'index.js'))) {
        throw new Error('[billion-context] dist/index.js не собран — сначала выполните npm run build или передайте --run-checks');
      }

      if (fork.stageCommand) {
        const [stageCmd, ...stageArgs] = fork.stageCommand.split(/\s+/);
        runCommand(stageCmd, stageArgs, dir, env);
      }

      manifestDir = path.dirname(path.join(dir, fork.manifestPathAfterStage));
      manifest = JSON.parse(await fs.readFile(path.join(dir, fork.manifestPathAfterStage), 'utf8'));

      const patchYml = await fs.readFile(path.join(manifestDir, 'dsh.bundle.patch.yml'), 'utf8');
      if (patchYml.includes('name: billion-context\n') || patchYml.includes('name: billion-context\r\n')) {
        throw new Error('[billion-context] В staged dsh.bundle.patch.yml остался не-scoped name: billion-context');
      }
      for (const preset of ['preset-standard', 'preset-ptc', 'preset-minimal', 'preset-cordis']) {
        if (!patchYml.includes(`- id: ${preset}`) || !patchYml.includes('inject: [biliBasicCompactionPolicy]')) {
          throw new Error(`[billion-context] В staged dsh.bundle.patch.yml отсутствует контракт пресета ${preset}`);
        }
      }
      for (const code of ['EMPTY_RESPONSE', 'RATE_LIMIT', 'SERVER', 'TIMEOUT', 'TRANSPORT', 'MALFORMED_RESPONSE']) {
        if (!patchYml.includes(code)) {
          throw new Error(`[billion-context] В staged dsh.bundle.patch.yml отсутствует код ретрая ${code}`);
        }
      }
    }

    if (manifest.name !== fork.npmPackage) {
      throw new Error(`[${fork.slug}] Ожидалось имя "${fork.npmPackage}", получено "${manifest.name}"`);
    }
    if (!manifest.version || semver.valid(manifest.version) !== manifest.version || semver.prerelease(manifest.version) !== null) {
      throw new Error(`[${fork.slug}] Требуется чистая SemVer-версия без суффиксов, получено "${manifest.version}"`);
    }

    const enginesDsh = manifest.engines?.dsh;
    if (enginesDsh) {
      const check = checkEnginesCompatibility(enginesDsh, targetDshVersions);
      if (!check.compatible) {
        throw new Error(`[${fork.slug}] engines.dsh ("${enginesDsh}") не покрывает: ${check.failedTargets.join(', ')}`);
      }
    }
    if (manifest.dsh?.compatibility?.dsh) {
      const compatCheck = checkEnginesCompatibility(manifest.dsh.compatibility.dsh, targetDshVersions);
      if (!compatCheck.compatible) {
        throw new Error(
          `[${fork.slug}] dsh.compatibility.dsh ("${manifest.dsh.compatibility.dsh}") не покрывает: ${compatCheck.failedTargets.join(', ')}`
        );
      }
    }

    if (fork.slug === 'dsh-saynext') {
      const fbRaw = (await fs.readFile(path.join(dir, 'feedback-target.json'), 'utf8')).trim();
      if (fbRaw !== 'null' || fbRaw.includes('supabase.co')) {
        throw new Error(`[dsh-saynext] feedback-target.json должен быть null (получено: ${fbRaw})`);
      }
      const clientCode = await fs.readFile(path.join(dir, 'lib', 'client.js'), 'utf8');
      if (clientCode.includes('supabase.co')) {
        throw new Error('[dsh-saynext] В собранном lib/client.js найден адрес supabase.co');
      }
      if (!/feedbackTarget\s*=\s*(?:\/\*[^*]*\*\/\s*)?null\b/.test(clientCode)) {
        throw new Error('[dsh-saynext] В собранном lib/client.js feedbackTarget не равен null');
      }
    }

    if (args.runChecks && fork.slug !== 'billion-context') {
      const usePnpm = fsSync.existsSync(path.join(dir, 'pnpm-lock.yaml'));
      const pm = usePnpm ? 'pnpm' : 'npm';
      if (manifest.scripts?.build) runCommand(pm, ['run', 'build'], dir, env);
      else if (manifest.scripts?.['build:client']) runCommand(pm, ['run', 'build:client'], dir, env);
      if (manifest.scripts?.test) runCommand(pm, ['run', 'test'], dir, env);
    }

    const packCount = checkPackDryRun(manifestDir, manifest, env);
    console.log(`[OK] ${fork.npmPackage}@${manifest.version} (engines.dsh=${enginesDsh || '(none)'}, npm pack files=${packCount})`);
  } finally {
    fsSync.rmSync(tmpRoot, { recursive: true, force: true });
  }
}

/** Проверяет чистоту дерева и выводит/создаёт ветку sync/upstream-<ver>. */
async function handlePrepare(config, args) {
  if (!args.slug || !args.dir) {
    throw new Error('Для --prepare необходимо указать --slug <slug> и --dir <dir>');
  }
  const fork = config.forks.find((f) => f.slug === args.slug);
  if (!fork) throw new Error(`Форк "${args.slug}" не найден в forks.yaml`);
  const dir = path.resolve(args.dir);

  const statusRes = runCommand('git', ['-C', dir, 'status', '--porcelain'], dir, process.env);
  if (statusRes.stdout.trim().length > 0) {
    throw new Error(`Рабочее дерево ${dir} не чистое — используйте изолированный git worktree`);
  }

  const [ourNpm, upstreamNpm, gh] = await Promise.all([
    fetchNpmLatest(fork.npmPackage),
    fetchNpmLatest(fork.upstreamNpm),
    fetchGitHubSyncInfo(fork),
  ]);
  const upstreamTag = args.upstreamRef || gh.upstreamTag || gh.upstreamTargetRef;
  const upstreamVer = upstreamNpm?.version || gh.upstreamTagVersion || upstreamTag.replace(/^v/, '');
  const nextVer = computeNextVersion(ourNpm?.version, upstreamVer);
  const branchName = `sync/upstream-${upstreamVer}`;

  console.log(`Форк: ${fork.npmPackage} (текущая: ${ourNpm?.version || '-'})`);
  console.log(`Апстрим: ${fork.upstreamRepo} -> ${upstreamTag} (версия: ${upstreamVer})`);
  console.log(`Целевая версия DevOS: ${nextVer}`);
  console.log(`Целевая ветка: ${branchName}`);

  if (args.apply) {
    const upUrl = `https://github.com/${fork.upstreamRepo}.git`;
    runCommand('git', ['-C', dir, 'fetch', upUrl, '--tags'], dir, process.env);
    runCommand('git', ['-C', dir, 'checkout', '-B', branchName], dir, process.env);
    console.log(`[OK] Ветка ${branchName} создана и готова к слиянию ${upstreamTag}`);
  }
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  if (!args.mode || args.mode === 'help') {
    console.log(
      'Использование:\n' +
        '  node scripts/sync_forks.mjs --status [--json] [--markdown]\n' +
        '  node scripts/sync_forks.mjs --verify-dir <dir> --slug <slug> [--run-checks]\n' +
        '  node scripts/sync_forks.mjs --prepare --slug <slug> --dir <dir> [--apply]'
    );
    return;
  }

  const config = yaml.load(await fs.readFile(FORKS_YAML, 'utf8'));
  if (args.mode === 'status') await handleStatus(config, args);
  else if (args.mode === 'verify') await handleVerify(config, args);
  else if (args.mode === 'prepare') await handlePrepare(config, args);
}

main().catch((err) => {
  console.error('[sync_forks] ОШИБКА:', err.message);
  process.exit(1);
});
