// Single shared Redis connection for the whole process.
//
// node-redis v4+ requires an explicit .connect(); every caller here awaits
// getClient() so the connection is established exactly once and reused, rather
// than opening a socket per request.
const { createClient } = require("redis");
const config = require("../config");

let client = null;
let connectPromise = null;

async function getClient() {
  if (client && client.isOpen) return client;

  if (!connectPromise) {
    client = createClient({ url: config.redisUrl });
    client.on("error", (err) => {
      // Without a listener node-redis emits an unhandled 'error' event and
      // crashes the process, so this must always be attached.
      console.error("[redis] client error:", err.message);
    });
    connectPromise = client.connect().catch((err) => {
      connectPromise = null;
      throw new Error(`Could not connect to Redis at ${config.redisUrl}: ${err.message}`);
    });
  }

  await connectPromise;
  return client;
}

async function ping() {
  const c = await getClient();
  return c.ping();
}

async function closeClient() {
  if (client && client.isOpen) {
    await client.quit();
  }
  client = null;
  connectPromise = null;
}

module.exports = { getClient, ping, closeClient };