import * as Cloudflare from "@alchemy.run/cloudflare";
import { expect } from "@alchemy.run/test";
import * as Test from "@alchemy.run/test/Alchemy";
import * as Effect from "effect/Effect";
import * as HttpClient from "effect/http/HttpClient";
import FailingRolldownWorker from "./fixtures/vite-effect-tanstack/failing-rolldown-worker.ts";
import {
  exerciseLazyFramework,
  exerciseViteEffectWorker,
  loadFailingViteEffectWorker,
  loadViteEffectWorker,
} from "./ViteEffect.fixture.ts";

const { test } = Test.make({ providers: Cloudflare.providers(), dev: true });

test.provider(
  "Vite Effect Worker serves TanStack SSR, consumes a queue message, and runs a native workflow in dev",
  (stack) =>
    Effect.gen(function* () {
      yield* stack.destroy();
      const Worker = yield* loadViteEffectWorker;
      const { url } = yield* stack.deploy(Worker);
      yield* exerciseLazyFramework(url!);
      const response = yield* HttpClient.get(new URL("/api/wrapper", url));
      expect(response.status).toBe(200);
      expect(response.headers["x-entry-wrapper"]).toBe("active");
      expect(yield* response.text).toBe("Hello, Vite RPC!");
      const named = yield* HttpClient.get(new URL("/api/named", url));
      expect(named.status).toBe(200);
      expect(yield* named.text).toBe("Named hello, Vite RPC!");
      const alias = yield* HttpClient.get(new URL("/api/alias", url));
      expect(alias.status).toBe(200);
      expect(yield* alias.text).toBe("Aliased hello, Vite RPC!");
      const native = yield* HttpClient.get(new URL("/api/native", url));
      expect(native.status).toBe(200);
      expect(yield* native.text).toBe("Native Vite RPC!");
      yield* exerciseViteEffectWorker(url!);
    }).pipe(Effect.ensuring(stack.destroy().pipe(Effect.orDie))),
  { tags: ["provider:cloudflare", "provider:cloudflare:website", "local"], timeout: 90_000 },
);

for (const mode of ["Vite", "Rolldown"] as const) {
  test.provider(
    `The ${mode} entry wrapper catches an Effect bootstrap failure in dev`,
    (stack) =>
      Effect.gen(function* () {
        yield* stack.destroy();
        const { url } =
          mode === "Vite"
            ? yield* stack.deploy(yield* loadFailingViteEffectWorker)
            : yield* stack.deploy(FailingRolldownWorker);
        expect(url).toMatch(/^http:\/\/localhost:/);
        const response = yield* HttpClient.get(url!);
        expect(response.status).toBe(599);
        expect(yield* response.text).toContain("entry wrapper bootstrap failure");
      }).pipe(Effect.ensuring(stack.destroy().pipe(Effect.orDie))),
    { tags: ["provider:cloudflare", "local"], timeout: 60_000 },
  );
}
