import { cacheRead, cacheWrite } from './db';
import { relayConfig, RelayError, testRelayConnection } from './relay';

// As with YouTube authorization, keep the key outside the settings object
// returned to browsers. Only the origin and source go into streamOverview.
const STORAGE = 'stream:relay';
type Credentials = { origin: string; key: string };

export function currentRelay() {
  const saved = cacheRead<Credentials | null>(STORAGE)?.value;
  const config = relayConfig(saved ?? undefined);
  if (!config) return;
  const source = saved ? 'admin' : 'environment';
  return { config, origin: 'https://' + new URL(config.endpoint).host, source } as const;
}

export function requireRelay() {
  const relay = currentRelay();
  if (!relay) throw new RelayError('Set up the relay under Live Stream → Upload route first.');
  return relay.config;
}

export async function checkRelaySettings(origin: unknown, key: unknown) {
  if (typeof origin !== 'string' || typeof key !== 'string' || origin.length > 512 || key.length > 512) {
    throw new RelayError('Paste both lines from the website’s Streaming relay settings.');
  }
  const config = relayConfig({ origin, key });
  if (!config) throw new RelayError('Check the HTTPS relay address and key. Copy both lines from the website again.');
  await testRelayConnection(config);
  return { origin: 'https://' + new URL(config.endpoint).host, key: config.key };
}

export function storeRelay(settings: Credentials | null) {
  cacheWrite(STORAGE, settings);
}
