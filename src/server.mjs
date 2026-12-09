// Standalone HTTP server: local development and any container host (Cloud Run,
// Azure Container Apps, ECS, Kubernetes). Needs APPROVAL_API_KEY and LD_API_TOKEN.

import { createServer } from 'node:http';
import { createAppFromEnv } from './app.mjs';
import { toNodeListener } from './adapters/node-http.mjs';

const port = Number(process.env.PORT ?? 8080);
const server = createServer(toNodeListener(createAppFromEnv())).listen(port, () => {
  console.log(`Approval service listening on port ${port}`);
});

const shutdown = () => server.close();
process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);
