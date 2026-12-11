// @effect-diagnostics anyUnknownInErrorContext:off layerMergeAllWithDependencies:off - Alchemy provider helpers expose framework-owned any requirements.
import * as Cloudflare from "@alchemy.run/cloudflare";
import * as Alchemy from "alchemy";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import { IrisDeploymentConfig } from "./src/deploymentConfig.ts";
import {
  IrisApnsDeliveryDeadLetterQueue,
  IrisApnsDeliveryQueue,
  IrisFcmDeliveryDeadLetterQueue,
  IrisFcmDeliveryQueue,
} from "./src/queues.ts";
import { IrisBackupsBucket } from "./src/storage.ts";
import * as IrisWorker from "./src/worker.ts";

export default Alchemy.Stack(
  "Iris",
  {
    providers: Layer.mergeAll(Cloudflare.providers()),
    state: Cloudflare.state(),
  },
  Effect.gen(function* () {
    const config = yield* IrisDeploymentConfig.pipe(Effect.orDie);
    const backupsBucket = yield* IrisBackupsBucket;
    const apnsQueue = yield* IrisApnsDeliveryQueue;
    const apnsDlq = yield* IrisApnsDeliveryDeadLetterQueue;
    const fcmQueue = yield* IrisFcmDeliveryQueue;
    const fcmDlq = yield* IrisFcmDeliveryDeadLetterQueue;
    const worker = yield* IrisWorker.IrisWorker;

    return {
      stage: config.stage,
      domain: config.publicDomain,
      tunnelZoneName: config.tunnelZoneName,
      keycloakIssuer: config.keycloakIssuer,
      workerName: worker.workerName,
      url: worker.url,
      backupsBucketName: backupsBucket.bucketName,
      apnsQueueName: apnsQueue.queueName,
      apnsDeadLetterQueueName: apnsDlq.queueName,
      fcmQueueName: fcmQueue.queueName,
      fcmDeadLetterQueueName: fcmDlq.queueName,
    };
  }).pipe(Effect.provide(IrisWorker.layer)),
);
