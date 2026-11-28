import { createServer } from "node:http";

/**
 * A local HTTP server for tests. `handle(request, requests)` returns `{ status, body, headers }`,
 * "destroy" to cut the connection without an answer, or "hang" to never answer.
 * A missing reply is a 404 in the API's error format.
 */
export async function startMockServer(handle) {
  const requests = [];
  const sockets = new Set();
  const server = createServer(async (req, res) => {
    let raw = "";
    for await (const chunk of req) raw += chunk;
    const url = new URL(req.url ?? "/", "http://mock.local");
    const request = {
      method: req.method,
      path: url.pathname,
      query: Object.fromEntries(url.searchParams),
      headers: req.headers,
      raw,
      body: parseJson(raw),
    };
    requests.push(request);
    let reply;
    try {
      reply = await handle(request, requests);
    } catch (error) {
      reply = { status: 500, body: { error: { code: "mock_failed", message: String(error) } } };
    }
    if (reply === "destroy") {
      req.socket.destroy();
      return;
    }
    if (reply === "hang") return;
    reply ??= { status: 404, body: { error: { code: "not_found", message: "No such endpoint." } } };
    const json = reply.body !== undefined && typeof reply.body !== "string";
    res.writeHead(reply.status ?? 200, { ...(json ? { "content-type": "application/json" } : {}), ...reply.headers });
    res.end(reply.body === undefined ? undefined : json ? JSON.stringify(reply.body) : reply.body);
  });
  server.on("connection", (socket) => {
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();
  return {
    url: `http://127.0.0.1:${port}`,
    port,
    requests,
    close() {
      for (const socket of sockets) socket.destroy();
      return new Promise((resolve) => server.close(() => resolve()));
    },
  };
}

function parseJson(text) {
  if (!text) return undefined;
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

/** The API's error body. */
export const apiError = (status, code, message, extra = {}) => ({ status, body: { error: { code, message, ...extra } } });
