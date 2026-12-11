export const DEFAULT_TAP_LIMIT_BYTES = 64 * 1024;

export interface TapCapture {
  readonly head: Uint8Array;
  readonly tail: Uint8Array;
  readonly totalBytes: number;
  readonly truncated: boolean;
}

export interface StreamUsageTap {
  readonly stream: ReadableStream<Uint8Array>;
  readonly capture: Promise<TapCapture>;
}

function concatChunks(chunks: ReadonlyArray<Uint8Array>, totalLength: number): Uint8Array {
  const out = new Uint8Array(totalLength);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return out;
}

/**
 * Streams response bytes immediately downstream while retaining only bounded
 * head and tail slices in memory so large SSE/JSON responses stay well under
 * Cloudflare Workers' 128 MB isolate memory limit.
 */
export function tapResponseStream(
  source: ReadableStream<Uint8Array>,
  limitBytes: number = DEFAULT_TAP_LIMIT_BYTES,
): StreamUsageTap {
  const headChunks: Array<Uint8Array> = [];
  let headBytes = 0;
  let totalBytes = 0;

  const ring = new Uint8Array(limitBytes);
  let ringPos = 0;
  let ringFilled = 0;

  let resolveCapture!: (value: TapCapture) => void;
  const capture = new Promise<TapCapture>((resolve) => {
    resolveCapture = resolve;
  });

  const finalize = (): TapCapture => {
    const head = concatChunks(headChunks, headBytes);
    const tail = new Uint8Array(ringFilled);
    if (ringFilled > 0) {
      const start = (ringPos - ringFilled + limitBytes) % limitBytes;
      const firstLen = Math.min(ringFilled, limitBytes - start);
      tail.set(ring.subarray(start, start + firstLen), 0);
      if (firstLen < ringFilled) {
        tail.set(ring.subarray(0, ringFilled - firstLen), firstLen);
      }
    }
    return {
      head,
      tail,
      totalBytes,
      truncated: totalBytes > limitBytes,
    };
  };

  let settled = false;
  const settle = () => {
    if (settled) return;
    settled = true;
    resolveCapture(finalize());
  };

  const transform = new TransformStream<Uint8Array, Uint8Array>({
    transform(chunk, controller) {
      totalBytes += chunk.byteLength;

      if (headBytes < limitBytes) {
        const remaining = limitBytes - headBytes;
        const slice = chunk.byteLength <= remaining ? chunk : chunk.subarray(0, remaining);
        const copy = new Uint8Array(slice.byteLength);
        copy.set(slice);
        headChunks.push(copy);
        headBytes += copy.byteLength;
      }

      if (limitBytes > 0 && chunk.byteLength > 0) {
        const sourceTail =
          chunk.byteLength >= limitBytes ? chunk.subarray(chunk.byteLength - limitBytes) : chunk;
        const firstLen = Math.min(sourceTail.byteLength, limitBytes - ringPos);
        ring.set(sourceTail.subarray(0, firstLen), ringPos);
        const overflow = sourceTail.byteLength - firstLen;
        if (overflow > 0) {
          ring.set(sourceTail.subarray(firstLen), 0);
        }
        ringPos = (ringPos + sourceTail.byteLength) % limitBytes;
        ringFilled = Math.min(limitBytes, ringFilled + sourceTail.byteLength);
      }

      controller.enqueue(chunk);
    },
    flush() {
      settle();
    },
  });

  return {
    stream: source.pipeThrough(transform),
    capture,
  };
}
