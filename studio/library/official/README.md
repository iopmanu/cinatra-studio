# Официальные сцены фильмов

В наборе **2 513 внешних ссылок на 1 775 фильмов** из MovieLens, 75 каналов. В каталоге latest-small совпадают 1 724 фильма и 2 412 ссылок. Для остальных нужен расширенный каталог. В локальном плеере доступна [другая видеотека](../SILENT_FILMS.md).

* [Справочник](../official-scenes.json) содержит MovieLens ID, YouTube ID, название и имя канала. Переход с карточки ведёт на страницу правообладателя. Сеанс на стороне видеохостинга и досмотр CINATRA не наблюдает.
* [Названия фильмов](titles-ru.json) служат для карточек и восстановления скрытых фильмов. Используются редакционные названия и русские метки [Wikidata](https://www.wikidata.org/wiki/Wikidata:Licensing) по IMDb ID, CC0. При отсутствии однозначного перевода можно сохранить исходное название.
* Журнал проверок состоит из двух частей, по [TMDB](evidence.json) и [Condensed Movies](condensed.json). Он содержит идентификаторы фильма и ролика, канал, длительность публикации, время проверки UTC и сверенные поля метаданных. Длительность не задаёт таймкоды монтажа.

## Как проверяли привязки

1. В исходных 1 413 ссылках у 675 фильмов есть соответствие по TMDB ID и метке Clip у верифицированного канала в разделе Videos.
2. Для дополнений использован набор [Condensed Movies](https://www.robots.ox.ac.uk/~vgg/research/condensed-movies/) по лицензии [CC BY 4.0](https://creativecommons.org/licenses/by/4.0/). Авторы Max Bain, Arsha Nagrani, Andrew Brown и Andrew Zisserman. Публикация [Condensed Movies: Story Based Retrieval with Contextual Embeddings](https://arxiv.org/abs/2005.04208), 2020. Из [таблицы проекта](https://github.com/m-bain/CondensedMovies) выбраны пары IMDb ID и YouTube ID, объединены с MovieLens и отфильтрованы. Версия исходного файла в Git — `dd30106cad477d023527f638062f0436ca40a8b5`. Лицензия набора относится к метаданным. Права на ролики сохраняются у владельцев.
3. Для новых записей требовалось однозначное совпадение IMDb ID, сверка названия и года с каталогом, совпадение канала Movieclips по ID, сопоставимая длительность и обозначение сцены в публикации. Записи с неоднозначной привязкой, трейлеры, интервью, музыкальные номера и рекламные подборки пропускали.
4. Статус доступности проверялся по oEmbed и HTML превью на YouTube. Проверка не запрашивает медиафайл. Доступность видео может меняться и зависеть от региона зрителя.

## Повторная проверка

Нужны Python 3.10+ и объединённый MovieLens `links.csv`. Первая команда выполняется без сети. С локальным CSV проекта Oxford можно дополнительно проверить его SHA-256 и все пары внешних ID. Последняя команда обновляет проверку метаданных отдельных публикаций в памяти без перезаписи журнала.

```bash
python3 verify_scenes.py /data/catalog/links.csv
python3 verify_scenes.py /data/catalog/links.csv --oxford /data/condensed/clips.csv
python3 verify_scenes.py /data/catalog/links.csv --origin "$STUDIO_ORIGIN" --movie 2959
```

Источники — [MovieLens](https://grouplens.org/datasets/movielens/), [TMDB](https://www.themoviedb.org/), Condensed Movies, Wikidata и страницы YouTube. Подборка подготовлена независимо от этих сервисов.
