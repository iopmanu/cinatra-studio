// Measure adjacent, foreground playback samples. Replaying a range adds time
// but cannot increase unique coverage. Seek discontinuities never bridge gaps.
export function createMeter(display, durationSeconds) {
  const duration = Math.round(durationSeconds * 1000);
  let visible = 0, consecutive = 0, active = 0, exposed = false, departed = false;
  let previous, ranges = [], last;
  function include(start, end) {
    if (end <= start) return;
    const merged = [];
    for (const [a, b] of ranges) {
      if (b < start) merged.push([a, b]);
      else if (a > end) {
        merged.push([start, end]);
        start = a;
        end = b;
      } else {
        start = Math.min(start, a);
        end = Math.max(end, b);
      }
    }
    merged.push([start, end]);
    ranges = merged;
  }
  function sample(now, onScreen, position, playing, rate = 1) {
    const delta = previous && now - previous.now;
    if (!onScreen || !(delta >= 0 && delta <= 500)) {
      consecutive = 0;
      // A sub-second visit never contributes to a later impression on return.
      if (!exposed) {
        active = visible = 0;
        ranges = [];
      }
    } else {
      visible += delta;
      consecutive += delta;
      if (consecutive >= 1000) exposed = true;
      const media = position - previous.position;
      if (playing && previous.playing && rate > 0 && rate === previous.rate &&
          media > 0 && media <= delta * rate + 60) {
        active += Math.min(delta, media / rate);
        include(Math.max(0, previous.position), Math.min(duration, position));
      }
    }
    previous = onScreen ? {now, position, playing, rate} : undefined;
  }
  function report(flush = false, leave = false) {
    if (!exposed) return;
    const activeMs = Math.round(active);
    if (leave && activeMs > 0) departed = true;
    const coveredMs = Math.min(16 * activeMs, Math.round(ranges.reduce((sum, [a, b]) => sum + b - a, 0)));
    if (last && departed === last.departed && (flush ?
        activeMs === last.activeMs && coveredMs === last.coveredMs : activeMs < last.activeMs + 1000)) return;
    last = {display, visibleMs: Math.round(visible), activeMs, coveredMs, departed};
    return last;
  }
  return {sample, report, cut() { if (previous) previous.playing = false; }};
}

export function trackFeed(feed, available, write, show) {
  const meters = new WeakMap(), deliveries = new WeakMap(), writes = new Set();
  let current, meter, delivery, video, movingUntil = 0, inView = false, lost = false;
  const observer = new IntersectionObserver(entries => {
    for (const entry of entries) {
      if (entry.target !== video) continue;
      inView = entry.intersectionRatio >= .6;
      tick();
    }
  }, {threshold: .6});
  function send(flush = false, leave = false) {
    const body = meter?.report(flush, leave);
    if (!body) return;
    const request = write(body).catch(() => { lost = true; }).finally(() => writes.delete(request));
    writes.add(request);
  }
  function tick() {
    if (!meter && !delivery) return;
    const now = performance.now();
    const presented = inView && current.isConnected && !video.hidden && !video.error &&
      available() && !document.hidden && (!document.querySelector('dialog[open]') || current.closest('dialog[open]'));
    if (presented && delivery) {
      // A real, brief scroll suppresses this card on refresh without producing
      // an impression or a skip in the engagement statistics.
      show(delivery);
      deliveries.delete(current);
      delivery = null;
    }
    if (!meter) return;
    const visible = presented && document.hasFocus() && now >= movingUntil;
    const playing = visible && !video.paused && !video.seeking && video.readyState >= 2;
    meter.sample(now, visible, video.currentTime * 1000, playing, video.playbackRate);
    send(!visible || !playing);
  }
  function activate(card) {
    if (current === card) return;
    if (meter) {
      send(true, Boolean(card && current.isConnected && available() && !document.hidden && document.hasFocus()));
      meter.sample(performance.now(), false);
    }
    observer.disconnect();
    inView = false;
    current = card;
    meter = meters.get(card);
    delivery = deliveries.get(card);
    if (meter || delivery) {
      video = card.querySelector('video');
      observer.observe(video);
    }
  }
  function bind(card, clip) {
    deliveries.set(card, clip.display || clip.delivery);
    if (!clip.display) return;
    // Remounting a virtualized player must retain the same observation and coverage.
    const tracker = meters.get(card) || createMeter(clip.display, clip.end - clip.start);
    meters.set(card, tracker);
    const element = card.querySelector('video');
    for (const event of ['seeking', 'seeked', 'waiting', 'ratechange', 'emptied']) {
      element.addEventListener(event, tracker.cut);
    }
    for (const event of ['playing', 'pause', 'ended']) {
      element.addEventListener(event, () => { if (card === current) tick(); });
    }
  }
  feed.addEventListener('scroll', () => {
    movingUntil = performance.now() + 140;
    if (meter) meter.sample(performance.now(), false);
  }, {passive: true});
  setInterval(tick, 100);
  document.addEventListener('visibilitychange', tick);
  window.addEventListener('blur', tick);
  window.addEventListener('pagehide', () => send(true));
  return {
    bind, activate,
    async flush() {
      tick();
      send(true);
      await Promise.all([...writes]);
      return !lost;
    },
    reset() { lost = false; }
  };
}
