# Автодвор 1.2.2 на Coolify

Сервер использует механику и Telegram-команды версии 1.2.2. Игра и платежи работают на новом сервере, сохранения лежат в SQLite в каталоге `/data`. Вариант с переносом старых аккаунтов сохраняет прежний ID из гаража. Для первого входа каждого аккаунта новый сервер получает его прежний внутренний ID у Cloudflare и запоминает соответствие. Старый Worker нужен для этого запроса, пока могут входить ещё не сопоставленные аккаунты.

## 1. Подготовить новое приложение

1. Распакуй архив и загрузи его содержимое в приватный репозиторий GitHub. `Dockerfile` и `package.json` должны быть в корне. Снимок базы, секреты и каталог `data` держи вне Git.
2. Создай приложение в Coolify из этого репозитория. Выбери ветку `main`, Build Pack **Dockerfile**, Base Directory `/`, Dockerfile Location `/Dockerfile`, Ports Exposes `3000`. Укажи HTTPS-домен игры.
3. В **Persistent Storage** добавь постоянную папку — **Directory Mount**. Source Path на VPS, например `/srv/avtodvor-data`, Destination Path `/data`. На VPS создай папку командой `sudo install -d -m 750 -o 1000 -g 1000 /srv/avtodvor-data`. Контейнер работает от пользователя с UID 1000. Реплика должна быть одна. В **Advanced → Container** выбери **Consistent name (no rolling updates)**, чтобы при обновлении два экземпляра не работали с одной базой. При замене контейнера будет короткий перерыв.
4. В **Environment Variables** задай следующие значения для запуска приложения. Для пробы используй отдельное приложение, отдельный каталог данных и тестового бота. Для основной игры оставь её отдельный каталог пустым до импорта.

| Переменная | Значение |
|---|---|
| `PUBLIC_BASE_URL` | HTTPS-адрес нового приложения, например `https://game.example.com` |
| `TELEGRAM_BOT_TOKEN` | Токен текущего бота из BotFather. Для теста используй токен отдельного бота |
| `TELEGRAM_WEBHOOK_SECRET` | Тот же секрет вебхука, что в Cloudflare, или новый секрет для нового адреса. При переключении скрипт запросит именно это значение |
| `AVTODVOR_ADMIN_ID` | Твой числовой Telegram ID из `/myid`. Это отдельный ID, а не 10 символов из гаража |
| `VIP_SUPPORT_URL` | Твоя ссылка поддержки в Telegram. Для текущей игры `https://t.me/avtodvor_game` |
| `PREMIUM_TEST_SAVE_CODE` | Если в Cloudflare задан список тестовых VIP-аккаунтов, перенеси его тоже |
| `LEGACY_RESOLVE_URL` | HTTPS-адрес старого Worker. Нужен при импорте старой базы |
| `MIGRATION_RESOLVE_SECRET` | Отдельный случайный секрет, одинаковый в старом Worker и Coolify. Нужен при импорте |
| `TELEGRAM_POLLING` | `1`, если Telegram не может достучаться до сервера (в `getWebhookInfo` ошибка `Connection timed out`). Сервер сам забирает обновления бота через `getUpdates` и при запуске снимает вебхук. `TELEGRAM_WEBHOOK_SECRET` всё равно нужен |
| `NODE_USE_ENV_PROXY`, `HTTP_PROXY`, `NO_PROXY` | Если с сервера `api.telegram.org` открывается только через прокси: `1`, адрес HTTP-прокси вида `http://host:port`, `localhost,127.0.0.1`. Без `NO_PROXY` проверка здоровья контейнера пойдёт через прокси и не пройдёт |

С `TELEGRAM_POLLING=1` не запускай `tools/set-telegram.ps1`: он снова поставит вебхук, и сервер перестанет получать обновления до следующего перезапуска. Кнопку меню в этом режиме настрой в BotFather.

## 2. Снять данные с Cloudflare

Запускай этот этап после проверки тестового приложения. Во время экспорта старая игра будет временно закрыта для записей.

1. В папке архива выполни `npx wrangler@4.171.0 deploy --dry-run --config wrangler.jsonc`. Проверь, что целевой Worker в конфигурации — действующий `avtodvor-game-test`. Затем выполни ту же команду без `--dry-run`. Этот Worker добавляет пути для выгрузки и сопоставления ID.
2. Создай два разных случайных значения по 64 шестнадцатеричных символа. Выполни команду ниже дважды и сохрани каждое значение отдельно.

   ```powershell
   node -e "console.log(require('node:crypto').randomBytes(32).toString('hex'))"
   ```

