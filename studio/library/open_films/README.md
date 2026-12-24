# Дополнительные сцены открытых фильмов

Пакет содержит рецепты для 37 непересекающихся эпизодов тринадцати фильмов. Стандартная сборка создаёт 667 клипов из одиннадцати публичных источников. Два дополнительных эпизода из локального архива дают ещё 14 клипов. В полном наборе 681 фрагмент. Видео, кадры и веса остаются в хранилище оператора.

## Сборка

Рабочая директория — `studio`. Нужны Python 3.11+, FFmpeg, FFprobe, [окружение анализатора и локальные модели CLIP](../../FEATURES.md), а также `links.csv` из объединённого каталога MovieLens latest-small и 25M. Укажите каталоги вне Git. Для исходников и результата предусмотрите не менее 1 ГБ.

```sh
export CINATRA_MODELS=/data/cinatra/models
src=/data/cinatra/open-sources
out=/data/cinatra/open-windows
catalog=/data/cinatra/movielens
python -B library/open_films/fetch.py "$src"
python -B library/open_films/prepare.py "$src" "$catalog" "$out"
python -B library/open_films/check.py "$out"
```

Для сравнения контрольных сумм с действующей видеотекой добавьте `--base /data/cinatra/showcase` к последней команде. Для частичной сборки можно дописать имена фильмов, например `wing charge`, после обязательных аргументов `fetch.py` и `prepare.py`. Проверка `check.py` ожидает все семь публичных источников.

Для двух локальных эпизодов запустите перед подготовкой ещё одну команду.

```sh
python -B library/open_films/fetch.py "$src" spring llama --local-cache /data/cinatra/previous-windows
```

Потребуются прежние локальные копии `spring-285-366.webm` и `llama-38-110.webm` с сохранённой временной шкалой. Контрольные суммы исходных копий закреплены в [fetch.py](fetch.py). Для них FFmpeg читает только видео. Контрольные суммы двух полученных MP4 в [recipes.json](recipes.json) относятся к FFmpeg 7.1.5 из Debian 13 с libx264. Если версия кодировщика отличается, проверка может остановить сборку этих двух эпизодов. Без локальных копий стандартный запуск их пропустит.

## Подключение к Studio

Укажите в `previous` путь к [готовой базовой библиотеке](../SILENT_FILMS.md) без новых эпизодов. Команда создаёт новую папку, проверяет, что файлы одного фильма ссылаются на общую временную шкалу и не пересекаются. Для каждой сцены проверяются непрерывность, SHA-256 файла и размеры трёх векторов CLIP.

```sh
previous=/data/cinatra/showcase
python -B library/assemble.py "$previous" "$catalog" /data/cinatra/showcase-next --supplement "$out" --collection modern
export STUDIO_SHOWCASE=/data/cinatra/showcase-next
```

Перезапустите Studio с новой переменной. Режим `/feed/?collection=modern` включает предыдущие части тех же фильмов. При использовании всех 37 эпизодов и прежней библиотеки из 613 сцен итоговый общий размер ленты составляет 1 294 сцены. В современной подборке 767, включая 86 из прошлой сборки.

## Происхождение и права

