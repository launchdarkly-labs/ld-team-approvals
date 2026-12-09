// Adapter for Node.js (req, res) handlers: node:http, Express, and the Google
// Cloud Functions framework.

const DEFAULT_MAX_BODY_BYTES = 1024 * 1024; // 1 MiB

/** Wraps the app as a (req, res) listener. */
export function toNodeListener(app, { maxBodyBytes = DEFAULT_MAX_BODY_BYTES } = {}) {
  return async (req, res) => {
    try {
      const method = req.method ?? 'GET';
      let body;
      if (!['GET', 'HEAD'].includes(method)) {
        if (req.rawBody !== undefined) {
          const size = typeof req.rawBody === 'string' ? Buffer.byteLength(req.rawBody) : req.rawBody.length;
          if (size > maxBodyBytes) {
            res.writeHead(413, { 'content-type': 'application/json' });
            res.end('{"error":"Payload too large."}');
            return;
          }
          body = req.rawBody; // Cloud Functions has already read the stream.
        } else {
          const chunks = [];
          let totalBytes = 0;
          for await (const chunk of req) {
            totalBytes += chunk.length;
            if (totalBytes > maxBodyBytes) {
              res.writeHead(413, { 'content-type': 'application/json' });
              res.end('{"error":"Payload too large."}');
              return;
            }
            chunks.push(chunk);
          }
          body = Buffer.concat(chunks);
        }
      }
      const headers = new Headers();
      for (const [name, value] of Object.entries(req.headers ?? {})) {
        if (typeof value === 'string') headers.append(name, value);
        else if (Array.isArray(value)) {
          for (const item of value) headers.append(name, item);
        }
      }
      const response = await app(new Request(new URL(req.originalUrl ?? req.url, 'http://localhost'), { method, headers, body }));
      res.writeHead(response.status, Object.fromEntries(response.headers));
      res.end(await response.text());
    } catch (error) {
      console.error(error);
      res.writeHead(500, { 'content-type': 'application/json' });
      res.end('{"error":"Internal error."}');
    }
  };
}
