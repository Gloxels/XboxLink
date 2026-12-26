// Tiny static server for the preview/test harnesses: serves the renderer, the shared protocol file,
// and tools/preview/*, and injects the fake bridge (stub.js) in front of app.js.
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const src = path.resolve(here, '../../src');
const types = { '.js': 'text/javascript', '.mjs': 'text/javascript', '.json': 'application/json', '.html': 'text/html', '.css': 'text/css', '.svg': 'image/svg+xml' };

export async function startPreviewServer(port = 0) {
  const server = http.createServer((req, res) => {
    const url = new URL(req.url, 'http://x').pathname;
    let file;
    if (url === '/' || url === '/index.html') {
      let html = fs.readFileSync(path.join(src, 'renderer/index.html'), 'utf8');
      html = html.replace('<script type="module" src="app.js"></script>', '<script type="module" src="/__preview/stub.js"></script>\n  <script type="module" src="app.js"></script>');
      html = html.replace(/<meta http-equiv="Content-Security-Policy"[^>]*>\s*/, '');
      res.writeHead(200, { 'Content-Type': 'text/html' });
      return res.end(html);
    }
    if (url.startsWith('/shared/')) file = path.join(src, url);
    else if (url.startsWith('/__preview/')) file = path.join(here, url.slice('/__preview/'.length));
    else file = path.join(src, 'renderer', url);
    if (!file.startsWith(src) && !file.startsWith(here)) { res.writeHead(403); return res.end(); }
    fs.readFile(file, (err, data) => {
      if (err) { res.writeHead(404); return res.end(); }
      res.writeHead(200, { 'Content-Type': types[path.extname(file)] || 'application/octet-stream' });
      res.end(data);
    });
  });
  await new Promise((r) => server.listen(port, '127.0.0.1', r));
  return { server, base: `http://127.0.0.1:${server.address().port}/` };
}
