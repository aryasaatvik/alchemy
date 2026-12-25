import * as Cloudflare from "@alchemy.run/cloudflare";
import { WorkerEnvironment } from "alchemy/Workers/WorkerEnvironment";
import * as Effect from "effect/Effect";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import type { NativeCounter } from "./native-rolldown-classes.ts";

export const makeNativeRolldownWorker = (revision: string) =>
  Cloudflare.Worker(
    "NativeRolldownWorker",
    {
      main: import.meta.url,
      compatibility: { date: "2026-11-01", flags: ["nodejs_compat"] },
      env: {
        REVISION: revision,
        NATIVE: Cloudflare.WorkerEntrypoint({
          entrypoint: "NativeApi",
          props: { label: "Bound native" },
        }),
      },
    },
    Effect.gen(function* () {
      const nativeClasses =
        "./test/Cloudflare/Workers/fixtures/vitest-bundle/native-rolldown-classes.ts";
      yield* Cloudflare.NativeExport({
        kind: "entrypoint",
        className: "NativeApi",
        module: nativeClasses,
        exportName: "NativeApi",
      });
      yield* Cloudflare.NativeExport({
        kind: "durableObject",
        bindingName: "COUNTER",
        className: "NativeCounter",
        module: nativeClasses,
        exportName: "NativeCounter",
      });
      return {
        fetch: Effect.gen(function* () {
          const env = yield* WorkerEnvironment;
          const native: { greet(name: string, punctuation: string): Promise<string> } = env.NATIVE;
          const namespace: DurableObjectNamespace<NativeCounter> = env.COUNTER;
          const stub = namespace.getByName("counter");
          const counter = yield* Effect.promise(() => stub.increment());
          const message = yield* Effect.promise(() => native.greet("Rolldown RPC", "!"));
          return yield* HttpServerResponse.json({
            ...counter,
            message,
            revision: env.REVISION,
          }).pipe(Effect.orDie);
        }),
      };
    }),
  );

export default makeNativeRolldownWorker("first");
