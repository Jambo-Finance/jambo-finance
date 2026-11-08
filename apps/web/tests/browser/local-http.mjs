import { Buffer } from 'node:buffer';
import { clearTimeout, setTimeout } from 'node:timers';

export function readLocalBody(incoming) {
  return new Promise((resolve, reject) => {
    const chunks = []; let size = 0;
    const fail = (statusCode) => finish(Object.assign(new Error('LOCAL_REQUEST_BODY_REJECTED'), { statusCode }));
    const onData = (chunk) => {
      size += chunk.length;
      if (size > 204_800) { incoming.pause(); fail(413); }
      else chunks.push(chunk);
    };
    const onEnd = () => finish(null, Buffer.concat(chunks, size));
    const onError = () => fail(400);
    const timeout = setTimeout(() => { incoming.pause(); fail(408); }, 5_000);
    function finish(error, value) {
      clearTimeout(timeout);
      incoming.removeListener('data', onData); incoming.removeListener('end', onEnd);
      incoming.removeListener('error', onError); incoming.removeListener('aborted', onError);
      if (error) reject(error); else resolve(value);
    }
    incoming.on('data', onData); incoming.once('end', onEnd);
    incoming.once('error', onError); incoming.once('aborted', onError);
  });
}
