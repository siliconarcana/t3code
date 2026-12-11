import * as Cloudflare from "@alchemy.run/cloudflare";

export const IrisApnsDeliveryDeadLetterQueue = Cloudflare.Queues.Queue(
  "IrisApnsDeliveryDeadLetterQueue",
);

export const IrisApnsDeliveryQueue = Cloudflare.Queues.Queue("IrisApnsDeliveryQueue");

export const IrisFcmDeliveryDeadLetterQueue = Cloudflare.Queues.Queue(
  "IrisFcmDeliveryDeadLetterQueue",
);

export const IrisFcmDeliveryQueue = Cloudflare.Queues.Queue("IrisFcmDeliveryQueue");
