/**
 * Whether this process is a hosted (`--auth`) hub. In hosted mode the operator
 * pays for third-party services, so their credentials come only from server
 * env vars: AI Chat runs on one admin-chosen model (utils/chat-model.ts) and
 * Speech ignores per-user keys (tts/config.ts). Set once by `createServer`.
 */
let hosted = false;

export function setHostedMode(value: boolean): void {
  hosted = value;
}

export function isHostedMode(): boolean {
  return hosted;
}
