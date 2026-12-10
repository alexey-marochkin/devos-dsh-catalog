# Developer OS — Единый каталог плагинов DeepSeek Harness

Репозиторий управляет публичным каталогом плагинов **https://devos.aicent.ru/dsh-plugins/** (встроенный Discover v1: `https://devos.aicent.ru/dsh-plugins/index.json`, плагин `dshmarket`: `https://devos.aicent.ru/dsh-plugins/dshmarket.json`) и общим CI-пайплайном публикации плагинов организации `@devos-dsh/*` в `npm`.

## Как устроена единая система

1. **Единый источник пакетов — `npm`:**
   - Все 12 собственных и форкнутых плагинов Developer OS публикуются в scope `@devos-dsh/*`.
   - 4 рекомендуемых сторонних плагина (`dsh-mnemon`, `dsh-free-search`, `dshmarket`, `dsh-plugin-compat-sync`) берутся напрямую из официальных пакетов в `npm`, но с русскими описаниями и рекомендациями DevOS.
2. **Автоматический CI при изменении любого плагина:**
   - При `git push` в `main` репозитория плагина запускается общий workflow `.github/workflows/reusable-publish-plugin.yml`.
   - Он собирает и проверяет плагин, публикует новую SemVer-версию в `npm` (`--access public --provenance`) и отправляет `repository_dispatch` (`plugin-published`) в этот репозиторий.
3. **Автоматическая пересборка и атомарный деплой каталога:**
   - `.github/workflows/deploy-catalog.yml` читает `catalog.yaml`, запрашивает актуальные версии и `engines.dsh` из `registry.npmjs.org`, генерирует `index.json` и HTML-страницы, валидирует Discover v1 и атомарно деплоит на сервер NS2 через ограниченного SSH-пользователя `devos-deploy`.
   - Дополнительно nightly cron (`04:00 UTC`) каждый день подтягивает свежие версии рекомендуемых сторонних плагинов из `npm`.

## Локальная проверка

```bash
npm install
npm run build:allow-unpublished
npm run validate
```
