import type { ProviderId } from "@lathe/iris-contract/status";
import * as Context from "effect/Context";
import type * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

export class EgressTransportError extends Schema.TaggedError<EgressTransportError>()(
  "EgressTransportError",
  {
    provider: Schema.String,
    mode: Schema.Literals(["fly-relay", "direct"]),
    detail: Schema.String,
    status: Schema.optional(Schema.Int),
  },
) {
  override get message(): string {
    return `Egress transport error (${this.provider}/${this.mode}): ${this.detail}`;
  }
}

export class EgressTransport extends Context.Service<
  EgressTransport,
  {
    readonly fetch: (
      provider: ProviderId,
      request: Request,
    ) => Effect.Effect<Response, EgressTransportError>;
  }
>()("@lathe/iris-core/egress/transport/EgressTransport") {}
