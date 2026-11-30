import * as Cloudflare from "@alchemy.run/cloudflare";
import { CloudflareEnvironment } from "@alchemy.run/cloudflare/CloudflareEnvironment";
import * as Test from "@alchemy.run/test/Alchemy";
import * as Effect from "effect/Effect";
import { waitForWorkerToBeDeleted } from "../Utils/Worker.ts";
import { exerciseViteEffectWorker, loadViteEffectWorker } from "./ViteEffect.fixture.ts";

const { test } = Test.make({ providers: Cloudflare.providers() });

test.provider(
  "deployed Vite Effect Worker serves TanStack SSR, consumes a queue message, and runs a native workflow",
  (stack) =>
    Effect.gen(function* () {
      const { accountId } = yield* yield* CloudflareEnvironment;
      yield* stack.destroy();
      const Worker = yield* loadViteEffectWorker;
      const { url, workerName } = yield* stack.deploy(Worker);
      yield* exerciseViteEffectWorker(url!);
      yield* stack.destroy();
      yield* waitForWorkerToBeDeleted(workerName, accountId);
    }).pipe(Effect.ensuring(stack.destroy().pipe(Effect.orDie))),
  { tags: ["provider:cloudflare", "provider:cloudflare:website", "live"], timeout: 180_000 },
);
