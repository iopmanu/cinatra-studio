// Authoritative URL construction in one place. A provider never supplies an
// arbitrary host, path, query, player or media URL. Old entries are YouTube.
const youtube = id => typeof id === 'string' && /^[a-zA-Z0-9_-]{11}$/.test(id);
const tomato = id => typeof id === 'string' && /^[a-zA-Z0-9_-]{12}$/.test(id);
export const validKey = id => youtube(id) || tomato(id);
export function validRelease(row) {
  if (row?.site === 'rt') return tomato(row.videoId) &&
    typeof row.slug === 'string' && /^[a-z0-9_-]{1,120}$/.test(row.slug);
  return youtube(row?.videoId) && row.site === undefined && row.slug === undefined;
}
export function releaseLink(row) {
  if (!validRelease(row)) throw Error('Invalid release location');
  return row.site === 'rt'
    ? 'https://www.rottentomatoes.com/m/' + row.slug + '/videos/' + row.videoId
    : 'https://www.youtube.com/watch?v=' + row.videoId;
}
export function siteName(row) {
  return row.site === 'rt' ? 'Rotten Tomatoes' : 'YouTube';
}
export function platform(scenes) {
  return scenes.every(row => row.site === scenes[0].site) ? siteName(scenes[0]) : '';
}
export function thumbnail(key, large = false) {
  if (!youtube(key)) return null;
  return 'https://i.ytimg.com/vi/' + key + (large ? '/hqdefault.jpg' : '/mqdefault.jpg');
}

export function relatedLink(id) {
  if (!validKey(id)) throw Error('Invalid scene reference');
  return '/find.html?' + new URLSearchParams({scope:'cinema',reference:id});
}
