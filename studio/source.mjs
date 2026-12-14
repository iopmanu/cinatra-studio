// MovieLens latest-small, local development only. Dataset terms and method in SOURCE.md.
import { closeSync, constants, fstatSync, openSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

const idPattern = /^[1-9]\d{0,11}$/;
const priorCount = 20;

function rows(directory, name, header, maxBytes) {
  const fd = openSync(join(directory, name),
    constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.size > maxBytes) throw new Error('Invalid dataset size');
    const csv = new TextDecoder('utf-8', { fatal: true }).decode(readFileSync(fd));
    const lines = csv.trimEnd().split(/\r?\n/);
    if (lines.shift() !== header || !lines.length) throw new Error('Invalid CSV header');
    return lines;
  } finally {
    closeSync(fd);
  }
}

function loadCatalog(directory) {
  const movies = new Map();
  // In the official export only the title can contain commas or escaped quotes.
  for (const line of rows(directory, 'movies.csv', 'movieId,title,genres', 2_000_000)) {
    const match = line.match(/^([1-9]\d{0,11}),(?:"((?:[^"]|"")*)"|([^",]+)),([^",]+)$/);
    if (!match || movies.has(match[1])) throw new Error('Invalid movie');
    const [, id, quoted, plain, genreField] = match;
    const label = (quoted ?? plain).replaceAll('""', '"').trim();
    const year = label.match(/\s+\((\d{4})\)$/);
    const title = year ? label.slice(0, year.index) : label;
    const genres = genreField === '(no genres listed)' ? [] : genreField.split('|');
    if (!title || genres.includes('')) throw new Error('Invalid metadata');
    movies.set(id, { id, title, genres, year: year ? Number(year[1]) : null,
      sum: 0, ratingsCount: 0 });
  }

  let total = 0;
  const ratings = rows(directory, 'ratings.csv', 'userId,movieId,rating,timestamp', 8_000_000);
  for (const line of ratings) {
    const match = line.match(/^[1-9]\d*,([1-9]\d{0,11}),(0\.5|[1-4](?:\.[05])?|5(?:\.0)?),\d+$/);
    const movie = match && movies.get(match[1]);
    if (!movie) throw new Error('Invalid rating');
    const value = Number(match[2]);
    movie.sum += value;
    movie.ratingsCount++;
    total += value;
  }

  const mean = total / ratings.length;
  for (const movie of movies.values()) {
    const smoothed = (movie.sum + priorCount * mean) / (movie.ratingsCount + priorCount);
    movie.score = (smoothed - 0.5) / 4.5;
    delete movie.sum;
  }
  return movies;
}

let directory;
let catalog;

/** Resolve only an explicit MovieLens movieId. Missing data never blocks clip review. */
export function lookupSource(sourceId) {
  if (typeof sourceId !== 'string' || !idPattern.test(sourceId)) return null;
  const configured = process.env.CINATRA_MOVIELENS;
  if (!configured) return null;
  if (directory !== configured) {
    directory = configured;
    try {
      catalog = loadCatalog(directory);
    } catch {
      catalog = null;
    }
  }
  const movie = catalog?.get(sourceId);
  return movie ? { ...movie, genres: [...movie.genres] } : null;
}
