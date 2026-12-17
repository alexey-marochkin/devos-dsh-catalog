# Developer OS — Единый каталог плагинов DeepSeek Harness

Репозиторий управляет публичным каталогом плагинов **https://devos.aicent.ru/dsh-plugins/** (встроенный Discover v1: `https://devos.aicent.ru/dsh-plugins/index.json`, плагин `dshmarket`: `https://devos.aicent.ru/dsh-plugins/dshmarket.json`) и общим CI-пайплайном публикации плагинов организации `@devos-dsh/*` в `npm`.

## Как устроена единая система

1. **Единый источник пакетов — `npm`:**
   - Собственные плагины и форки Developer OS перечислены в `catalog.yaml` с группой `devos` и публикуются в scope `@devos-dsh/*`. До появления версии в npm на сайте доступно только описание, без команды установки и без записи в обоих индексах.
   - 4 рекомендуемых сторонних плагина (`dsh-mnemon`, `dsh-free-search`, `dshmarket`, `dsh-plugin-compat-sync`) берутся напрямую из официальных пакетов в `npm`, но с русскими описаниями и рекомендациями DevOS.
2. **Автоматический CI при изменении любого плагина:**
   - В подключённых репозиториях `git push` в `main` запускает общий workflow `.github/workflows/reusable-publish-plugin.yml`. Для пакетов с `os: [win32]` передайте `windows-only: true` в `with` вызывающего workflow. По умолчанию используется Ubuntu.
   - После сборки и тестов workflow публикует новую SemVer-версию в `npm` (`--access public --provenance`). Занятую версию не переиздаёт. При наличии `CATALOG_DISPATCH_TOKEN` после публикации отправляет `repository_dispatch` (`plugin-published`) в этот репозиторий.
   - Для проверки выпуска сравните `gitHead` и аттестацию npm с коммитом сборки, SHA-512 архива с `dist.integrity`, а `latest` — с версией на странице и в обоих индексах. Если отстал только каталог, пересоберите его без перевыпуска пакета.
3. **Автоматическая пересборка и атомарный деплой каталога:**
   - `.github/workflows/deploy-catalog.yml` читает `catalog.yaml`, запрашивает актуальные версии и `engines.dsh` из `registry.npmjs.org`, генерирует `index.json` и HTML-страницы, валидирует Discover v1 и атомарно деплоит на сервер NS2 через ограниченного SSH-пользователя `devos-deploy`.
   - Для события `plugin-published` сборщик сверяет `client_payload.package`, `repo` и `version` с реестром и npm. Если npm ещё не показывает пакет или `latest` отстаёт, выполняются до 12 повторов с интервалом 15 секунд. При неудаче сборка останавливается до деплоя даже с `--allow-unpublished`. Если уже вышла более новая версия, сохраняется актуальная `latest`. Повторять нужно сборку каталога, не публикацию пакета.
   - Дополнительно nightly cron (`04:00 UTC`) каждый день подтягивает свежие версии рекомендуемых сторонних плагинов из `npm`.

## Локальная проверка

```bash
npm install
npm run build:allow-unpublished
npm run validate
```

Проверка сопоставляет оба индекса и страницы с `catalog.yaml`. На странице выпущенного пакета команда для Web имеет вид `dsh plugin --profile web add <имя-пакета>`. Указывать профиль нужно перед `add`. На страницах ожидаемых выпусков кнопка установки и команда отсутствуют.
