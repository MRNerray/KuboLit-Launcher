# Kubolit

Лаунчер Minecraft Java Edition на Electron: вход через **Microsoft** и **Ely.by**, офлайн-аккаунт,
мод-загрузчики **Fabric, Quilt, Forge, NeoForge** и сборка в один **портативный `.exe`**.

**Сайт проекта:** https://mrnerray.github.io/KuboLit-Launcher/ — исходник страницы: [docs/index.html](docs/index.html) (один самодостаточный HTML-файл) · **Релизы:** https://github.com/MRNerray/KuboLit-Launcher/releases

Логика авторизации и запуска повторяет [ElyPrismLauncher / PineconeMC](https://github.com/ElyPrismLauncher/Launcher)
(форк Prism Launcher): те же OAuth2 Device Code Flow, цепочка Xbox Live → XSTS → Minecraft, патч authlib для Ely.by
и запуск Forge/NeoForge через их официальные установщики. Интерфейс написан с нуля по образцу Prism Launcher:
тулбар, список инстансов слева, вкладки инстанса (Обзор, Моды, Миры, Заметки, Настройки) и статус-бар снизу.

Проект не связан с Prism Launcher, PineconeMC, Mojang/Microsoft и Ely.by.

## Возможности

- **Инстансы (как в Prism Launcher)** — у каждого инстанса своя версия, загрузчик, память, Java, заметки и
  собственная папка игры `<game>/instances/<инстанс>/.minecraft` с модами, мирами, ресурспаками и настройками.
  Общие версии, библиотеки, ресурсы, Java и кэш меты лежат в `<game>/` и не дублируются между инстансами.
  Инстансы создаются из интерфейса (кнопка «Добавить инстанс»), переименовываются и удаляются; при первом запуске
  после обновления старые файлы игры (`saves`, `mods`, `resourcepacks`, `options.txt` и др.) автоматически
  переносятся в первый инстанс.
- **Вкладки инстанса**: «Обзор» (сводка, кнопка «Играть», «Что нового», папка), «Моды» (список с названием,
  версией и авторами из `fabric.mod.json` / `quilt.mod.json` / `mods.toml` / `mcmod.info`; включение и выключение
  переименованием в `*.disabled`, удаление, добавление файлов через диалог), «Миры» (чтение `level.dat`: имя,
  режим игры, хардкор, размер, дата; удаление с подтверждением), «Заметки» (автосохранение), «Настройки»
  (название, своя память, своя Java, открыть папку, удалить инстанс).
- **Раздел «Версии»**: в сайдбаре переключатель «Инстансы / Версии». Список всех версий Minecraft с сервера
  Mojang: поиск, фильтры «Релизы», «Снапшоты», «Старые», «Все», «Установленные» со счётчиками, бейджи
  «Последний релиз» / «Установлена» (установлена = клиентский jar уже скачан) и кнопка обновления списка.
  Справа — панель выбранной версии: дата выхода, требуемая Java (мажорная версия и компонент, например
  `java-runtime-delta`), объём (клиент + библиотеки по метаданным Mojang), ресурсы (размер индекса, число
  библиотек), большая кнопка «Играть» (запускает инстанс этой версии, а если инстанса ещё нет — «Создать инстанс»
  и открыть его), кнопки «Открыть инстанс», «Что нового в этой версии» и «Создать инстанс с загрузчиком…»
  (открывает диалог с уже выбранной версией). Под кнопкой — строка «Java N (Temurin/своя) · аккаунт · память».
- **Статусы в сайдбаре**: «Java» (доступные локально Java: своя из настроек, скачанные в `runtimes`, системные;
  для выбранной версии — готова или «скачается») и «Mojang» (связь с piston-meta при загрузке списка версий).
- **Раздел «Аккаунт и скин»** (третья вкладка переключателя в сайдбаре, а также кнопка «Аккаунт» и чип в
  статус-баре): профиль (аватар, ник, тип, UUID), вход Microsoft / Ely.by / офлайн и смена скина.
  - **Microsoft**: «Выбрать PNG…» (проверка, что это PNG 64×64 или 64×32, до 1 МБ), превью текущего и нового
    скина, выбор модели «Классическая (Steve)» / «Тонкие руки (Alex)», загрузка через официальный API
    `POST https://api.minecraftservices.com/minecraft/profile/skins` (multipart `file` + `variant`), сброс
    активного скина (`DELETE .../skins/active`) с подтверждением. Новый скин показывается в лаунчере сразу и
    подхватывается игрой при следующем входе.
  - **Ely.by**: показ текущего скина и кнопка «Открыть ely.by/skins» — публичного API загрузки скина у Ely.by нет
    (см. «Технические нюансы»), поэтому скин меняется на сайте.
  - **Офлайн-аккаунт**: смена скина недоступна, в разделе показано пояснение.
- **Интерфейс в духе Prism Launcher**: тулбар (Добавить инстанс, Запустить, Папка, Что нового, Аккаунт,
  Настройки), сайдбар с переключателем разделов («Инстансы / Версии / Аккаунт») и списком инстансов, вкладки,
  статус-бар с аккаунтом, прогрессом и версией, диалог нового инстанса с выбором версии, загрузчика и его версии,
  раздел «Аккаунт и скин» и шторка «Настройки лаунчера».
- **Вход через Microsoft** — OAuth2 Device Code (`client_id` из `Launcher_MSA_CLIENT_ID` оригинала,
  scope `XboxLive.SignIn XboxLive.offline_access`) → Xbox Live (RPS) → XSTS → `launcher/login` → проверка лицензии →
  профиль. Токен Minecraft обновляется по refresh-token автоматически.
- **Вход через Ely.by** — Device Code Flow, как в `ElyDeviceCodeStep.cpp`
  (`client_id = pineconemc`, scope `account_info offline_access minecraft_server_session`).
- **Офлайн-аккаунт** — никнейм 3–16 символов, UUID по `UUID.nameUUIDFromBytes("OfflinePlayer:" + ник)`.
- **Список версий** с piston-meta.mojang.com: релизы, снапшоты и старые версии, поиск по списку в диалоге
  создания инстанса.
- **Мод-загрузчики** (чипы «Ванилла / Fabric / Quilt / Forge / NeoForge» + выбор версии загрузчика):
  - **Fabric / Quilt** — готовый профиль версии из официального meta-API (`inheritsFrom` = версия Minecraft);
  - **Forge / NeoForge** — официальный installer jar запускается в headless-режиме
    (`java -jar installer.jar --installClient <папка игры>`), как это принято у сторонних лаунчеров.
  - Для версий без загрузчика чип недоступен (например, NeoForge — только для Minecraft ≥ 1.20.2, Fabric — ≥ 1.14).
- **Наследование версий**: `resolveVersion` разворачивает цепочку `inheritsFrom`, объединяет библиотеки и
  аргументы (game/jvm), подставляет клиентский jar родительской версии.
- **Что нового (на русском)**: кнопки «Что нового» в тулбаре и «Что нового в этой версии» на вкладке «Обзор»
  (берётся версия активного инстанса) открывают шторку с описанием
  изменений из русской Minecraft Wiki (`ru.minecraft.wiki`): сводка, разделы «Нововведения» / «Изменения» /
  «Исправления», подзаголовки (блоки, предметы, мобы…) и списки. Для длинных статей показывается первые
  180 пунктов, остальное — по кнопке «Открыть статью в браузере»; ответы кэшируются на 7 дней.
- **Загрузка игры**: клиент, библиотеки, natives (старая и новая схемы), ресурсы с проверкой SHA-1.
- **Java**: ищет подходящую установленную (`JAVA_HOME`/`PATH`/Program Files) или сама скачивает JRE Temurin
  (Adoptium) нужной мажорной версии в `<папка данных>/runtimes/java-<N>`. В настройках инстанса можно указать
  свою Java, иначе используется общая настройка.
- **Патч Ely.by** (как в `ElyPatchTask.cpp`): подмена `com.mojang:authlib` на `by.ely:authlib` с
  `meta.pineconemc.ru`, иначе — `authlib-injector`. Для Microsoft-аккаунтов патч не применяется.
- **Прогресс и статус**: полоса подготовки (версия, загрузчик, библиотеки, ресурсы, Java) показывается на вкладке
  «Обзор» и дублируется в статус-баре; в сайдбаре у запущенного инстанса горит зелёная точка.
- **Портативный exe**: `dist/Kubolit-<версия>.exe` — один файл, ничего не устанавливает.
  Настройки и игра хранятся в `%APPDATA%\Kubolit\` (или в папке из `KUBOLIT_USER_DATA`).
  Прежнее название лаунчера — Minimal Launcher: при первом запуске Kubolit настройки, аккаунт и кэш «Что нового»
  из `%APPDATA%\Minimal Launcher\` копируются в `%APPDATA%\Kubolit\`, а папка `game` переносится туда же
  (путь `gameDir` в настройках обновляется); старая папка не удаляется.

## Запуск

Готовый файл: `dist/Kubolit-1.0.0.exe` (Windows 10/11 x64, ~90 МБ).

Из исходников (нужен Node.js 18+):

```bat
npm install
npm start
```

или `launch.cmd` (запуск без окна консоли).

Сборка exe:

```bat
npm run dist
```

→ `dist/Kubolit-1.0.0.exe` (electron-builder, target `portable`, иконка `build/icon.ico`).

## Где хранятся данные

`%APPDATA%\Kubolit\` (или `KUBOLIT_USER_DATA`; прежняя переменная `MINIMAL_LAUNCHER_USER_DATA` тоже поддерживается):

- `settings.json` — настройки лаунчера (папка данных, память и Java по умолчанию, последняя выбранная версия);
- `account.json` — аккаунт; токены шифруются средствами ОС (`safeStorage` / DPAPI), если доступно;
- `changelog\` — кэш описаний «Что нового» (JSON, 7 дней);
- `game\` — папка данных лаунчера (меняется в «Настройках лаунчера»):
  - общие для всех инстансов `versions\`, `libraries\`, `assets\`, `runtimes\`, `ely\`, `loaders\`;
  - `instances\<инстанс>\instance.json` — метаданные инстанса (название, версия, загрузчик, память, Java,
    заметки, даты создания и последнего запуска);
  - `instances\<инстанс>\.minecraft\` — папка игры инстанса: `mods\`, `saves\`, `resourcepacks\`, `options.txt`,
    `logs\game.log` и всё остальное, что создаёт игра.
- Выбранный инстанс запоминается в `localStorage` окна.

## Как это соотносится с исходниками ElyPrismLauncher

| Оригинал (C++/Qt) | Здесь (Node/Electron) |
| --- | --- |
| `MSADeviceCodeStep.cpp`, `XboxUserStep.cpp`, `XboxAuthorizationStep.cpp`, `LauncherLoginStep.cpp`, `EntitlementsStep.cpp` | `src/core/msa-auth.js` — вход Microsoft |
| `ElyDeviceCodeStep.cpp`, `ElyYggdrasilTokenStep.cpp`, `MinecraftProfileStepEly.cpp` | `src/core/ely-auth.js` — вход Ely.by |
| `MinecraftAccount.cpp` (`fillSession`, `typeString`) | `minecraft.js` — `buildLaunchArgs` (`user_type`: `msa` / `offline`) |
| `ElyPatchTask.cpp` | `minecraft.js` — `resolveLibraries`, `resolveElyAuthlib`, `resolveAuthlibInjector` |
| `LaunchController.cpp`, `launcher/minecraft/launch/*` | `src/core/launcher.js`, `src/core/minecraft.js`, `src/core/java.js` |
| Мод-загрузчики (у оригинала — мета + ForgeWrapper) | `src/core/loaders.js` — meta Fabric/Quilt + официальные установщики Forge/NeoForge |
| `launcher/instances/*` (инстансы, папки игры, моды) | `src/core/instances.js` — инстансы, моды, миры, заметки, перенос старых файлов |
| `launcher/ui/**` | `src/renderer/*` — собственный интерфейс в духе Prism (сайдбар, вкладки, тулбар, статус-бар) |

### Технические нюансы

- **Forge/NeoForge и `-DignoreList`.** В version JSON загрузчика есть `-DignoreList=client-extra,...`; клиентский
  jar версии (например, `1.21.4.jar`) в этот список не входит. ModLauncher 10/11 тогда попадает в игровой слой
  модулей как автоматический модуль (`_1._21._4`) и конфликтует с модулем `minecraft`, который он же строит из
  того же jar. Лаунчер дописывает имя клиентского jar в существующий `-DignoreList` — после этого Forge 1.20.1 и
  NeoForge 1.21.4 запускаются штатно.
- **Список загрузчиков Quilt** (`meta.quiltmc.org`, ~900 КБ JSON) зависает в Node fetch; `loaders.js` забирает его
  системным `curl.exe` (есть в Windows 10+) с запасным вариантом через fetch. Тем же способом (curl → fetch)
  запрашиваются списки Fabric и версии Fabric/Quilt-профилей — на случай «зависания» встроенного fetch.
- **NeoForge 1.20.1** не предлагается: нумерация NeoForge начинается с Minecraft 1.20.2 (для 1.20.1 есть Forge).
- **Смена скина.** Для аккаунта Microsoft используется официальный Minecraft Services API
  (`POST https://api.minecraftservices.com/minecraft/profile/skins`, multipart `file` + `variant=classic|slim`;
  сброс — `DELETE .../skins/active`), как в Prism Launcher / ElyPrismLauncher (`SkinRequests.cpp`). Перед отправкой
  файл проверяется: сигнатура PNG и размеры 64×64 или 64×32, до 1 МБ. У Ely.by публичного API загрузки скина нет
  (в `docs.ely.by` описана только выдача скинов через `skinsystem.ely.by`; запросы к `authserver.ely.by/api/account/skin`
  отвечают 404, а ElyPrismLauncher умеет загружать скин только через Mojang API), поэтому для Ely.by в разделе
  показывается текущий скин и ссылка на сайт `ely.by/skins`.
- **«Что нового»** берётся через MediaWiki API `ru.minecraft.wiki` (`action=parse&prop=wikitext&redirects=1`),
  wikitext разбирается в простые текстовые блоки (шаблоны, ссылки, сноски, таблицы и `{{Исправления|…}}`
  преобразуются), поэтому в окно попадает только текст без HTML. Если статьи для версии нет — показывается
  сообщение и ссылка на вики; если сети нет — отдаётся сохранённая копия из кэша.

## Структура проекта

```
minimal-launcher/
├─ launch.cmd               запуск из исходников без консоли
├─ package.json             зависимости, настройки electron-builder
├─ README.md
├─ build/icon.ico           иконка приложения (256×256)
├─ dist/                    собранный портативный exe (после `npm run dist`)
└─ src/
   ├─ main.js               главный процесс Electron: окно, IPC, аккаунт, загрузчики, запуск
   ├─ preload.js            безопасный мост (contextBridge, белые списки каналов)
   ├─ core/
   │  ├─ msa-auth.js        вход Microsoft: device code → Xbox → XSTS → Minecraft, refresh, профиль
   │  ├─ ely-auth.js        вход Ely.by: device code, refresh, профиль, офлайн-аккаунт
   │  ├─ loaders.js         Fabric/Quilt/Forge/NeoForge: списки версий, установка, id версий
   │  ├─ instances.js       инстансы (метаданные, папки), моды (.disabled, мета), миры (level.dat), перенос старых файлов
   │  ├─ changelog.js       «Что нового»: ru.minecraft.wiki API, разбор wikitext, кэш
   │  ├─ minecraft.js       манифест, наследование версий, библиотеки, natives, assets, аргументы, патч Ely.by
   │  ├─ java.js            поиск Java, загрузка JRE Temurin, распаковка, список доступных Java
   │  ├─ skins.js           проверка PNG-скина, загрузка/сброс скина через Minecraft Services API
   │  ├─ launcher.js        оркестрация подготовки и запуска игры для выбранного инстанса
   │  ├─ net.js             загрузка файлов с SHA-1, повторами и прогрессом
   │  └─ store.js           настройки и аккаунт (шифрование токенов через safeStorage)
   └─ renderer/
      ├─ index.html         разметка: тулбар, сайдбар, вкладки, статус-бар, диалоги
      ├─ styles.css         тёмная тема, один акцентный цвет, адаптация под узкое окно
      └─ app.js             состояние интерфейса: инстансы, вкладки, моды, миры, заметки, аккаунт, прогресс
```

## Ограничения

- Платформа: Windows 10/11 x64 (используются `java.exe`, `curl.exe`, `tar.exe`, DPAPI).
- Сборки (modpack'и) целиком не устанавливаются: моды добавляются во вкладке «Моды» файлами `.jar`/`.zip`
  (или кладутся в папку `mods` инстанса вручную), версия и загрузчик выбираются при создании инстанса и потом не
  меняются — для другой версии создайте новый инстанс.
- NeoForge — только для Minecraft ≥ 1.20.2; Fabric — для ≥ 1.14.
- В exe нет автообновления; сборка без подписи (SmartScreen может предупредить при первом запуске).
- Для публичного распространения своего форка зарегистрируйте собственные `client_id` в Microsoft Identity Platform
  и Ely.by и замените `CLIENT_ID` в `src/core/msa-auth.js` / `src/core/ely-auth.js` (сейчас используются
  идентификаторы из оригинального `CMakeLists.txt`).

## Лицензия

GPL-3.0-only — как у оригинального проекта. Фирменные материалы ElyPrismLauncher/PineconeMC не используются.
