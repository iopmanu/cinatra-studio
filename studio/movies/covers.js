// Each movie keeps its own motif across recommendations, history and search.
const palettes = [
  ['#723835', '#ce6042', '#ffdf9b', '#301328'], ['#10364d', '#30789b', '#bddce7', '#0e1d33'],
  ['#2b2153', '#745498', '#f5cdd9', '#160f36'], ['#522732', '#b63d48', '#fda882', '#220e22'],
  ['#133e39', '#448d76', '#e6f3b4', '#0d2524'], ['#654416', '#c5913b', '#ffe5a5', '#2c1417'],
  ['#343d56', '#717b94', '#f5eada', '#131827'], ['#6c3752', '#be617c', '#ffe5b9', '#2d1528'],
  ['#2c3844', '#7a858f', '#e5ecdf', '#091623'], ['#24404e', '#53747a', '#f1b482', '#111e2f'],
  ['#363b38', '#8a7c66', '#f6c895', '#1d1d26'], ['#373665', '#5e69ae', '#fac5a6', '#181836'],
  ['#50305d', '#915997', '#f3d396', '#180e25'], ['#4c2426', '#d64426', '#f6dcbd', '#140f22'],
  ['#113a47', '#2c9f98', '#ffffcc', '#151435'], ['#5f441e', '#b17a33', '#fde1d3', '#29131a'],
  ['#384947', '#728a66', '#ffdeb1', '#10252a'], ['#69333a', '#d46c66', '#ffe0b3', '#33172d'],
  ['#293346', '#5b6177', '#f8af72', '#161223'], ['#274456', '#728984', '#f6d695', '#07192b']
];
const featuredCovers = {
  318: ['arch', 9], 356: ['sunset', 0], 296: ['blade', 3], 2571: ['noir', 4],
  260: ['cosmos', 2], 593: ['eclipse', 5], 2959: ['cinema', 7], 527: ['scape', 8]
};
// Keep the design consistent in the grid, the list of favourites and the
// cinema feed. A motif is an illustration, never a frame from the film.
const genres = [
  ['Animation', ['kite','keep','wave','sunset'], [0,7,5,4]],
  ['Children', ['kite','keep','wave'], [4,7,0]],
  ['Horror', ['forest','noir','rain','cinema'], [3,8,2]],
  ['Film-Noir', ['rain','noir','scape'], [6,8,9]],
  ['Crime', ['rain','interstate','noir','scape'], [8,3,6,9,0]],
  ['Documentary', ['focus','summit','wave','platform'], [4,6,8,9]],
  ['Musical', ['marquee','balcony','platform'], [3,7,0,5]],
  ['Western', ['interstate','sunset','summit'], [0,5,9]],
  ['War', ['summit','platform','forest','wave'], [6,8,9]],
  ['Mystery', ['noir','forest','rain','arch'], [8,3,2,6]],
  ['Sci-Fi', ['scape','eclipse','focus','blade'], [1,4,2,3]],
  ['Fantasy', ['keep','summit','wave','eclipse'], [2,4,1,7]],
  ['Romance', ['balcony','platform','sunset','kite'], [7,0,5,2]],
  ['Adventure', ['wave','keep','summit','interstate'], [1,0,4,9]],
  ['Action', ['interstate','blade','scape','wave'], [3,9,5,0,1]],
  ['Comedy', ['marquee','kite','platform','focus'], [0,5,4,7]],
  ['Thriller', ['noir','rain','interstate','forest'], [3,6,8,9]],
  ['Drama', ['platform','arch','balcony','summit','scape'], [0,4,6,7,9]],
];
const general = [['sunset','focus','arch','marquee','scape','platform'], [0,1,2,3,4,5,6,7,8,9]];
const space = /\b(?:astronaut|apollo|interstellar|mars|galaxy|planet|space|star wars|star trek|moon|martian|cosmos|jupiter)\b|астронавт|галактик|зв[её]здн(?:ый путь|ые войны)|марсиан|космо|интерстеллар/iu;
const sports = /\b(?:baseball|boxing|football|soccer|rugby|olympics|basketball|marathon|coach|champion)\b|бейсбол|футбол|баскетбол|марафон|чемпион|спортсмен/iu;
// Genres are ordered by how specific the visual cue is. Mix a second
// one where available so a whole series does not share one silhouette.
export function coverStyle(movie) {
  if (Object.hasOwn(featuredCovers, movie.id)) return featuredCovers[movie.id];
  const seed = Math.imul(Number(movie.id), 2654435761) >>> 0;
  const tags = movie.genres || [];
  const text = [movie.original, movie.title, movie.ruTitle].filter(Boolean).join(' ');
  const matches = genres.filter(([name])=>tags.includes(name)).slice(0, 2);
  const [patterns, colors] = matches.length
    ? [1,2].map(index=>[...new Set(matches.flatMap(row=>row[index]))]) : general;
  let pattern = patterns[(seed >>> 12) % patterns.length];
  if (tags.includes('Sci-Fi') && space.test(text)) pattern = 'cosmos';
  else if (matches.length && sports.test(text)) pattern = 'court';
  return [pattern, colors[(seed >>> 22) % colors.length] + 10 * ((seed >>> 8) & 1)];
}

export function decorate(node, movie) {
  const [pattern, palette] = coverStyle(movie);
  const art = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  const use = document.createElementNS(art.namespaceURI, 'use');
  use.setAttribute('href', '/movies/posters.svg#art-' + pattern);
  art.append(use);
  art.setAttribute('aria-hidden', 'true');
  art.setAttribute('viewBox', '0 0 240 190');
  art.setAttribute('preserveAspectRatio', 'xMidYMid slice');
  art.classList.add('art');
  const colors = palettes[palette];
  ['--base', '--mid', '--glow', '--ink'].forEach((key, i) => node.style.setProperty(key, colors[i]));
  node.append(art);
}

// A film backdrop is not a preview of a particular clip. Keep the vector
// illustration underneath until the approved CDN returns a decodable image.
export function filmArtwork(node, movie, options={}) {
  const {size=780, priority=false, ready=()=>{}, missing=()=>{}}=options;
  const key=movie.backdrop;
  if(typeof key!=='string'||!/^[A-Za-z0-9]{25,30}$/.test(key)||![300,780,1280].includes(size)) {
    missing();
    return;
  }
  const image=document.createElement('img');
  image.className='film-artwork';
  image.alt='';
  image.referrerPolicy='no-referrer';
  image.decoding='async';
  if(priority)image.fetchPriority='high';
  else image.loading='lazy';
  image.onload=()=>{node.classList.add('illustrated');ready()};
  image.onerror=()=>{image.remove();missing()};
  image.src='https://image.tmdb.org/t/p/w'+size+'/'+key+'.jpg';
  node.append(image);
}
