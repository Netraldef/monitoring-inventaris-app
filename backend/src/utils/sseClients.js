'use strict';

const clients = new Set();

function addClient(res) {
  clients.add(res);
}

function removeClient(res) {
  clients.delete(res);
}

function getClientCount() {
  return clients.size;
}

/**
 * Broadcast event SSE ke seluruh klien dashboard yang terhubung.
 */
function broadcast(eventName, payload = {}) {
  if (clients.size === 0) return;

  const message = `event: ${eventName}\ndata: ${JSON.stringify(payload)}\n\n`;
  for (const res of clients) {
    try {
      res.write(message);
    } catch (_) {
      clients.delete(res);
    }
  }
}

module.exports = { addClient, removeClient, getClientCount, broadcast };
