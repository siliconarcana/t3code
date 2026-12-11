import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";

import { tapResponseStream } from "./usageTap.ts";

describe("@lathe/iris usageTap", () => {
  it.effect("forwards full stream bytes while bounding head and tail buffers", () =>
    Effect.gen(function* () {
      const encoder = new TextEncoder();
      const decoder = new TextDecoder();
      const payload = "HEAD-0123456789-" + "x".repeat(200) + "-TAIL-9876543210";

      const source = new ReadableStream<Uint8Array>({
        start(controller) {
          for (let i = 0; i < payload.length; i += 17) {
            controller.enqueue(encoder.encode(payload.slice(i, i + 17)));
          }
          controller.close();
        },
      });

      const tapped = tapResponseStream(source, 32);
      const streamed = yield* Effect.promise(() => new Response(tapped.stream).text());
      const captured = yield* Effect.promise(() => tapped.capture);

      expect(streamed).toBe(payload);
      expect(captured.totalBytes).toBe(payload.length);
      expect(captured.truncated).toBe(true);
      expect(decoder.decode(captured.head)).toBe(payload.slice(0, 32));
      expect(decoder.decode(captured.tail)).toBe(payload.slice(-32));
    }),
  );
});
