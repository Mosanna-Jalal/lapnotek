import dns from "node:dns";
import { MongoClient, MongoServerError, type Db } from "mongodb";

/**
 * Access to the lapnotek database.
 *
 * The site never hard-fails without a database. `withDb` resolves to `null`
 * when `MONGODB_URI` is missing, and rejects within TIME_LIMIT_MS when the
 * cluster does not answer, so callers can always fall back.
 */

/**
 * Covers connecting and the query together. The driver's own timeouts do not
 * include its DNS lookup, and `next dev` reports a cached function that is
 * silent for 10 seconds as deadlocked, so this has to stay below that.
 */
const TIME_LIMIT_MS = 8_000;

interface SharedClient {
  uri: string;
  client: Promise<MongoClient>;
}

// One client per server process, kept across hot reloads in development.
const globalForMongo = globalThis as typeof globalThis & {
  __lapnotekClient?: SharedClient | null;
};

function databaseName() {
  return process.env.MONGODB_DB?.trim() || "lapnotek";
}

/**
 * Node reads the system's DNS servers once and keeps them, even after the
 * computer joins another network. `mongodb+srv://` addresses are looked up
 * through those servers, so bring them up to date before connecting.
 */
function refreshDnsServers() {
  try {
    // The driver looks hosts up through `dns.promises`, so that is the list to
    // compare. Reading it first also matters: `dns.setServers` only updates the
    // promise API once it has been loaded through this property.
    const inUse = dns.promises.getServers();
    const current = new dns.Resolver().getServers().filter((server) => !server.includes("%"));
    if (current.length > 0 && current.join() !== inUse.join()) dns.setServers(current);
  } catch {
    // Keep the old list if the system reports something Node cannot use.
  }
}

async function connect(uri: string) {
  refreshDnsServers();
  return new MongoClient(uri, {
    appName: "lapnotek-web",
    serverSelectionTimeoutMS: 5_000,
    // Drop idle sockets, which may have died while the machine was asleep.
    maxIdleTimeMS: 60_000,
  }).connect();
}

function discard(shared: SharedClient) {
  if (globalForMongo.__lapnotekClient === shared) globalForMongo.__lapnotekClient = null;
  // Other requests may still be using it, so close it once their time is up.
  const timer = setTimeout(() => {
    shared.client.then((client) => client.close()).catch(() => {});
  }, TIME_LIMIT_MS);
  timer.unref();
}

function sharedClient(uri: string): SharedClient {
  const existing = globalForMongo.__lapnotekClient;
  if (existing?.uri === uri) return existing;
  if (existing) discard(existing);

  const shared = { uri, client: connect(uri) };
  globalForMongo.__lapnotekClient = shared;
  return shared;
}

async function withTimeLimit<T>(task: Promise<T>): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const limit = new Promise<never>((_, reject) => {
    timer = setTimeout(
      () => reject(new Error(`MongoDB did not answer within ${TIME_LIMIT_MS / 1000} seconds.`)),
      TIME_LIMIT_MS,
    );
  });
  try {
    return await Promise.race([task, limit]);
  } finally {
    clearTimeout(timer);
  }
}

export async function withDb<T>(work: (db: Db) => Promise<T>): Promise<T | null> {
  const uri = process.env.MONGODB_URI?.trim();
  if (!uri) return null;

  const shared = sharedClient(uri);
  let connected = false;
  try {
    return await withTimeLimit(
      shared.client.then((client) => {
        connected = true;
        return work(client.db(databaseName()));
      }),
    );
  } catch (error) {
    // If the server replied with an error the connection is healthy. Anything
    // else means it may be broken, so the next call starts from a fresh one.
    if (!connected || !(error instanceof MongoServerError)) discard(shared);
    throw error;
  }
}

/** One line per failure: the full driver error adds noise but no information. */
export function reportDbError(action: string, error: unknown) {
  const reason = error instanceof Error ? error.message : String(error);
  console.warn(`[lapnotek] Could not ${action}: ${reason}`);
}
