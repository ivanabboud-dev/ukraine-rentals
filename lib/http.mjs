// Small HTTP helpers shared by the source adapters. No dependencies: Node 20+ has fetch built in.

import net from 'node:net';

const UA =
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Safari/537.36';

export const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** True when a plain connection to the host opens. It sends no request, so it costs the site nothing. */
function canReach(host, timeoutMs) {
  return new Promise((resolve) => {
    const socket = net.connect({ host, port: 443 });
    const finish = (ok) => {
      socket.destroy();
      resolve(ok);
    };
    socket.setTimeout(timeoutMs, () => finish(false));
    socket.once('connect', () => finish(true));
    socket.once('error', () => finish(false));
  });
}

/** True as soon as one of the hosts can be reached, false when none of them can. */
function anyReachable(hosts, timeoutMs) {
  return new Promise((resolve) => {
    let left = hosts.length;
    if (!left) resolve(false);
    for (const host of hosts) {
      canReach(host, timeoutMs).then((ok) => {
        if (ok) resolve(true);
        else if (--left === 0) resolve(false);
      });
    }
  });
}

/**
 * Wait until one of the hosts can be reached, for at most maxMs. Right after a login or a wake-up
 * the network can be a few seconds away, and a read started then fails for nothing.
 * Returns { ok, waited }. onWait is called once, the first time nothing can be reached.
 */
export async function waitForNetwork(hosts, { maxMs = 10 * 60 * 1000, everyMs = 5000, timeoutMs = 5000, onWait } = {}) {
  const deadline = Date.now() + maxMs;
  let waited = false;
  for (;;) {
    if (await anyReachable(hosts, timeoutMs)) return { ok: true, waited };
    if (!waited) {
      waited = true;
      if (onWait) onWait();
    }
    if (Date.now() + everyMs > deadline) return { ok: false, waited };
    await sleep(everyMs);
  }
}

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
