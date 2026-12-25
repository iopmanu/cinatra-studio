# CINATRA Studio на одном сервере

## Релизы, модель истории и сервис ранжирования

Для полной версии подготовьте [базу из трёх снимков MovieLens](https://github.com/iopmanu/cinatra/blob/cinatra/clip-ranking/offline-processing/catalog/README.md). Сохраните её отдельно. Подготовка [релизов](https://github.com/iopmanu/cinatra/blob/cinatra/clip-ranking/offline-processing/catalog/RELEASES.md) создаёт новую папку со старыми признаками, новыми ключами и файлом `release-prior.tsv`. Дополнение `release.yaml` включает источник в графе. Файлы модели истории и графов собираются отдельно на исходной базе. Путь к модели указывается через `CINATRA_SHELF_PROJECTION`, к файлам соседей — через настройки из [описания выдачи](../evaluation/SHELF.md).

Команды запускаются из `studio/`. Задайте абсолютные пути `CINATRA_RANKER_REPO`, `BASE_CATALOG`, `CINATRA_SHELF_PROJECTION` и новый путь `CINATRA_MOVIELENS`. Перед запуском проверьте итоговую конфигурацию со всеми нужными файлами `-f`.

```bash
python "$CINATRA_RANKER_REPO/offline-processing/catalog/release_catalog.py" "$BASE_CATALOG" "$CINATRA_MOVIELENS"
docker compose -f deploy/compose.yaml -f deploy/release.yaml -f deploy/projection.yaml config -q
```

Если обученные веса пока не готовы, опустите `-f deploy/projection.yaml`. Для прежнего каталога без расширения опустите также `-f deploy/release.yaml`. Пересоберите документы поиска после замены файлов библиотеки. Новый каталог даёт 88 157 карточек и 3 461 фильм со сценами. Без доступа к CDN интерфейс оставляет локальную иллюстрацию. Название, фильтры и ссылки работают в обоих режимах.

## Поиск по сценам

Для [подбора по выбранной сцене](../evaluation/RELATED.md) нужен снимок с векторами. После обновления справочника пересоберите снимок и перезапустите ранжировщик и web с одной ревизией. В режиме поиска по словам ссылка на похожие эпизоды скрыта. Положительное значение поля `relatedScenes` в `/api/health` показывает число доступных исходных сцен.

Для [поиска в публичных описаниях](../evaluation/DOCUMENTS.md) нужен дополнительный снимок на сервере. Используйте версию [ранжировщика с подбором по образцу и индексом кандидатов](https://github.com/iopmanu/cinatra/commit/bfbd29f48c52143eee16cad1f41fb0598d7a2a1c) или более новую. Команды ниже выполняются из каталога `studio` с установленными зависимостями из `requirements.txt`. Поскольку сборщик проверяет хеши весов, подготовку можно выполнить на отдельной машине. В каталог результата записываются только публичные метаданные, векторы и контрольная сумма.

Для режима по словам достаточно выполнить следующие команды. Выберите пустой путь для нового снимка. У пользователя контейнера должен быть доступ на чтение.

```bash
export CINATRA_DOCUMENT_SHARD="$PWD/../documents-words-1"
python public_search.py --lexical --models "$CINATRA_DOCUMENT_SHARD"
docker compose -f deploy/compose.yaml -f deploy/documents.yaml config -q
```

Для режима по смыслу дополнительно нужны две модели. Первая уже есть в стандартном образе web. Для сборки снимка обе модели нужны локально. Во время работы веса читаются с диска.

```bash
export CINATRA_QUERY_MODEL="$PWD/../models/query"
export CINATRA_TEXT_MODEL="$PWD/../models/e5"
export CINATRA_DOCUMENT_SHARD="$PWD/../documents-hybrid-1"
python semantic.py --download --models "$CINATRA_QUERY_MODEL"
python public_search.py --download --models "$CINATRA_TEXT_MODEL"
OMP_NUM_THREADS=1 OPENBLAS_NUM_THREADS=1 python public_search.py --build --models "$CINATRA_DOCUMENT_SHARD"
docker compose -f deploy/compose.yaml -f deploy/documents.yaml -f deploy/document-model.yaml config -q
```

Добавьте соответствующие файлы `-f` к своей команде `docker compose` с остальными настройками и запустите `up -d --build`. Сервис ranker монтирует справочник только для чтения. Сервис web видит тот же снимок и каталог весов E5. В режиме по смыслу `CINATRA_WARM_SEARCH=1` запускает обе модели в фоне сразу после открытия HTTP-порта. При ограниченной памяти можно выставить `0` и загружать каждую модель по первому запросу. Учитывайте около 640 МБ RSS процесса поиска по описаниям и 230 МБ процесса поиска по кадрам в тестовой конфигурации Linux. Эти числа не включают ранкер, web и обработку загрузок.

После замены `official-scenes.json`, `titles-ru.json`, `labels-ru.json`, `descriptions.json` или `contexts.json` соберите снимок в новом каталоге, обновите путь, синхронно обновите web и ranker. Проверка после запуска

```bash
curl -fsS http://127.0.0.1:3000/api/health
curl -fsS http://127.0.0.1:3000/api/search/directory -H 'Content-Type: application/json' \
  -d '{"query":"Матрица таблетка","limit":2}'
```

В первом ответе ожидается `directorySearch: true`. На внутреннем порту ранжировщика в `GET /health` проверьте `documents.indexedReferences`. Это число подготовленных строк для [поиска похожих сцен](../evaluation/RELATED.md#как-ускорили-подбор-по-образцу). Старые снимки без списков кандидатов используют полный перебор. При работающем смысловом поиске `directoryWorker` переходит в `ready`, во втором ответе `dense: true`. Если модель недоступна, остаётся поиск по словам. При несовпадении версий метаданных запрос вернёт 503. Загрузки и локальный поиск работают независимо.

## Поиск сцен

Образ web загружает через `semantic.py` три файла мультиязычной модели, около 139 МБ. На этапе сборки проверяются размер и SHA-256, а при первом запросе они проверяются повторно. В контейнере задан `CINATRA_QUERY_MODEL=/app/models/query`. Для сборки без дополнительной модели используйте `docker compose build --build-arg WITH_SCENE_SEARCH=0 web`. Поиск визуально похожих сцен остаётся доступен по векторам, полученным при анализе видео. Нужен ранжировщик с `/v2/search` и `search.pbtxt`.

`GET /api/health` возвращает `sceneSearch`, `similarScenes` и состояние `searchWorker`. Значение `cold` означает запуск по первому текстовому запросу. Чтобы прогреть модель без оценки фильма или показа, запустите `sh verify.sh`. [Проверка качества и ручная установка](../evaluation/SEMANTIC.md).

## Расширенная библиотека

Можно оставить базовый каталог или [собрать каталог latest-small, 25M и 32M](https://github.com/iopmanu/cinatra/blob/cinatra/clip-ranking/offline-processing/catalog/README.md). Перед запуском задайте абсолютный путь к объединённой папке через `CINATRA_MOVIELENS`, а к [собранной библиотеке](../library/SILENT_FILMS.md) через `STUDIO_SHOWCASE`. Если используете расширенный набор, пропустите команды подготовки latest-small ниже. Для исходной съёмки Земли нужен также `STUDIO_DEMO`. Обновите обе части приложения вместе. С файлом `links.csv` в каталоге с дополнениями 25M и 32M доступно 87 980 карточек из 87 989 записей. Базовая модель использует 100 836 оценок из latest-small. [Индекс для персонального ранжирования](https://github.com/iopmanu/cinatra/blob/cinatra/clip-ranking/offline-processing/catalog/AFFINITY.md) собирается отдельно на данных 25M.
Для показа количества голосов и средних оценок из большого снимка запустите [сборку агрегатов](https://github.com/iopmanu/cinatra/blob/cinatra/clip-ranking/offline-processing/catalog/DISPLAY.md) после подготовки каталога. Положите полученный `display-32m.csv` рядом с `links.csv` в папке `CINATRA_MOVIELENS` до запуска Java. Файл подключается с тем же томом. Результат виден в [карточке фильма](../SOURCE.md#откуда-берутся-оценки).


Пользователь открывает веб-приложение. Node.js принимает видео, запускает локальный Python-процесс с FFmpeg и CLIP, ведёт историю в SQLite и вызывает приватный Java-сервис через HTTP. Java получает признаки клипов и сигналы предпочтений, загружает MovieLens и формирует обе выдачи. Только веб-приложение слушает порт хоста, по умолчанию `127.0.0.1:3000`. У ранжировщика нет порта на хосте и нет доступа к внешней сети.

Чтобы добавить [современную подборку](../library/open_films/README.md), соберите её поверх исходной библиотеки и направьте `STUDIO_SHOWCASE` на новую папку. При обновлении сохраните том SQLite с историей показов и скрытиями. [Каталог официальных ссылок](../library/official/README.md) входит в образ Studio как JSON. Приложению не нужны ключи YouTube.

## Русская речь по желанию

До запуска Compose в каталоге `front/studio/deploy` можно подготовить модель на хосте. Потребуется доступ к alphacephei.com или [проверенный архив](../SPEECH.md). В Docker модель читается из отдельной папки без права записи.

```sh
export CINATRA_SPEECH="$(cd ../../.. && pwd)/speech-models"
python3 ../transcribe.py --download-model
chmod -R a+rX "$CINATRA_SPEECH"
```

Сохраните переменную при повторном запуске. Без неё используйте импорт SRT и WebVTT. Сначала обновите [ядро](https://github.com/iopmanu/cinatra/pull/52), затем Studio. Нужны `/v2/discovery`, `/v2/draft` и `/v2/brief-lexicon`. При смене словаря или примеров истории перезапустите web, чтобы он заново прочитал справочники. Выполните `sh verify.sh` для проверки. Образ веб-сервиса подготавливает кеш 77 текстовых векторов CLIP. Текст субтитров в образ не входит.

## Первый запуск

Понадобятся Linux, Docker Engine с BuildKit и Docker Compose v2.17+ с поддержкой `additional_contexts`. Для сборки нужен доступ к Docker Hub, Debian, PyPI, Hugging Face и Maven Central. CPU достаточно. Для учебного запуска разумно выделить 4 ядра, 8 ГБ RAM и 15 ГБ диска с запасом для загрузок. При хранении слоёв Docker через vfs потребуется больше места. Размер видеотеки учтите отдельно.

Для каталога потребуются Python 3 на хосте и доступ к [набору GroupLens и условиям использования](../SOURCE.md). Держите две рабочие копии рядом. В `front/` должна быть папка `studio/`, а в соседней `ranker/` — Java-репозиторий с модулем `services/clips`. Если они расположены иначе, задайте абсолютный путь к Java-репозиторию через `CINATRA_RANKER_REPO`. Исходники и учётные данные Git пользователям передавать не требуется.

```sh
cd front/studio/deploy
# Две строки ниже нужны для каталога после ознакомления с условиями GroupLens.
# Если каталог уже есть, выполните только export с путём к нему.
python3 ../prepare_catalog.py ../../../ml-latest-small
export CINATRA_MOVIELENS="$(cd ../../../ml-latest-small && pwd)"
# export CINATRA_RANKER_REPO=/srv/project/java
# export STUDIO_PORT=3900
docker compose config --quiet
docker compose up -d --build --wait
sh verify.sh
```

Откройте [локальную студию](http://127.0.0.1:3000/), загрузите разрешённый файл MP4, MOV или WebM длиной от 6 секунд до 2 часов и размером до 1 ГиБ и проверьте выбор трёх сцен. В браузере должны открыться сами фрагменты, а выгрузка CSV должна содержать три разных интервала. При смене `STUDIO_PORT` подставьте выбранный порт в адрес. Скрипт проверки обращается из контейнера Node к Java, проверяет отбор непересекающихся сцен и загрузку весов CLIP. Он не подменяет проверку с настоящим видео.

Для сквозной проверки со своим видео выполните из этой же папки команду ниже. Она создаёт отдельный сеанс, загружает ролик, проверяет выдачу и историю, затем удаляет свои тестовые задания. Потребуется Python 3 на хосте.

```sh
python3 ../harness.py /path/to/sample.mp4 --base "http://127.0.0.1:${STUDIO_PORT:-3000}"
```

Для демонстрационной сборки откройте [MovieLens](http://127.0.0.1:3000/movies/), выберите «Матрицу» и сравните две десятки. В [ленте](http://127.0.0.1:3000/feed/) скройте фильм кнопкой «Меньше такого» и обновите порядок. Для проверки всех примеров и каталога запустите из deploy команду `python3 ../discovery_check.py --base "http://127.0.0.1:${STUDIO_PORT:-3000}"`. Без каталога MovieLens доступны редактор и клипы, а раздел фильмов показывает, что данные не подключены. Без демоматериалов загрузите собственное видео.

## Проверка новой версии

При обновлении смените обе рабочие копии. Для режима «Похожие фильмы» понадобится поддержка поля `similarTo` сервисом Java. Для [карточек фильмов с видео](../FEED.md) и первых десяти позиций ленты используйте версию ранжирования с `eligibleIds` и группировкой по MovieLens ID. Команда verify.sh проверяет выдачу похожих при наличии каталога и более одного фильма. Веб-приложение использует временную папку контейнера для сборки MP4. Оставьте доступ к /tmp и при настройке обратного прокси задайте таймаут ответа более 120 секунд.

Из deploy выполните `python3 ../product_check.py --base "http://127.0.0.1:${STUDIO_PORT:-3000}"`. Для теста требуются учебные примеры и каталог, ffmpeg и ffprobe. В контейнере проверку можно запустить командой `docker compose exec -T web python product_check.py`. Сценарий редактора описан в [руководстве](../PRODUCT.md).

## Данные и демонстрация

- При сборке `analyze.py --download-models` получает фиксированную ревизию модели и проверяет SHA-256. Последующий анализ работает локально.
- Для подключения проверенного каталога [MovieLens](../SOURCE.md) перед запуском задайте `CINATRA_MOVIELENS` с абсолютным путём к папке CSV на хосте. Монтирование выполняется только для чтения. Без данных работает нейтральная оценка источника.
- Для готового примера укажите `STUDIO_DEMO` с абсолютным путём к каталогу, где уже лежат `analysis.json`, MP4 и JPEG из [анализатора](../analyze.py). По умолчанию используется `studio/demo/`. Заголовок задаётся переменной `DEMO_TITLE`. Пример виден всем пользователям студии. Используйте только разрешённый материал. Для коллекции фильмов укажите абсолютный путь `STUDIO_SHOWCASE` к папке с manifest.json и подкаталогами фильмов, по умолчанию `studio/showcase/`. [Формат манифеста](../README.md). Каталоги с видео читает веб-процесс с UID 1000, MovieLens читает Java с UID 1001.
- Загрузка изначально видна только автору. Общая лента открывает выбранные сцены через `PUBLICATION_DELAY_MS` миллисекунд после явного согласия. По умолчанию это одна минута. Изолируйте тесты с публикацией от рабочей установки. Не раздавайте каталог загрузок напрямую через прокси, иначе пропадёт проверка прав.
- Том `state` хранит SQLite и рабочие файлы в `/data`. При переносе остановите контейнеры и перенесите том вместе с данными. Выгрузки, историю, фильмы и каталоги данных в Git добавлять не следует.

## Показ команде

На удалённом сервере оставьте порт на loopback. Для доступа со своего компьютера подключитесь через SSH с пробросом порта.

```sh
ssh -N -L 3900:127.0.0.1:3000 USER@HOST
```

Пока подключение активно, приложение доступно по [127.0.0.1:3900](http://127.0.0.1:3900/). Для общей ссылки разместите перед Node обратный прокси с HTTPS и авторизацией команды. Разрешите телу запроса до 85 МБ и проксируйте только порт веб-приложения. Не публикуйте 8791, служебные интерфейсы или каталог `/data`. На общем сервере следите за заполнением диска и количеством задач анализа.

## Обновление и диагностика

Обновив исходники в обеих рабочих копиях, выполните те же команды сборки и проверки. Убедитесь, что переменные окружения сохранились. Для диагностики и остановки без удаления тома используйте команды ниже.

```sh
docker compose ps
docker compose logs --tail 80 ranker web
docker compose down
```

Если на сервере нет Python, запустите проверку внутри контейнера с одноразовой копией ролика. При наличии подключённого каталога MovieLens допишите `--with-source` после аргумента с файлом для проверки смешанной ленты.

```sh
docker compose exec -T web sh -ec '
  sample=$(mktemp)
  trap "unlink $sample" EXIT
  cat > "$sample"
  python harness.py "$sample"
' < /path/to/sample.mp4
```

## Очередь запросов к ранжировщику

У сервиса шесть мест для одновременного расчёта. По умолчанию 18 запросов могут ждать освобождения места до 120 мс. Увеличить очередь до 30 мест для сравнения можно командой `CLIP_RANKER_PENDING=30 docker compose up -d ranker` с тем же набором файлов конфигурации, который используется при запуске. Для постоянной настройки значение можно задать в локальном файле окружения Compose. Диапазон от 0 до 64. Выход за пределы очереди или времени ожидания даёт HTTP 503 и `Retry-After: 1`. Лимит изменяет количество ожидающих запросов, объём вычислений в единицу времени по-прежнему зависит от CPU и размера графа.

При выборе значения измеряйте процент отказов вместе с p95 всей выдачи. У локального сервиса есть отдельные замеры `dispatch`, `queue`, `read`, `decode_rank` и `encode` в заголовке `Server-Timing`. Порт ранжирования остаётся во внутренней сети. [Методика и пример нагрузки](../evaluation/INVENTORY.md).

## Внешняя конфигурация рекомендаций

По умолчанию сервис берёт файлы конфигурации из JAR. Для экспериментов можно подключить каталог с копиями всех файлов. Выполните из папки `deploy`, предварительно собрав образы.

```sh
export CINATRA_PIPELINES="$(mktemp -d)"
cp "${CINATRA_RANKER_REPO:-../../../ranker}"/services/clips/src/main/resources/pipelines/*.pbtxt "$CINATRA_PIPELINES/"
chmod 755 "$CINATRA_PIPELINES"
chmod 644 "$CINATRA_PIPELINES"/*.pbtxt
docker compose -f compose.yaml -f pipelines.yaml run --rm --no-deps ranker --check-pipelines
docker compose -f compose.yaml -f pipelines.yaml up -d --force-recreate ranker
```

Папка монтируется только для чтения. После правки повторите проверку и перезапустите ranker. Сохраните папку, пока используется это подключение. С моделью добавьте `-f order.yaml` к обеим командам. Для возврата к встроенным графам пересоздайте ranker с исходным набором файлов Compose.

### Эксперимент с порядком оценок

В [замере на MovieLens](https://github.com/iopmanu/cinatra/tree/cinatra/clip-ranking/offline-processing/sequence) разница NDCG@10 укладывается в погрешность. Встроенный вес равен нулю. Для локальной проверки обучите модель на том же каталоге, который смонтирован в ranker. В копии конфигураций задайте вес 0.05 для шага `sequence` в `movies.pbtxt`. Остальные параметры сохраните.

```sh
export CINATRA_SEQUENCE_MODEL=/absolute/path/to/sequence.json
docker compose -f compose.yaml -f pipelines.yaml -f sequence.yaml config --quiet
docker compose -f compose.yaml -f pipelines.yaml -f sequence.yaml up -d --force-recreate ranker
sh verify.sh
```

Проверка `--check-pipelines` проверяет граф, а совместимость весов с каталогом проверяется при запуске Java. Поле `movies.sequenceLoaded` закрытого маршрута `/health` подтверждает загрузку весов. Для возврата к исходной выдаче установите вес 0 и повторите запуск без `-f sequence.yaml`. Для восстановления состояния Studio см. [инструкцию по резервным копиям](../RELIABILITY.md).

## Индекс сцен на Shard2

Для неизменяемой публичной видеотеки можно один раз собрать векторы изображений, движения и текста в ContainerV2. Студия отправляет порядок разрешённых строк и передаёт новые загрузки отдельно. В сборку не входят пользовательские публикации, идентификаторы зрителей и история. В каждый момент времени студия по-прежнему проверяет видимость и права.

Укажите абсолютные пути к исходным директориям. Для варианта без отдельного деморолика укажите `-` вторым аргументом экспортёра и смонтируйте пустую директорию как STUDIO_DEMO. Команды выполняются из `deploy` на хосте с Node 24 и JDK 26. Путь назначения должен быть новым.

```sh
export STUDIO_SHOWCASE=/srv/media/showcase STUDIO_DEMO=/srv/media/demo
export CINATRA_RANKER_REPO=/srv/src/cinatra
export CINATRA_SCENE_SHARD=/srv/indices/scenes-001
mkdir -p "$(dirname "$CINATRA_SCENE_SHARD")"
(cd "$CINATRA_RANKER_REPO" && mvn -pl services/clips -am package)
node ../library/export-scenes.mjs "$STUDIO_SHOWCASE" "$STUDIO_DEMO" "$CINATRA_SCENE_SHARD.json"
java --add-modules jdk.incubator.vector --enable-native-access=ALL-UNNAMED \
  -jar "$CINATRA_RANKER_REPO/services/clips/target/clip-ranking.jar" \
  --build-scene-shard "$CINATRA_SCENE_SHARD.json" "$CINATRA_SCENE_SHARD"
# Только для публичных данных. Контейнер Java читает индекс с UID 1001.
chmod -R a+rX "$CINATRA_SCENE_SHARD"
docker compose -f compose.yaml -f scene-shard.yaml up -d --build
curl -fsS "http://127.0.0.1:${STUDIO_PORT:-3000}/api/health"
```

Сравните `transport.indexedScenes` в ответе с `rows` экспортёра. Пока Java запускается или ревизии библиотеки различаются, поле равно нулю и студия использует полные признаки. Если индекс сменился между проверкой и запросом, Java отвечает 409 и студия повторяет запрос один раз с исходным набором видимых сцен. Повреждение локальных файлов приводит к отказу старта Java. Смена видеотеки требует новой директории и перезапуска обоих сервисов. Для отката запустите базовый Compose без этого дополнения с пересозданием контейнеров.

## Ранжирование по истории зрителя

[Соберите индекс признаков и модели](https://github.com/iopmanu/cinatra/blob/cinatra/clip-ranking/offline-processing/catalog/AFFINITY.md) и укажите абсолютный путь готового каталога. Для быстрого доступа к публичным векторам укажите также каталог с индексом сцен. Обе директории монтируются только для чтения. Пользовательские загрузки отсутствуют в общем шарде.

```bash
export CINATRA_AFFINITY_SHARD=/data/cinatra/affinity
export CINATRA_SCENE_SHARD=/data/cinatra/public-scenes
docker compose -f compose.yaml -f scene-shard.yaml -f affinity.yaml up -d --build
```

Для запуска без графовых признаков уберите `-f affinity.yaml` и пересоздайте контейнер ранжировщика. Сначала обновите ранжировщик, затем Studio. Внутри сети Compose поле `movies.affinityRows` ответа `http://ranker:8791/health` содержит число загруженных строк. [Контрольный замер](../evaluation/AFFINITY.md) даёт проверенные показатели и границы применения.

## Соседи по истории оценок

Дополнительный источник для общего каталога подключается отдельным файлом. После [подготовки индекса](https://github.com/iopmanu/cinatra/blob/cinatra/clip-ranking/offline-processing/catalog/NEIGHBORS.md) дайте процессу ранжирования доступ на чтение только к файлу `current/neighbors.bin`. Оставьте исходные оценки, контрольную выборку и промежуточные модели вне контейнера.

```sh
export CINATRA_NEIGHBORS=/data/cinatra/neighbors.bin
docker compose -f compose.yaml -f scene-shard.yaml -f affinity.yaml -f neighbors.yaml config --quiet
docker compose -f compose.yaml -f scene-shard.yaml -f affinity.yaml -f neighbors.yaml up -d --build
```

Пример включает индексы сцен и модели по истории из предыдущего раздела. Файл монтируется только в `ranker` для чтения. При смене файла пересоздайте контейнер. Ошибка формата или контрольной суммы препятствует запуску. Чтобы временно отключить новый источник, уберите `-f neighbors.yaml` и пересоздайте `ranker`. [Проверка качества и ограничений](../evaluation/RETURNING.md).

### Первые оценки

Для профиля с одной–тремя оценками можно подключить [отдельный индекс](../evaluation/STARTS.md). Подготовьте `starts.bin` и `neighbors.bin` из одной сборки `current`. Сохраняйте все флаги вашего развёртывания. В примере ниже показаны только два индекса соседства.

```sh
export CINATRA_NEIGHBORS=/data/cinatra/neighbors.bin
export CINATRA_START_NEIGHBORS=/data/cinatra/starts.bin
docker compose -f compose.yaml -f neighbors.yaml -f starts.yaml config --quiet
docker compose -f compose.yaml -f neighbors.yaml -f starts.yaml up -d --build
```

Файл доступен только сервису ранжирования в режиме чтения. Для возврата к основному индексу уберите `-f starts.yaml` и пересоздайте `ranker`. Модель для общего каталога не меняет область поиска, список опубликованных сцен и права доступа.

### Похожие фильмы в подборке со сценами

Для карточек без видео и [выдачи по нескольким оценкам](../evaluation/SHELF.md) доступен [дополнительный индекс](../evaluation/ALTERNATIVES.md). Подготовьте список ID из той же версии каталога ссылок. Запускайте из `studio/deploy`. Укажите в переменной `data` абсолютный путь к рабочей папке.

```bash
jq -c '[.[].movieId | tonumber] | unique' ../library/official-scenes.json > "$data/members.json"
```

Путь `data` должен вести в закрытую рабочую папку. По [инструкции сборщика](https://github.com/iopmanu/cinatra/blob/92fb9da/offline-processing/catalog/NEIGHBORS.md#подготовка) подготовьте снимки для [каталога с дополненными жанрами](https://github.com/iopmanu/cinatra/blob/92fb9da/offline-processing/catalog/GENRES.md). Обоим сборщикам передайте один список числовых ID. В среду показа попадают только два NBR1. Список и файлы обновляются вместе со справочником.

```bash
export CINATRA_MOVIELENS="$data/catalog-genres"
export CINATRA_SCOPED_NEIGHBORS="$data/scoped.bin"
export CINATRA_PERIOD_NEIGHBORS="$data/period.bin"
docker compose -f compose.yaml -f scoped.yaml -f period.yaml config --quiet
docker compose -f compose.yaml -f scoped.yaml -f period.yaml up -d --build
```

При использовании других файлов Compose добавьте `-f scoped.yaml -f period.yaml` к существующему набору. Первый файл подключает связи между фильмами. Второй помогает распределять предложения одного десятилетия среди фильмов без жанров. Оба опциональны. Без них доступны обычное ранжирование, фильтр по годам и проверка доступности каждой ссылки в справочнике. [Проверка карточек](../evaluation/ROUTES.md).
