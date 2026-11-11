export async function readAuthenticationResponse(response: Response): Promise<unknown> {
  // A proxy error must not pass HTML or an unbounded diagnostics body into UI.
  const contentType = response.headers.get('content-type')?.split(';', 1)[0];
  if (contentType !== 'application/json' || !response.body) throw new Error('Unconfirmed authentication response.');
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    while (true) {
      const part = await reader.read();
      if (part.done) break;
      size += part.value.byteLength;
      if (size > 16_384) { await reader.cancel(); throw new Error('Unconfirmed authentication response.'); }
      chunks.push(part.value);
    }
  } finally { reader.releaseLock(); }
  const bytes = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.byteLength; }
  return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes)) as unknown;
}
