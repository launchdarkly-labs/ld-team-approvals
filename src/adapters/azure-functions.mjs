// Azure Functions adapter (Node.js v4 programming model). Needs the
// @azure/functions package, and "routePrefix": "" under extensions.http in
// host.json so that the paths match what LaunchDarkly calls.

import { app as functions } from '@azure/functions';
import { createAppFromEnv } from '../app.mjs';

let app;

functions.http('approvals', {
  methods: ['GET', 'POST'],
  authLevel: 'anonymous', // the service checks the bearer token itself
  route: '{*path}',
  handler: async (request) => {
    app ??= createAppFromEnv();
    const hasBody = !['GET', 'HEAD'].includes(request.method);
    const response = await app(new Request(request.url, {
      method: request.method,
      headers: Object.fromEntries(request.headers),
      body: hasBody ? await request.text() : undefined,
    }));
    return { status: response.status, headers: Object.fromEntries(response.headers), body: await response.text() };
  },
});
