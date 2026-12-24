// A reference to an official release is never an upload, publication or local clip.
export function indexReleases(rows) {
  if (!Array.isArray(rows)) throw new Error('Invalid official release directory');
  const videos = new Set(), movies = new Map();
  for (const {movieId, videoId, studio, title} of rows) {
    if (typeof movieId !== 'string' || !/^[1-9]\d{0,9}$/.test(movieId)
        || typeof videoId !== 'string' || !/^[a-zA-Z0-9_-]{11}$/.test(videoId)
        || videos.has(videoId) || ![title, studio].every(s => typeof s === 'string' && s.trim() && s.length <= 320))
      throw new Error('Bad or duplicate official release');
    videos.add(videoId);
    if (!movies.has(movieId)) movies.set(movieId, []);
    movies.get(movieId).push({videoId, studio, title});
  }
  if (movies.size > 4096) throw new Error('Too many titles in directory');
  return {
    filmCount: movies.size,
    sceneCount: videos.size,
    get: id => movies.get(id) ?? [],
    eligible: hidden => {
      const blocked = new Set(hidden.map(h => h.filmKey));
      return [...movies.keys()].filter(id => !blocked.has('movie:' + id));
    },
    annotate(page) {
      // Avoid sending every source to every viewer or mutating cached movie metadata.
      return {...page, officialTotal: movies.size, officialScenes: videos.size,
        items: page.items.map(m => {
          const entries = movies.get(m.id);
          return entries ? {...m, officialCount: entries.length, officialPreview: entries[0].videoId} : m;
        })};
    }
  };
}
