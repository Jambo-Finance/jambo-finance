import 'server-only';

// Bound raw byte count, UTF-8 decoding and upload time before service dispatch.
export async function readRequestBody(request: Request, maximumBodyBytes = 204_800): Promise<unknown> {
  if (!request.body) throw new Error('INVALID_BODY');
  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  let complete = false;
  // Bound slow/chunked bodies as well as Content-Length. No detached timer survives.
  let timeout: ReturnType<typeof setTimeout> | undefined;
  try {
    const deadline = new Promise<never>((_, reject) => {
      timeout = setTimeout(() => reject(new Error('INVALID_BODY')), 5_000);
    });
    const consume = async () => {
      while (true) {
        request.signal.throwIfAborted();
        const part = await reader.read();
        if (part.done) break;
        size += part.value.byteLength;
        if (size > maximumBodyBytes) throw new Error('INVALID_BODY');
        chunks.push(part.value);
      }
      complete = true;
      let bytes = chunks[0];
      if (chunks.length !== 1) {
        bytes = new Uint8Array(size);
        let offset = 0;
        for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.byteLength; }
      }
      return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes)) as unknown;
    };
    return await Promise.race([consume(), deadline]);
  } finally {
    clearTimeout(timeout);
    if (!complete) void reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}
