// Google Cloud Functions / Cloud Run functions adapter (HTTP trigger).
// Entry point: approvals

import { createAppFromEnv } from '../app.mjs';
import { toNodeListener } from './node-http.mjs';

let listener;

export function approvals(req, res) {
  listener ??= toNodeListener(createAppFromEnv());
  return listener(req, res);
}