3. В Cloudflare в **Settings → Variables and Secrets** задай секреты `MIGRATION_EXPORT_SECRET` и `MIGRATION_RESOLVE_SECRET`. Добавь обычную переменную `AVTODVOR_MIGRATION_FREEZE=1`. Дождись, пока старый Mini App покажет сообщение о переезде и уже начатые запросы завершатся. Платёжный вебхук в это время отвечает кодом 503, чтобы Telegram мог повторить доставку при переключении. Начинать новые платежи в окно миграции не следует.
4. Создай Cloudflare API Token с доступом на чтение **Workers Scripts** для своего аккаунта. Возьми **Account ID** из Cloudflare. На ПК с Node.js 24 выполни в PowerShell в папке проекта следующие команды. Вставь аккаунт и адрес своего Worker.

   ```powershell
   $env:CF_ACCOUNT_ID = 'ACCOUNT_ID'
   $env:CF_WORKER_URL = 'https://avtodvor-game-test.karmenak55.workers.dev'
   $env:CF_API_TOKEN = [System.Net.NetworkCredential]::new('', (Read-Host 'Cloudflare API token' -AsSecureString)).Password
   $env:MIGRATION_EXPORT_SECRET = [System.Net.NetworkCredential]::new('', (Read-Host 'Migration export secret' -AsSecureString)).Password
   node tools/export.mjs cloudflare.jsonl
   Remove-Item Env:CF_API_TOKEN, Env:MIGRATION_EXPORT_SECRET
   ```

   Если скрипт просит `CF_PROFILE_NAMESPACE_ID`, получи точный ID пространства класса `PlayerProfile` из Cloudflare и задай его в переменной окружения перед повтором. Экспорт должен вывести количество профилей и строк. Сохрани файл приватно, в нём профили и платежные записи.

## 3. Импортировать данные и переключить бота

1. До первого запуска основного контейнера положи `cloudflare.jsonl` в папку, примонтированную как `/data`. Через SSH можно загрузить файл сначала в домашний каталог VPS, затем выполнить `sudo install -m 600 -o 1000 -g 1000 ~/cloudflare.jsonl /srv/avtodvor-data/cloudflare.jsonl`. Импорт срабатывает на пустом томе, при наличии `/data/state` сервер использует существующую базу. Том тестового приложения для импорта не подходит.
2. Запусти основное приложение. В логах Coolify проверь `Imported … rows`, затем открой `/health` на HTTPS-домене. Открой новую версию с тем же ботом через тестовую кнопку или временную настройку Mini App в BotFather. Сверь ID из гаража, баланс, машины и VIP со старыми значениями. Сохрани копию снимка отдельно от VPS.
3. Переключи текущий вебхук и кнопку меню. Скрипт проверит текущий адрес перед сменой. Ввод токена и секрета скрыт.

   ```powershell
   powershell -ExecutionPolicy Bypass -File .\tools\set-telegram.ps1 -NewUrl 'https://game.example.com' -ExpectedOldUrl 'https://avtodvor-game-test.karmenak55.workers.dev'
   ```

   Если у бота отдельно настроен **Main Mini App** или ссылочный Mini App, обнови его URL в BotFather. Старые сообщения с кнопками могут по-прежнему содержать прежний адрес. Проверь свежую кнопку из `/start`.
4. Проверь `/myid`, `/timer`, `/findplayer` со своего аккаунта и игру со второго аккаунта. Удали `MIGRATION_EXPORT_SECRET` из старого Worker после успешного переноса. Оставь там `AVTODVOR_MIGRATION_FREEZE=1` и `MIGRATION_RESOLVE_SECRET` для сопоставления ID. После первых записей на новом сервере при обратном переключении нужно отдельно сверять новые сделки и платежи. Старый и новый серверы не должны одновременно принимать записывающие запросы основной игры.

## Админ-команды

Команды администратора отправляй в личный чат бота с аккаунта, чей числовой ID указан в `AVTODVOR_ADMIN_ID`. Для команд с `ID_ИГРОКА` бери ID из гаража. Он состоит из десяти символов.

| Команда | Действие |
|---|---|
| `/myid` | Показывает числовой Telegram ID |
| `/timer` | Показывает время до конца сезона |
| `/findplayer ID_ИГРОКА` | Находит профиль, также принимает `@username` |
| `/idcars` | Показывает ID моделей |
| `/addcar ID_ИГРОКА ID_МАШИНЫ` | Добавляет модель в гараж |
| `/addallcars ID_ИГРОКА` | Добавляет коллекцию машин |
| `/setmoneybalance ID_ИГРОКА СУММА` | Устанавливает баланс |
| `/resetprog ID_ИГРОКА` | Запрашивает подтверждение сброса профиля |
| `/returnstars ID_ИГРОКА` | Показывает платежи и запрашивает подтверждение возврата |
| `/vipeall` | Запрашивает подтверждение досрочного завершения сезона |
| `/resetallgame` | Запрашивает подтверждение полного сброса игры |

Для возвратов Stars используй тот же бот, через который проходил платёж. При переезде переносятся записи о заказах и списаниях. Telegram по-прежнему обрабатывает сам возврат по исходному платежу.

## Следующие обновления

В Coolify включи **Advanced → Deployment → Auto deploy → Deploy on push (webhooks)**, если репозиторий подключён через GitHub App. После коммита и `git push origin main` Coolify соберёт новый контейнер. Тот же каталог `/data` подключается к каждой версии.