| Фильм | Источник и авторство | Лицензия | MovieLens или группа | Клипы |
|---|---|---|---|---:|
| [Sintel](https://media.xiph.org/sintel/README.txt), 2010 | Blender Foundation, Durian | [CC BY 3.0](https://creativecommons.org/licenses/by/3.0/) | 80834 | 102 |
| [Big Buck Bunny](https://commons.wikimedia.org/wiki/File:Big_Buck_Bunny_4K.webm), 2008 | Blender Foundation, Peach | [CC BY 3.0](https://creativecommons.org/licenses/by/3.0/) | 80836 | 73 |
| [Tears of Steel](https://media.xiph.org/tearsofsteel/README.txt), 2012 | Blender Foundation, Mango | [CC BY 3.0](https://creativecommons.org/licenses/by/3.0/) | 104984 | 88 |
| [Elephants Dream](https://commons.wikimedia.org/wiki/File:Elephants_Dream_%282006%29.webm), 2006 | Orange Open Movie Team, Blender Foundation и Netherlands Media Art Institute | [CC BY 2.5](https://creativecommons.org/licenses/by/2.5/) | 80181 | 88 |
| [Valkaama](https://wiki.creativecommons.org/wiki/Case_Studies/Valkaama), 2010 | Tim Baumann, Valkaama | [CC BY-SA 3.0](https://creativecommons.org/licenses/by-sa/3.0/) | 150623 | 94 |
| [WING IT!](https://video.blender.org/videos/watch/bd0084a5-1d26-4816-ab5e-1bad9e2fb990), 2023 | Blender Foundation, указание лицензии на 03:54 | [CC BY 4.0](https://creativecommons.org/licenses/by/4.0/) | `wing` | 32 |
| [CHARGE](https://video.blender.org/videos/watch/04da454b-9893-4184-98f3-248d00625efe), 2022 | Blender Foundation, указание лицензии на 04:14 | [CC BY 4.0](https://creativecommons.org/licenses/by/4.0/) | `charge` | 36 |
| [Spring](https://commons.wikimedia.org/wiki/File:Spring_-_Blender_Open_Movie.webm), 2019 | Andy Goralczyk, Blender Foundation | [CC BY 4.0](https://creativecommons.org/licenses/by/4.0/) | `spring` | 7 |
| [Caminandes 3: Llamigos](https://commons.wikimedia.org/wiki/File:Caminandes_3_-_Llamigos_-_Blender_Animated_Short.webm), 2016 | Pablo Vazquez, Blender Foundation | [CC BY 3.0](https://creativecommons.org/licenses/by/3.0/) | `llama` | 7 |
| [HERO](https://video.blender.org/videos/watch/3eb93cab-79a2-4fd5-a636-d42e5c59ddea), 2018 | Daniel M. Lara, Blender Foundation | [CC BY 4.0](https://creativecommons.org/licenses/by/4.0/) | `hero` | 26 |
| [Glass Half](https://commons.wikimedia.org/wiki/File:Glass_Half_-_Blender_Open_Movie-full_movie.webm), 2015 | Beorn Leonard, Blender Foundation | [CC BY 4.0](https://creativecommons.org/licenses/by/4.0/) | `glass` | 32 |
| [Gran Dillama](https://commons.wikimedia.org/wiki/File:Caminandes_-_Gran_Dillama_-_Blender_Foundation%27s_new_Open_Movie.webm), 2013 | Pablo Vazquez, Blender Foundation | [CC BY-SA 3.0](https://creativecommons.org/licenses/by-sa/3.0/) | `dillama` | 22 |
| [Cosmos Laundromat — First Cycle](https://commons.wikimedia.org/wiki/File:Cosmos_Laundromat_-_First_Cycle_-_Official_Blender_Foundation_release.webm), 2015 | Mathieu Auvray, Blender Foundation | [CC BY-SA 3.0](https://creativecommons.org/licenses/by-sa/3.0/) | 162462 | 74 |

Для публикации фрагментов и кадров сохраняйте название, авторство, ссылку на фильм, ссылку на лицензию и описание изменений. Клипы и кадры Valkaama, Gran Dillama и Cosmos Laundromat распространяются на тех же условиях CC BY-SA 3.0. Все эпизоды выбраны из более длинных фильмов, нарезаны и перекодированы в H.264 без звуковой дорожки. Лицензии на фильмы не предоставляют прав на товарные знаки. Указание авторства не означает поддержки проекта авторами.

## Как устроена проверка

* Для Sintel используется отдельная видеодорожка из [Shaka DASH](https://storage.googleapis.com/shaka-demo-assets/sintel/dash.mpd). Для Big Buck Bunny, Elephants Dream, Tears of Steel и первых 300 сегментов Valkaama используются видеопредставления из [DASH Dataset 2014, Клагенфуртский университет](https://ftp.itec.aau.at/datasets/DASHDataset2014/). Проверяются идентификатор, тип представления и путь сегмента.
* Для HERO, WING IT! и CHARGE [video_ranges.py](video_ranges.py) сверяет SHA-256 HLS-плейлиста Blender Studio и разбирает индекс каждой записи. Из сетевого контейнера читаются метаданные и только диапазоны байтов, принадлежащие видеодорожке. Аудиосэмплы не запрашиваются. Последняя короткая запись после лицензионного титра исключена. При смене структуры дорожек загрузка останавливается.
* Для Glass Half, Cosmos Laundromat и Gran Dillama проверяем контрольную сумму DASH-манифеста Wikimedia Commons, тип VP9-видеодорожки, число сегментов и контрольную сумму собранного файла.
* Перед анализом проверяются SHA-256 и единственная видеодорожка. Поле `exclude` в рецепте содержит интервалы основной видеотеки с учётом различий монтажных версий. Время задано в секундах от начала конкретной копии. Для локальной вырезки поле `origin` задаёт её начальное смещение.
* Эпизод длится до 120 секунд. Длинные эпизоды анализируются двумя частями до 60 секунд в штатном [анализаторе](../../analyze.py). На один ID получается не более 24 клипов. Границы клипов локальны для эпизода. Для восстановления времени фильма прибавьте `sourceStartSec` из `analysis.json`.
* Сборка сверяет пары MovieLens и IMDb с `links.csv`. Все окна одного фильма получают общий `sourceId` или, если соответствия нет, общий `groupId`. [Проверка](check.py) сверяет окна с рецептами, находит дубликаты видео по SHA-256, проверяет структуру MP4, непрерывность таймкодов, кадры и три 512-мерных нормированных вектора каждого клипа.
