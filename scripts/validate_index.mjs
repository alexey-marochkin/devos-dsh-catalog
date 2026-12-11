#!/usr/bin/env node
/**
 * Строгий валидатор индекса Discover format 1 по правилам @deepseek-ai/dsh-plugin-market-index
 * и проверка целостности собранных статических файлов.
 */

import fs from 'node:fs/promises';
import path from 'node:path';
import semver from 'semver';

const PACKAGE_NAME_RE = /^(?:@[a-z0-9][a-z0-9._~-]*\/)?[a-z0-9][a-z0-9._~-]*$/u;
const LANGUAGE_ID_RE = /^[a-z]{2,8}(?:-[a-z0-9]{1,8})*$/u;
const MAX_TIMESTAMP = 1e11;

function assert(cond, msg) {
  if (!cond) throw new Error(msg);
}

function checkLocalizedText(val, jsonPath) {
  if (typeof val === 'string') {
    assert(val.trim().length > 0, `${jsonPath} должен быть непустой строкой`);
    return;
  }
  assert(val && typeof val === 'object' && !Array.isArray(val), `${jsonPath} должен быть строкой или объектом локализации`);
  assert(Object.hasOwn(val, 'en'), `${jsonPath} обязан содержать ключ "en"`);
  for (const [lang, text] of Object.entries(val)) {
    assert(LANGUAGE_ID_RE.test(lang), `${jsonPath}.${lang} имеет некорректный код языка`);
    assert(typeof text === 'string' && text.trim().length > 0, `${jsonPath}.${lang} должен быть непустой строкой`);
  }
}

function checkHttpsUrl(raw, jsonPath, allowFragment = false) {
  assert(typeof raw === 'string' && raw.trim().length > 0, `${jsonPath} должен быть URL`);
  const u = new URL(raw);
  assert(u.protocol === 'https:' || u.protocol === 'http:', `${jsonPath} должен использовать http(s):`);
  assert(!u.username && !u.password, `${jsonPath} не должен содержать учётные данные`);
  if (!allowFragment) {
    assert(!raw.includes('?') && !raw.includes('#'), `${jsonPath} не должен содержать query или fragment`);
  }
}

