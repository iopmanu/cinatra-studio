// One instance per web process. Ranking calls share Java's six slots. The
// health endpoint does not consume a ranking slot and has its own budget.
const unavailable = (retryMs = 1000) => Object.assign(
  new Error('Сервис рекомендаций временно недоступен. Повторите запрос.'),
  {status: 503, retryAfter: Math.max(1, Math.ceil(retryMs / 1000))}
);

async function readJson(response, limit) {
  // Count bytes after decompression, including replies without Content-Length.
  const chunks = [];
  let size = 0;
  for await (const chunk of response.body) {
    size += chunk.byteLength;
    if (size > limit) throw new Error('Oversized ranker response');
    chunks.push(chunk);
  }
  return JSON.parse(Buffer.concat(chunks, size).toString('utf8'));
}

export function createRankTransport(url, request = fetch, {
  slots = 6, maxPending = 32, waitMs = 750, timeoutMs = 6000,
  healthMs = 1800, threshold = 3, cooldownMs = 2000,
  clock = () => performance.now()
} = {}) {
  const pending = [], gates = new Map();
  const counts = {rejected: 0, failures: 0, timeouts: 0, opened: 0};
  let active = 0, checking;

  function state() {
    return {active, queued: pending.length, ...counts,
      cooling: [...gates.values()].filter(gate => gate.until > clock()).length};
  }

  function reject(fail, delay) {
    counts.rejected++;
    fail(unavailable(delay));
  }

  function pump() {
    // After a cooldown only one request can test this route. Its siblings
    // wait in the bounded queue without blocking healthy routes.
    for (let i = 0; i < pending.length;) {
      const {gate, start, fail, timer} = pending[i];
      const delay = gate.until - clock();
      if (delay <= 0 && (gate.probing || active >= slots)) {
        i++;
        continue;
      }
      clearTimeout(timer);
      pending.splice(i, 1);
      if (delay > 0) {
        reject(fail, delay);
        continue;
      }
      active++;
      gate.probing = gate.until > 0;
      start(gate.generation);
    }
  }

  function reserve(gate) {
    return new Promise((start, fail) => {
      const delay = gate.until - clock();
      if (delay > 0 || pending.length >= maxPending) return reject(fail, delay);
      const entry = {gate, start, fail};
      pending.push(entry);
      entry.timer = setTimeout(() => {
        pending.splice(pending.indexOf(entry), 1);
        reject(fail);
      }, Math.min(waitMs, timeoutMs));
      pump();
    });
  }

  async function invoke(path, payload, validate) {
    if (!gates.has(path)) gates.set(path, {failures: 0, until: 0, generation: 0, probing: false});
    const gate = gates.get(path);
    const deadline = clock() + timeoutMs;
    const generation = await reserve(gate);
    let fault = false;
    try {
      const body = JSON.stringify(payload);
      const remaining = Math.ceil(deadline - clock());
      if (remaining <= 0) throw unavailable();
      fault = true;
      const response = await request(url + path, {
        ...(payload === undefined ? {method: 'GET'} :
          {method: 'POST', headers: {'content-type': 'application/json'}, body}),
        redirect: 'error', signal: AbortSignal.timeout(remaining)
      });
      if (!response.ok) {
        fault = response.status === 429 || response.status >= 500;
        await response.body?.cancel();
        if(response.status===409&&(path==='/v2/clips'||path==='/v2/search')&&payload?.index)
          throw Object.assign(unavailable(),{indexChanged:true});
        throw unavailable();
      }
      const result = await readJson(response, 4 * 1024 * 1024);
      // A caller-specific validation error must not block other viewers.
      fault = false;
      validate(result);
      return result;
    } catch (error) {
      if(error?.indexChanged)throw error;
      counts.failures++;
      if (error?.name === 'TimeoutError' || error?.name === 'AbortError') counts.timeouts++;
      if (fault && generation === gate.generation && ++gate.failures >= threshold) {
        gate.until = clock() + cooldownMs;
        gate.generation++;
        gate.probing = false;
        counts.opened++;
        console.warn('Ranker temporarily unavailable', path);
      }
      throw unavailable(gate.until - clock());
    } finally {
      // A late success from before the outage cannot close a newer breaker.
      if (generation === gate.generation && !fault) {
        gate.until = gate.failures = 0;
        gate.probing = false;
      }
      active--;
      pump();
    }
  }

  async function probe() {
    try {
      const response = await request(url + '/health', {
        redirect: 'error', signal: AbortSignal.timeout(healthMs)
      });
      if (!response.ok) {
        await response.body?.cancel();
        return {ready: false};
      }
      const data = await readJson(response, 16384);
      const engines = data?.engines;
      const available = path => !(gates.get(path)?.until > clock());
      const ready = data?.ok === true && engines?.movies === 'cinatra-core/movies-v2'
        && engines.clips === 'cinatra-core/scenes-v2' && engines.draft === 'cinatra-core/draft-v1'
        && engines.discovery === 'cinatra-core/discovery-v1'
        && engines.briefLexicon === 'cinatra-core/brief-lexicon-v1'
        && ['/v2/movies', '/v2/clips', '/v2/discovery', '/v2/draft', '/v2/brief-lexicon'].every(available);
      const {catalogSize,sourceRows,aliasRevision}=data?.movies??{};
      const aliases=ready&&Number.isInteger(aliasRevision)&&Number.isSafeInteger(catalogSize)
        &&Number.isSafeInteger(sourceRows)&&sourceRows>=catalogSize&&catalogSize>=0&&sourceRows<=150000
        ?{revision:aliasRevision,count:sourceRows-catalogSize,size:catalogSize}:null;
      return {ready, ...(aliases?{aliases}:{}), ...(ready&&data?.scenePreview===true?{scenePreview:true}:{}),
        ...(ready&&data?.profileOnly===true?{profileOnly:true}:{}),
        ...(ready&&engines.search==='cinatra-core/search-v1'&&data?.profileSearch===true&&available('/v2/search')
          ?{profileSearch:true}:{}),
        ...(ready&&engines.search==='cinatra-core/search-v1'&&available('/v2/search')?{search:true}:{}),
        ...(ready&&data?.documents?.revision&&available('/v2/documents')?{documents:data.documents}:{}),
        ...(data?.sceneIndex?.revision?{sceneIndex:data.sceneIndex}:{}), orderPreview: ready && data?.movies?.learned === true
        && engines.exampleProfiles === 'cinatra-core/example-profiles-v1'
        && available('/v2/example-profiles') && available('/v2/movies/learned')};
    } catch {
      return {ready: false};
    }
  }

  function health() {
    // Coalesce concurrent checks, but never reuse an old positive response.
    checking ??= probe().finally(() => { checking = undefined; });
    return checking;
  }
  return {invoke, health, state};
}
