#!/usr/bin/env node
/**
 * Сборка единого каталога плагинов Developer OS (index.json + HTML-витрина) из catalog.yaml и реестра npm.
 */

import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import yaml from 'js-yaml';
import semver from 'semver';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const DIST = path.join(ROOT, 'dist', 'dsh-plugins');
const ASSETS_SRC = path.join(ROOT, 'assets');
const WEB_SRC = path.join(ROOT, 'web');

const allowUnpublished = process.argv.includes('--allow-unpublished');

/** Экранирование HTML-спецсимволов. */
function esc(value) {
  return String(value ?? '')
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}

/** Преобразует inline-бэктики `code` в <code>...</code> с экранированием остального текста. */
function renderInline(text) {
  const parts = String(text ?? '').split(/(`[^`]+`)/g);
  return parts
    .map((part) => {
      if (part.startsWith('`') && part.endsWith('`') && part.length >= 2) {
        return `<code>${esc(part.slice(1, -1))}</code>`;
      }
      return esc(part);
    })
    .join('');
}

/** Форматирование UNIX timestamp в читаемую дату по-русски. */
function formatDateRu(tsSeconds) {
  if (!tsSeconds) return '—';
  return new Intl.DateTimeFormat('ru-RU', {
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    timeZone: 'Europe/Moscow',
  }).format(new Date(tsSeconds * 1000));
}

/** Загружает packument пакета из публичного реестра npm с повторами. */
async function fetchNpmPackument(pkgName) {
  const encoded = encodeURIComponent(pkgName).replace('%40', '@');
  const url = `https://registry.npmjs.org/${encoded}`;
  let lastErr;
  for (let attempt = 1; attempt <= 3; attempt++) {
    try {
      const res = await fetch(url, {
        headers: {
          Accept: 'application/json',
          'User-Agent': 'devos-dsh-catalog-builder/1.0',
        },
        signal: AbortSignal.timeout(15000),
      });
      if (res.status === 404) {
        return null;
      }
      if (!res.ok) {
        throw new Error(`HTTP ${res.status} при запросе ${url}`);
      }
      return await res.json();
    } catch (err) {
      lastErr = err;
      if (attempt < 3) {
        await new Promise((r) => setTimeout(r, 800 * attempt));
      }
    }
  }
  throw lastErr;
}

/** Уведомление об опубликованной версии обязательно только для её собственной карточки. */
async function expectedRelease(plugins) {
  if (process.env.GITHUB_EVENT_NAME !== 'repository_dispatch') return null;
  const event = JSON.parse(await fs.readFile(process.env.GITHUB_EVENT_PATH, 'utf8'));
  const { package: name, version, repo } = event.client_payload ?? {};
  const plugin = plugins.find(p => p.group === 'devos' && p.npmPackage === name);
  if (event.action !== 'plugin-published' || !plugin || typeof repo !== 'string' || plugin.repository !== `https://github.com/${repo}` ||
      typeof version !== 'string' || semver.valid(version) !== version) {
    throw new Error('Уведомление plugin-published не соответствует реестру каталога или версии SemVer.');
  }
  return { name, version };
}

/** При задержке индексации ждём только объявленный пакет. Не выдаём старую версию за успешный релиз. */
async function fetchRelease({ name, version }) {
  const attempts = 13;
  for (let attempt = 1; attempt <= attempts; attempt++) {
    if (attempt > 1) await new Promise(resolve => setTimeout(resolve, 15000));
    const doc = await fetchNpmPackument(name);
    const tag = doc?.['dist-tags']?.latest;
    const target = doc?.versions?.[version];
    const latest = doc?.versions?.[tag];
    if (target?.name === name && target.version === version && !target.deprecated &&
        latest?.name === name && latest.version === tag && !latest.deprecated && semver.valid(tag) &&
        (tag === version || semver.gt(tag, version))) return doc;
    console.warn(`[WARN] Ожидается ${name}@${version}, в npm latest: ${tag ?? 'нет'} (${attempt}/${attempts}).`);
  }
  throw new Error(`${name}@${version} не подтверждён в npm. Повторите сборку каталога без перевыпуска пакета.`);
}

/** Отбирает актуальные версии пакета для Discover v1 (всегда npm, latest первый). */
function extractVersions(packument, pluginCfg, defaultEnginesDsh, maxVersions) {
  const versionsMap = packument.versions || {};
  const timeMap = packument.time || {};
  const latestTag = packument['dist-tags']?.latest;
  const includePre = Boolean(pluginCfg.includePrerelease);

  const candidates = [];
  for (const [ver, meta] of Object.entries(versionsMap)) {
    if (!semver.valid(ver)) continue;
    if (meta.deprecated) continue;
    const isPre = semver.prerelease(ver) !== null;
    if (isPre && !includePre && ver !== latestTag) continue;

    const rawTime = timeMap[ver];
    const ts = rawTime ? Math.floor(Date.parse(rawTime) / 1000) : Math.floor(Date.now() / 1000);
    const dshRange =
      (meta.engines && typeof meta.engines.dsh === 'string' && semver.validRange(meta.engines.dsh)
        ? meta.engines.dsh
        : null) ||
      pluginCfg.fallbackEnginesDsh ||
      defaultEnginesDsh;

    candidates.push({
      version: ver,
      publishTimestamp: Number.isFinite(ts) && ts > 0 ? ts : Math.floor(Date.now() / 1000),
      source: { type: 'npm' },
      engines: { dsh: dshRange },
      _isLatest: ver === latestTag,
    });
  }

  candidates.sort((a, b) => {
    if (a._isLatest !== b._isLatest) return a._isLatest ? -1 : 1;
    return semver.rcompare(a.version, b.version);
  });

  return candidates.slice(0, maxVersions).map(({ _isLatest, ...rest }) => rest);
}

/** Извлекает владельца репозитория из GitHub URL для поля owner в dshmarket. */
function extractOwner(repoUrl, fallbackAuthor) {
  try {
    const u = new URL(repoUrl);
    if (u.hostname.toLowerCase() === 'github.com') {
      const seg = u.pathname.split('/').filter(Boolean)[0];
      if (seg) return seg;
    }
  } catch {
    // Используем фоллбек ниже
  }
  return String(fallbackAuthor || 'Developer OS').trim();
}

/** Форматирует UNIX timestamp в дату YYYY-MM-DD (UTC) для поля added в dshmarket. */
function formatIsoDate(tsSeconds) {
  const date = tsSeconds ? new Date(tsSeconds * 1000) : new Date();
  return date.toISOString().slice(0, 10);
}

/** Генерирует общую шапку HTML-документа. */
function htmlShell({ title, description, canonical, iconHref, body, rootPrefix }) {
  return `<!doctype html>
<html lang="ru">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width,initial-scale=1">
  <meta name="theme-color" content="#14151b">
  <link rel="icon" href="${esc(iconHref)}">
  <link rel="stylesheet" href="/dsh-plugins/style.css">
  <script src="/dsh-plugins/app.js" defer></script>
  <title>${esc(title)}</title>
  <meta name="description" content="${esc(description)}">
  <link rel="canonical" href="${esc(canonical)}">
</head>
<body>
  <a class="skip" href="#main">К содержимому</a>
  <div class="wrap">
    <header>
      <a class="brand" href="/"><span class="symbol" aria-hidden="true">&gt;_</span>Developer OS</a>
      <nav aria-label="Навигация">
        <a href="/dsh-plugins/">Плагины</a>
        <a href="https://github.com/alexey-marochkin/devos-dsh-catalog">Каталог на GitHub ↗</a>
      </nav>
    </header>
    <main id="main">
${body}
    </main>
    <footer>
      <span>Developer OS · Единый каталог плагинов DeepSeek Harness</span>
      <span class="footer-links">
        <a href="${esc(rootPrefix)}index.json">Discover (JSON) ↗</a>
        <a href="${esc(rootPrefix)}dshmarket.json">dshmarket (JSON) ↗</a>
      </span>
    </footer>
  </div>
  <dialog id="screenshot-viewer" aria-labelledby="screenshot-title">
    <div class="viewer-bar">
      <strong id="screenshot-title"></strong>
      <button class="button" id="close-screenshot" type="button">Закрыть</button>
    </div>
    <img src="" alt="">
  </dialog>
</body>
</html>
`;
}

/** Генерирует блок подключения каталога для Discover и dshmarket. */
function renderConnectSources(baseUrl) {
  const discoverUrl = `${baseUrl}index.json`;
  const marketUrl = `${baseUrl}dshmarket.json`;
  return `
      <section class="source" aria-labelledby="source-title">
        <div class="source-top">
          <h2 id="source-title">Подключите каталог к DSH</h2>
          <span class="muted">Discover и dshmarket · автообновление из npm</span>
        </div>
        <div class="source-grid">
          <div class="source-item">
            <div class="source-item-head">
              <strong>Встроенный Discover (DSH)</strong>
              <span class="muted">index.json</span>
            </div>
            <div class="url-row">
              <label class="sr-only" for="catalog-url">URL каталога Discover</label>
              <input id="catalog-url" readonly value="${esc(discoverUrl)}" spellcheck="false">
              <button class="button primary" type="button" data-copy-target="#catalog-url" data-copy-status="#copy-status-discover" data-copy-msg="Ссылка Discover скопирована.">Копировать</button>
            </div>
            <p id="copy-status-discover" class="status" role="status" aria-live="polite"></p>
            <ol class="steps compact">
              <li>Откройте <strong>Настройки → Плагины</strong> и в самом низу в блоке <strong>Экспериментальные плагины</strong> включите <strong>Пользовательские индексы плагинов</strong> (<em>Custom plugin indexes</em>).</li>
              <li>Вверху страницы <strong>Плагины</strong> откройте вкладку <strong>Откройте для себя</strong> (<em>Discover</em>) → <strong>Добавить источник индекса</strong> (<em>Add index source</em>).</li>
              <li>Вставьте ссылку выше и нажмите <strong>Добавить</strong>.</li>
            </ol>
          </div>
          <div class="source-item">
            <div class="source-item-head">
              <strong>Плагин dshmarket</strong>
              <span class="muted">dshmarket.json</span>
            </div>
            <div class="url-row">
              <label class="sr-only" for="dshmarket-url">URL каталога dshmarket</label>
              <input id="dshmarket-url" readonly value="${esc(marketUrl)}" spellcheck="false">
              <button class="button primary" type="button" data-copy-target="#dshmarket-url" data-copy-status="#copy-status-market" data-copy-msg="Ссылка для dshmarket скопирована.">Копировать</button>
            </div>
            <p id="copy-status-market" class="status" role="status" aria-live="polite"></p>
            <ol class="steps compact">
              <li>Откройте настройки внутри <strong>DSH Market</strong>.</li>
              <li>Прокрутите вниз и раскройте раздел <strong>Advanced</strong> → <strong>Plugin catalogs</strong> → <strong>Add catalog</strong>.</li>
              <li>Вставьте ссылку выше и сохраните источник.</li>
            </ol>
          </div>
        </div>
      </section>`;
}

/** Генерирует карточку плагина для главной страницы. */
function renderCard(item, categories) {
  const catTitle = categories[item.category]?.title?.ru || item.category;
  const isPublished = item.versions.length > 0;
  const latestVer = isPublished ? `v${item.versions[0].version}` : 'готовится к публикации в npm';
  const subtitle =
    item.group === 'recommended'
      ? `Рекомендуем в DevOS · ${latestVer}`
      : `Developer OS · ${latestVer}`;

  const coverHtml = item.cover
    ? `<a class="preview" href="${esc(item.slug)}/" tabindex="-1" aria-hidden="true"><img src="assets/${esc(item.cover)}" alt="" loading="lazy"></a>`
    : '';

  const tags = [`<span class="tag">${esc(catTitle)}</span>`];
  if (item.group === 'recommended') {
    tags.push('<span class="tag recommended">Рекомендуем</span>');
  } else {
    tags.push('<span class="tag accent">DevOS</span>');
  }
  if (item.labels.includes('ru')) {
    tags.push('<span class="tag">RU</span>');
  }
  if (!isPublished) {
    tags.push('<span class="tag pending">Скоро в npm</span>');
  }

  const searchBlob = [
    item.title,
    item.slug,
    item.npmPackage,
    item.description.ru,
    item.description.en,
    item.author,
    catTitle,
    item.searchTerms || '',
  ]
    .join(' ')
    .toLocaleLowerCase('ru');

  return `<article id="${esc(item.slug)}" class="plugin-card" data-group="${esc(item.group)}" data-search="${esc(searchBlob)}">
  ${coverHtml}
  <div class="card-body">
    <div class="card-title">
      <img src="assets/${esc(item.icon)}" width="48" height="48" alt="">
      <div>
        <h2><a href="${esc(item.slug)}/">${esc(item.title)}</a></h2>
        <span class="muted">${esc(subtitle)}</span>
      </div>
    </div>
    <p class="description">${esc(item.description.ru)}</p>
    <div class="tags">${tags.join('')}</div>
    <div class="card-bottom">
      <a class="muted" href="${esc(item.repository)}">GitHub ↗</a>
      <a class="button" href="${esc(item.slug)}/">Подробнее <span aria-hidden="true">↗</span></a>
    </div>
  </div>
</article>`;
}

/** Генерирует детальную HTML-страницу конкретного плагина. */
function renderPluginPage(item, catalog) {
  const catTitle = catalog.categories[item.category]?.title?.ru || item.category;
  const isPublished = item.versions.length > 0;
  const latest = isPublished ? item.versions[0] : null;
  const npmUrl = `https://www.npmjs.com/package/${encodeURIComponent(item.npmPackage).replace('%40', '@').replace('%2F', '/')}`;
  const cliCmd = `dsh plugin --profile web add ${item.npmPackage}`;

  const facts = [
    `<span>Пакет <strong>${esc(item.npmPackage)}</strong></span>`,
    `<span>Версия <strong>${latest ? esc(latest.version) : 'готовится'}</strong></span>`,
    ...(isPublished ? [`<span>Совместимость <strong>DSH ${esc(latest.engines.dsh)}</strong></span>`] : []),
    `<span>Лицензия <strong>${esc(item.license || 'MIT')}</strong></span>`,
    ...(isPublished ? ['<span>Источник <strong>npm</strong></span>'] : []),
  ];

  const actions = [`<a class="button" href="${esc(item.repository)}">Репозиторий ↗</a>`];
  if (isPublished) {
    actions.unshift('<a class="button primary" href="#install">Установить</a>');
    actions.push(`<a class="button" href="${esc(npmUrl)}">Пакет в npm ↗</a>`);
  }
  if (Array.isArray(item.extraDownloads)) {
    for (const dl of item.extraDownloads) {
      actions.push(`<a class="button" href="${esc(dl.href)}">${esc(dl.label)} ↓</a>`);
    }
  }

  const featuresHtml =
    Array.isArray(item.features) && item.features.length > 0
      ? `<section class="section">
      <h2>Возможности</h2>
      <ul>
        ${item.features.map((f) => `<li>${renderInline(f)}</li>`).join('\n        ')}
      </ul>
    </section>`
      : '';

  const galleryHtml =
    Array.isArray(item.screenshots) && item.screenshots.length > 0
      ? `<section class="section">
      <h2>Скриншоты</h2>
      <div class="gallery">
        ${item.screenshots
          .map(
            (s) => `<figure>
          <a href="../assets/${esc(s.file)}" data-screenshot>
            <img src="../assets/${esc(s.file)}" alt="${esc(s.alt)}" loading="lazy">
          </a>
          <figcaption>${esc(s.caption || s.alt)}</figcaption>
        </figure>`
          )
          .join('\n        ')}
      </div>
    </section>`
      : '';

  const notesHtml =
    Array.isArray(item.installNotes) && item.installNotes.length > 0
      ? `<ul>${item.installNotes.map((n) => `<li>${renderInline(n)}</li>`).join('')}</ul>`
      : '';

  const versionsRows = isPublished
    ? item.versions
        .map(
          (v) =>
            `<tr><td><code>${esc(v.version)}</code></td><td>${esc(formatDateRu(v.publishTimestamp))}</td><td><code>${esc(v.engines.dsh)}</code></td><td>npm</td></tr>`
        )
        .join('\n')
    : `<tr><td colspan="4" class="muted">Пакет находится в процессе первичной публикации в npm.</td></tr>`;

  const eyebrow = item.group === 'recommended' ? `Рекомендуем в DevOS · ${catTitle}` : catTitle;

  const body = `
      <a class="breadcrumb" href="../">← Все плагины</a>
      <section class="hero">
        <div class="plugin-hero">
          <img src="../assets/${esc(item.icon)}" width="88" height="88" alt="">
          <div>
            <div class="eyebrow">${esc(eyebrow)}</div>
            <h1>${esc(item.title)}</h1>
          </div>
        </div>
        <p class="lead">${esc(item.summary || item.description.ru)}</p>
        <div class="facts">${facts.join('')}</div>
        <div class="actions">${actions.join('')}</div>
      </section>
      ${featuresHtml}
      ${galleryHtml}
      ${isPublished ? `
      <section class="section" id="install">
        <h2>Установка и автообновление</h2>
        <ol class="steps">
          <li><strong>Быстрая установка в DSH:</strong> откройте <strong>Настройки → Плагины → Добавить плагин</strong>, введите имя пакета <code>${esc(item.npmPackage)}</code> и нажмите <strong>Установить</strong>.</li>
          <li><strong>Через встроенный Discover:</strong> подключите источник <code>${esc(catalog.site.baseUrl)}index.json</code> (см. инструкцию ниже) и установите <strong>${esc(item.title)}</strong> во вкладке <strong>Откройте для себя</strong>.</li>
          <li><strong>Через dshmarket:</strong> добавьте каталог <code>${esc(catalog.site.baseUrl)}dshmarket.json</code> в <strong>DSH Market → Настройки → Advanced → Plugin catalogs → Add catalog</strong> и установите плагин оттуда.</li>
        </ol>
        ${notesHtml}
        <div class="cli-box">
          <p class="muted">Команда для профиля <code>web</code>. Если запускаете DSH с другим профилем, замените <code>web</code> его именем. В Desktop используйте раздел «Плагины».</p>
          <pre class="command" id="cli-command">${esc(cliCmd)}</pre>
          <div class="cli-actions">
            <button class="button" id="copy-cli" type="button">Копировать команду</button>
            <span id="cli-status" class="status" role="status" aria-live="polite"></span>
          </div>
        </div>
      </section>
      ${renderConnectSources(catalog.site.baseUrl)}` : ''}
      <section class="section">
        <h2>Выпуски в npm</h2>
        <table class="versions-table">
          <thead>
            <tr><th>Версия</th><th>Дата публикации</th><th>Совместимость DSH</th><th>Источник</th></tr>
          </thead>
          <tbody>
            ${versionsRows}
          </tbody>
        </table>
      </section>
      <section class="section">
        <h2>Автор и исходники</h2>
        <p class="muted">${esc(item.author)} · Лицензия ${esc(item.license || 'MIT')}. Плагин не является официальным продуктом DeepSeek.</p>
      </section>`;

  return htmlShell({
    title: `${item.title} — Developer OS`,
    description: item.description.ru,
    canonical: `${catalog.site.baseUrl}${item.slug}/`,
    iconHref: `/dsh-plugins/assets/${item.icon}`,
    body,
    rootPrefix: '../',
  });
}

async function main() {
  const rawYaml = await fs.readFile(path.join(ROOT, 'catalog.yaml'), 'utf8');
  const catalog = yaml.load(rawYaml);
  const baseUrl = catalog.site.baseUrl;
  const defaultEngines = catalog.site.defaultEnginesDsh || '>=0.2.1-rc.1 <0.4.0-0';
  const maxVersions = catalog.site.maxVersionsPerPlugin || 5;
  const release = await expectedRelease(catalog.plugins);
  const released = release && await fetchRelease(release);

  await fs.rm(DIST, { recursive: true, force: true });
  await fs.mkdir(path.join(DIST, 'assets'), { recursive: true });

  // Копируем web/style.css, web/app.js и все ассеты
  await fs.copyFile(path.join(WEB_SRC, 'style.css'), path.join(DIST, 'style.css'));
  await fs.copyFile(path.join(WEB_SRC, 'app.js'), path.join(DIST, 'app.js'));
  const assetEntries = await fs.readdir(ASSETS_SRC, { withFileTypes: true });
  for (const ent of assetEntries) {
    if (ent.isFile()) {
      await fs.copyFile(path.join(ASSETS_SRC, ent.name), path.join(DIST, 'assets', ent.name));
    }
  }

  // Загружаем актуальные метаданные из npm параллельно
  const resolved = await Promise.all(
    catalog.plugins.map(async (pluginCfg) => {
      const packument = pluginCfg.npmPackage === release?.name ? released : await fetchNpmPackument(pluginCfg.npmPackage);
      if (!packument) {
        if (!allowUnpublished) {
          throw new Error(
            `Пакет ${pluginCfg.npmPackage} не найден в npm. Опубликуйте его или запустите с --allow-unpublished.`
          );
        }
        console.warn(`[WARN] Пакет ${pluginCfg.npmPackage} ещё не опубликован в npm — будет скрыт из index.json до публикации.`);
        return { ...pluginCfg, versions: [] };
      }
      const versions = extractVersions(packument, pluginCfg, defaultEngines, maxVersions);
      if (versions.length === 0) {
        if (!allowUnpublished) {
          throw new Error(`Для пакета ${pluginCfg.npmPackage} в npm не найдено ни одной подходящей версии.`);
        }
        console.warn(`[WARN] Для ${pluginCfg.npmPackage} нет подходящих версий — пропущен в index.json.`);
      } else {
        console.log(`[OK] ${pluginCfg.npmPackage} -> latest ${versions[0].version} (${versions.length} верс., dsh ${versions[0].engines.dsh})`);
      }
      return { ...pluginCfg, versions };
    })
  );

  // Собираем Discover v1 index.json (только опубликованные в npm пакеты)
  const indexPlugins = resolved
    .filter((p) => p.versions.length > 0)
    .map((p) => ({
      name: p.npmPackage,
      title: p.title,
      description: p.description,
      icon: `${baseUrl}assets/${p.icon}`,
      author: p.author,
      homepage: `${baseUrl}${p.slug}/`,
      repository: { url: p.repository },
      metadata: {
        category: p.category,
        labels: p.labels,
      },
      versions: p.versions,
    }));

  const indexJson = {
    format: 1,
    title: catalog.site.title,
    description: catalog.site.description,
    metadata: {
      categories: catalog.categories,
      labels: catalog.labels,
    },
    plugins: indexPlugins,
  };

  await fs.writeFile(
    path.join(DIST, 'index.json'),
    JSON.stringify(indexJson, null, 2) + '\n',
    'utf8'
  );

  // Собираем совместимый каталог для плагина dshmarket (dshmarket.json)
  const dshmarketCategories = Object.fromEntries(
    Object.entries(catalog.categories || {}).map(([id, cfg]) => [
      id,
      {
        ru: cfg?.title?.ru || id,
        en: cfg?.title?.en || cfg?.title?.ru || id,
      },
    ])
  );

  const dshmarketPlugins = resolved
    .filter((p) => p.versions.length > 0)
    .map((p) => {
      const latestVersion = p.versions[0]?.version;
      const latestTs = p.versions[0]?.publishTimestamp;
      const screenshots = Array.isArray(p.screenshots)
        ? p.screenshots.map((s) => `${baseUrl}assets/${s.file}`).slice(0, 6)
        : [];
      return {
        name: p.title,
        owner: extractOwner(p.repository, p.author),
        url: p.repository,
        homepage: `${baseUrl}${p.slug}/`,
        category: p.category,
        description: {
          ru: p.description.ru,
          en: p.description.en,
        },
        npm: p.npmPackage,
        install: p.npmPackage,
        ...(latestVersion ? { version: latestVersion } : {}),
        added: formatIsoDate(latestTs),
        ...(screenshots.length > 0 ? { screenshots } : {}),
      };
    });

  const dshmarketJson = {
    label: {
      ru: catalog.site.title?.ru || 'Developer OS',
      en: catalog.site.title?.en || 'Developer OS',
    },
    updated: formatIsoDate(),
    categories: dshmarketCategories,
    plugins: dshmarketPlugins,
  };

  await fs.writeFile(
    path.join(DIST, 'dshmarket.json'),
    JSON.stringify(dshmarketJson, null, 2) + '\n',
    'utf8'
  );

  // Генерируем индивидуальные страницы для каждого плагина
  for (const item of resolved) {
    const slugDir = path.join(DIST, item.slug);
    await fs.mkdir(slugDir, { recursive: true });
    const pageHtml = renderPluginPage(item, catalog);
    await fs.writeFile(path.join(slugDir, 'index.html'), pageHtml, 'utf8');
  }

  // Генерируем главную страницу каталога
  const devosCount = resolved.filter((p) => p.group === 'devos').length;
  const recCount = resolved.filter((p) => p.group === 'recommended').length;
  const cardsHtml = resolved.map((p) => renderCard(p, catalog.categories)).join('\n');

  const mainBody = `
      <section class="hero">
        <div class="eyebrow">Единый каталог расширений</div>
        <h1>Плагины для вашей<br>инженерной среды.</h1>
        <p class="lead">Плагины и русскоязычные форки Developer OS (<code>@devos-dsh/*</code>), а также рекомендованные расширения экосистемы DeepSeek Harness. Опубликованные плагины устанавливаются и обновляются из npm.</p>
      </section>
      ${renderConnectSources(baseUrl)}
      <div class="filter-tabs" role="group" aria-label="Фильтр по группе плагинов">
        <button class="filter-tab active" type="button" data-filter-group="all" aria-pressed="true">Все (${resolved.length})</button>
        <button class="filter-tab" type="button" data-filter-group="devos" aria-pressed="false">Плагины DevOS (${devosCount})</button>
        <button class="filter-tab" type="button" data-filter-group="recommended" aria-pressed="false">Рекомендуемые для DSH (${recCount})</button>
      </div>
      <div class="toolbar">
        <label class="search">
          <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" aria-hidden="true"><circle cx="11" cy="11" r="7"/><path d="m20 20-3.5-3.5"/></svg>
          <span class="sr-only">Поиск плагинов</span>
          <input id="search" type="search" placeholder="Поиск по названию, возможностям или пакету npm...">
        </label>
        <span id="result-count" class="count">Найдено: ${resolved.length}</span>
      </div>
      <div class="grid">
        ${cardsHtml}
      </div>
      <p id="empty" class="empty" hidden>Ничего не найдено по вашему запросу.</p>`;

  const mainHtml = htmlShell({
    title: 'Плагины для DSH — Developer OS',
    description: catalog.site.description.ru,
    canonical: baseUrl,
    iconHref: '/dsh-plugins/assets/chatgpt-codex.svg',
    body: mainBody,
    rootPrefix: '',
  });

  await fs.writeFile(path.join(DIST, 'index.html'), mainHtml, 'utf8');
  console.log(
    `Готово: собрано ${resolved.length} страниц плагинов, ${indexPlugins.length} опубликовано в Discover index.json.`
  );
}

main().catch((err) => {
  console.error('[build_catalog] Ошибка:', err);
  process.exit(1);
});
