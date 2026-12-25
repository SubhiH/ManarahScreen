// The MIC website copies both assignments surrounded by blank lines.
// Split at the first '=' so padding in a key is preserved.
export function parseRelayPaste(text: string) {
  const lines = text.split(/\r\n?|\n/).map(line => line.trim()).filter(Boolean);
  if (lines.length !== 2) return;
  const values = new Map<string, string>();
  for (const line of lines) {
    const entry = /^(STREAM_RELAY_URL|STREAM_RELAY_KEY)\s*=\s*(\S+)$/.exec(line);
    if (!entry) return;
    values.set(entry[1], entry[2]);
  }
  const origin = values.get('STREAM_RELAY_URL');
  const key = values.get('STREAM_RELAY_KEY');
  if (origin && key && /^https:\/\//i.test(origin)) return { origin, key };
}
