// Each movie keeps its own motif across recommendations, history and search.
const palettes = [
  ['#723835', '#ce6042', '#ffdf9b', '#301328'], ['#10364d', '#30789b', '#bddce7', '#0e1d33'],
  ['#2b2153', '#745498', '#f5cdd9', '#160f36'], ['#522732', '#b63d48', '#fda882', '#220e22'],
  ['#133e39', '#448d76', '#e6f3b4', '#0d2524'], ['#654416', '#c5913b', '#ffe5a5', '#2c1417'],
  ['#343d56', '#717b94', '#f5eada', '#131827'], ['#6c3752', '#be617c', '#ffe5b9', '#2d1528'],
  ['#2c3844', '#7a858f', '#e5ecdf', '#091623'], ['#24404e', '#53747a', '#f1b482', '#111e2f']
];
const patterns = ['sunset', 'cosmos', 'noir', 'cinema', 'arch', 'scape', 'eclipse', 'blade'];
const featuredCovers = {
  318: ['arch', 9], 356: ['sunset', 0], 296: ['blade', 3], 2571: ['noir', 4],
  260: ['cosmos', 2], 593: ['eclipse', 5], 2959: ['cinema', 7], 527: ['scape', 8]
};
export function decorate(node, id) {
  const seed = Math.imul(Number(id), 2654435761) >>> 0;
  const [pattern, palette] = featuredCovers[id] || [patterns[(seed >>> 12) % patterns.length], (seed >>> 16) % palettes.length];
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
