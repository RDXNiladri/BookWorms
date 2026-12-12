const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');
const { initDatabase } = require('./src/db');
const { handleApiRequest } = require('./src/routes');

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
};

/**
 * Create the HTTP server and attach MySQL pool & static file serving.
 * @param {{ dbConfig?: Record<string, any>, dbName?: string }} [options]
 */
async function createAppServer(options = {}) {
  const db = await initDatabase(options);
  const publicDir = path.join(__dirname, 'public');

  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url || '/', `http://${req.headers.host || 'localhost'}`);

    if (url.pathname.startsWith('/api/')) {
      await handleApiRequest(db, req, res, url);
      return;
    }

    let relPath = url.pathname === '/' ? '/index.html' : url.pathname;
    const safePath = path.normalize(relPath).replace(/^(\.\.[/\\])+/, '');
    let filePath = path.join(publicDir, safePath);

    if (!filePath.startsWith(publicDir) || !fs.existsSync(filePath) || fs.statSync(filePath).isDirectory()) {
      filePath = path.join(publicDir, 'index.html');
    }

    const ext = path.extname(filePath).toLowerCase();
    const contentType = MIME_TYPES[ext] || 'application/octet-stream';

    fs.readFile(filePath, (err, content) => {
      if (err) {
        res.writeHead(500, { 'Content-Type': 'text/plain; charset=utf-8' });
        res.end('Unable to load application resource.');
        return;
      }
      res.writeHead(200, { 'Content-Type': contentType });
      res.end(content);
    });
  });

  server.on('close', () => {
    db.end().catch(() => {});
  });

  return { server, db };
}

if (require.main === module) {
  (async () => {
    const PORT = Number(process.env.PORT) || 3000;
    const HOST = process.env.HOST || '0.0.0.0';
    const { server } = await createAppServer();
    server.listen(PORT, HOST, () => {
      console.log(`BookWorms Library Management System running at http://${HOST}:${PORT}`);
    });
  })().catch((err) => {
    console.error('Failed to start BookWorms server:', err.message);
    process.exit(1);
  });
}

module.exports = { createAppServer };
