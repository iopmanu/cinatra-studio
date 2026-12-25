export function localMedia(value) {
  if (typeof value !== 'string' || !value.startsWith('/')) return null;
  try {
    const url = new URL(value, location.origin);
    return url.origin === location.origin ? url.href : null;
  } catch { return null; }
}

export function attribution(node, clip) {
  const nasa = clip.jobId === 'demo';
  const name = clip.credit || (nasa && 'Earth Science and Remote Sensing Unit, NASA Johnson Space Center');
  if (!name) return;
  node.hidden = false;
  function citation(url, label) {
    const link = document.createElement('a');
    link.href = url;
    link.rel = 'noopener noreferrer';
    link.target = '_blank';
    link.textContent = label;
    return link;
  }
  // User-activated citations only. Never fetch thumbnails from the rights holder.
  const license = 'https://creativecommons.org/licenses/by/3.0/';
  const parts = name.split('CC BY 3.0 ' + license);
  if (parts.length === 2) node.append(parts[0], citation(license, 'CC BY 3.0'), parts[1]);
  else node.textContent = name;
  try {
    const url = new URL(clip.url || (nasa && 'https://eol.jsc.nasa.gov/'));
    if (url.protocol !== 'https:' || url.username || url.password) return;
    node.append(name.endsWith('.') ? ' ' : ' · ', citation(url.href, 'Источник'));
  } catch { /* The author credit can stand alone. */ }
}
