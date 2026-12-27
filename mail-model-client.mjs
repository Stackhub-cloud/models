import { readFile } from 'node:fs/promises';
import { createServer, request } from 'node:http';
import { pipeline } from 'node:stream/promises';

// This listener is a private dependency of the trusted, single-owner mail block.
createServer({ requestTimeout: 15_000, headersTimeout: 10_000 }, async (req, res) => {
  if (!((req.method === 'GET' && req.url === '/v1/models') ||
      (req.method === 'POST' && req.url === '/v1/chat/completions'))) return res.writeHead(404).end();
  let upstream;
  try {
    const key = (await readFile('/mail-model-key/key', 'utf8')).trim();
    if (!/^[A-Za-z0-9_-]{43}$/.test(key)) throw new Error('No local model access key.');
    const { response, upload } = await new Promise(resolve => {
      let receive, fail;
      const response = new Promise((yes, no) => { receive = yes; fail = no; });
      upstream = request({ host: '127.0.0.1', port: 18293, path: req.url, method: req.method, headers: {
        Authorization: 'Bearer ' + key, ...(req.headers['content-type'] && { 'Content-Type': req.headers['content-type'] }),
      }, receive);
      upstream.once('error', fail);
      upstream.setTimeout(180_000, () => upstream.destroy());
      res.once('close', () => { if (!res.writableFinished) upstream.destroy(); });
      resolve({ response, upload: pipeline(req, upstream) });
    });
    upload.catch(() => {});
    const reply = await response;
    res.writeHead(reply.statusCode, { 'Content-Type': reply.headers['content-type'] ?? 'application/json' });
    await pipeline(reply, res);
  } catch {
    upstream?.destroy();
    if (!res.headersSent && !res.destroyed) res.writeHead(503, { 'Content-Type': 'application/json' })
      .end(JSON.stringify({ error: { message: 'Models is not ready.' } }));
    else if (!res.writableEnded) res.destroy();
  }
}).listen(8789, process.env.BIND_ADDRESS || '127.0.0.1');
