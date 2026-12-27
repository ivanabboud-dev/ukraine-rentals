// Small HTTP helpers shared by the source adapters. No dependencies: Node 20+ has fetch built in.

const UA =
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Safari/537.36';

export const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * GET a URL and parse JSON. Retries on network errors and 5xx/429.
 * A 400 or 404 is a real answer from the site, so it is not retried.
 */
export async function getJson(url, { timeout = 25000, retries = 2 } = {}) {
  let lastError;
  for (let attempt = 0; attempt <= retries; attempt++) {
    try {
      const res = await fetch(url, {
        headers: { 'User-Agent': UA, Accept: 'application/json' },
        signal: AbortSignal.timeout(timeout),
      });
      if (res.status === 200) return await res.json();
      lastError = new Error(`HTTP ${res.status} from ${new URL(url).host}`);
      lastError.status = res.status;
      await res.arrayBuffer().catch(() => {});
      if (res.status === 400 || res.status === 404 || res.status === 403) break;
    } catch (err) {
      lastError = err;
    }
    if (attempt < retries) await sleep(700 * (attempt + 1));
  }
  throw lastError;
}

/**
 * Runs at most `concurrency` jobs at once and starts them at least `gapMs` apart,
 * so the listing sites see a slow, steady reader instead of a burst.
 */
export function createLimiter(concurrency, gapMs = 0) {
  let active = 0;
  let nextStart = 0;
  const queue = [];

  const pump = () => {
    while (active < concurrency && queue.length) {
      const job = queue.shift();
      const now = Date.now();
      const startAt = Math.max(now, nextStart);
      nextStart = startAt + gapMs;
      active++;
      setTimeout(() => {
        job
          .fn()
          .then(job.resolve, job.reject)
          .finally(() => {
            active--;
            pump();
          });
      }, startAt - now);
    }
  };

  return (fn) =>
    new Promise((resolve, reject) => {
      queue.push({ fn, resolve, reject });
      pump();
    });
}
