import * as Cloudflare from "@alchemy.run/cloudflare";
import * as Test from "@alchemy.run/test/Alchemy";
import * as Effect from "effect/Effect";
import { exerciseViteEffectWorker, loadViteEffectWorker } from "./ViteEffect.fixture.ts";

const { test } = Test.make({ providers: Cloudflare.providers(), dev: true });

test.provider(
  "Vite Effect Worker serves TanStack SSR, consumes a queue message, and runs a native workflow in dev",
  (stack) =>
    Effect.gen(function* () {
      yield* stack.destroy();
      const Worker = yield* loadViteEffectWorker;
      const { url } = yield* stack.deploy(Worker);
      yield* exerciseViteEffectWorker(url!);
    }).pipe(Effect.ensuring(stack.destroy().pipe(Effect.orDie))),
  { tags: ["provider:cloudflare", "provider:cloudflare:website", "local"], timeout: 90_000 },
);