async function main() {
  const indexPath = path.resolve(process.argv[2] || 'dist/dsh-plugins/index.json');
  const distDir = path.dirname(indexPath);
  const data = JSON.parse(await fs.readFile(indexPath, 'utf8'));

  assert(data.format === 1, '$.format должен быть равен 1');
  checkLocalizedText(data.title, '$.title');
  if (data.description !== undefined) checkLocalizedText(data.description, '$.description');

  const categories = data.metadata?.categories || {};
  const labels = data.metadata?.labels || {};
  for (const [id, cat] of Object.entries(categories)) {
    assert(id.length > 0, 'Пустой id категории');
    checkLocalizedText(cat.title, `$.metadata.categories.${id}.title`);
  }
  for (const [id, lbl] of Object.entries(labels)) {
    assert(id.length > 0, 'Пустой id метки');
    checkLocalizedText(lbl.title, `$.metadata.labels.${id}.title`);
  }

  assert(Array.isArray(data.plugins) && data.plugins.length > 0, '$.plugins должен быть непустым массивом');

  const seenNames = new Set();
  for (let i = 0; i < data.plugins.length; i++) {
    const p = data.plugins[i];
    const base = `$.plugins[${i}]`;
    assert(
      typeof p.name === 'string' && p.name.length <= 214 && PACKAGE_NAME_RE.test(p.name),
      `${base}.name некорректен: ${p.name}`
    );
    assert(!seenNames.has(p.name), `${base}.name дублируется: ${p.name}`);
    seenNames.add(p.name);

    checkLocalizedText(p.title, `${base}.title`);
    checkLocalizedText(p.description, `${base}.description`);
    checkHttpsUrl(p.icon, `${base}.icon`, false);
    checkHttpsUrl(p.homepage, `${base}.homepage`, true);
    if (p.repository?.url) checkHttpsUrl(p.repository.url, `${base}.repository.url`, false);

    // Проверяем, что локальный файл иконки существует в dist/dsh-plugins/assets/
    const iconName = path.basename(new URL(p.icon).pathname);
    await fs.access(path.join(distDir, 'assets', iconName));

    if (p.metadata?.category) {
      assert(Object.hasOwn(categories, p.metadata.category), `${base}.metadata.category ссылается на необъявленную категорию ${p.metadata.category}`);
    }
    if (Array.isArray(p.metadata?.labels)) {
      const seenLabels = new Set();
      for (const lbl of p.metadata.labels) {
        assert(Object.hasOwn(labels, lbl), `${base}.metadata.labels ссылается на необъявленную метку ${lbl}`);
        assert(!seenLabels.has(lbl), `${base}.metadata.labels повторяет метку ${lbl}`);
        seenLabels.add(lbl);
      }
    }

    assert(Array.isArray(p.versions) && p.versions.length > 0, `${base}.versions должен быть непустым`);
    const seenVers = new Set();
    for (let j = 0; j < p.versions.length; j++) {
      const v = p.versions[j];
      const vPath = `${base}.versions[${j}]`;
      assert(semver.valid(v.version) === v.version, `${vPath}.version невалидный SemVer: ${v.version}`);
      assert(!seenVers.has(v.version), `${vPath}.version дублируется: ${v.version}`);
      seenVers.add(v.version);
      assert(
        typeof v.publishTimestamp === 'number' &&
          Number.isInteger(v.publishTimestamp) &&
          v.publishTimestamp > 0 &&
          v.publishTimestamp < MAX_TIMESTAMP,
        `${vPath}.publishTimestamp некорректен: ${v.publishTimestamp}`
      );
      assert(v.source?.type === 'npm', `${vPath}.source.type должен быть "npm" (единая система npm)`);
      assert(
        typeof v.engines?.dsh === 'string' && semver.validRange(v.engines.dsh) !== null,
        `${vPath}.engines.dsh невалидный SemVer range: ${v.engines?.dsh}`
      );
    }
  }

  console.log(`[validate_index] OK: проверено ${data.plugins.length} плагинов в ${indexPath}`);

  // Проверяем совместимый каталог для dshmarket (dshmarket.json)
  const marketPath = path.join(distDir, 'dshmarket.json');
  const market = JSON.parse(await fs.readFile(marketPath, 'utf8'));
  assert(market && typeof market === 'object' && !Array.isArray(market), 'dshmarket.json должен быть объектом');
  assert(Array.isArray(market.plugins) && market.plugins.length === data.plugins.length, 'dshmarket.json: plugins должен совпадать по числу с index.json');
  for (let i = 0; i < market.plugins.length; i++) {
    const p = market.plugins[i];
    const base = `dshmarket.plugins[${i}]`;
    assert(typeof p.name === 'string' && p.name.trim().length > 0, `${base}.name пуст`);
    checkHttpsUrl(p.url, `${base}.url`, true);
    assert(typeof p.category === 'string' && p.category.trim().length > 0, `${base}.category пуст`);
    assert(typeof p.npm === 'string' && PACKAGE_NAME_RE.test(p.npm), `${base}.npm некорректен: ${p.npm}`);
    assert(typeof p.install === 'string' && p.install.trim().length > 0, `${base}.install пуст`);
    assert(p.version === data.plugins[i].versions[0]?.version, `${base}.version не совпадает с актуальной версией в index.json`);
    checkLocalizedText(p.description, `${base}.description`);
    if (Array.isArray(p.screenshots)) {
      for (const shot of p.screenshots) {
        assert(typeof shot === 'string' && /^https:\/\//u.test(shot), `${base}.screenshots должен содержать https:// URL`);
      }
    }
  }
  console.log(`[validate_index] OK: проверено ${market.plugins.length} плагинов в ${marketPath}`);
}

main().catch((err) => {
  console.error('[validate_index] ОШИБКА:', err.message);
  process.exit(1);
});
