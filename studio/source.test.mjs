import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { lookupSource } from './source.mjs';

const original = process.env.CINATRA_MOVIELENS;
const movies = [
  'movieId,title,genres',
  '12,"Дубль, ""Финал"" (2001)",Drama|Action',
  '13,Заставка (2009),Drama',
  '14,Титры,(no genres listed)',
].join('\r\n');
const ratings = [
  'userId,movieId,rating,timestamp',
  '23,12,5.0,123',
  '23,13,0.5,124',
  '45,12,3.5,125',
].join('\n');

function environment(t, path) {
  if (path) process.env.CINATRA_MOVIELENS = path;
  else delete process.env.CINATRA_MOVIELENS;
  t.after(() => {
    if (original === undefined) delete process.env.CINATRA_MOVIELENS;
    else process.env.CINATRA_MOVIELENS = original;
  });
}

function fixture(t, movieCSV = movies, ratingsCSV = ratings) {
  const path = mkdtempSync(join(tmpdir(), 'cinatra-source-'));
  t.after(() => rmSync(path, { recursive: true, force: true }));
  environment(t, path);
  writeFileSync(join(path, 'movies.csv'), '\uFEFF' + movieCSV);
  if (ratingsCSV !== null) writeFileSync(join(path, 'ratings.csv'), ratingsCSV);
}

test('explicit movie ID only, quoted title, no user data, smoothed film score', t => {
  fixture(t);
  const movie = lookupSource('12');
  assert.deepEqual(movie, {
    id: '12', title: 'Дубль, "Финал"', genres: ['Drama', 'Action'], year: 2001,
    ratingsCount: 2, score: ((8.5 + 20 * 3) / 22 - 0.5) / 4.5,
  });
  movie.genres.pop();
  assert.equal(lookupSource('12').genres.length, 2);
  for (const id of [null, 12, '14 ', '012', '12.0', '23', 'Титры', '../12', '12\n']) {
    assert.equal(lookupSource(id), null);
  }
});

test('movie with no ratings gets the global prior and a count of zero', t => {
  fixture(t);
  assert.deepEqual(lookupSource('14'), {
    id: '14', title: 'Титры', genres: [], year: null, ratingsCount: 0, score: (3 - 0.5) / 4.5,
  });
});

test('a missing, incomplete or malformed catalog returns null', t => {
  environment(t);
  assert.equal(lookupSource('12'), null);
  for (const [movieCSV, ratingsCSV] of [
    [movies, null],
    [movies + '\n12,Дубль,Drama', ratings],
    [movies, ratings.replace('5.0', '5.5')],
    [movies, ratings.replace('23,12', '23,55')],
    [movies, 'userId,movieId,rating,timestamp\n'],
    [movies.replace('movieId', 'tmdbId'), ratings],
  ]) {
    fixture(t, movieCSV, ratingsCSV);
    assert.equal(lookupSource('12'), null);
  }
});

test('optional local GroupLens smoke check', { skip: !original }, () => {
  const source = lookupSource('1');
  assert.ok(source);
  assert.equal(source.id, '1');
  assert.ok(source.title && source.ratingsCount > 0);
  assert.ok(source.score >= 0 && source.score <= 1);
  assert.equal(lookupSource('999999999999'), null);
});
