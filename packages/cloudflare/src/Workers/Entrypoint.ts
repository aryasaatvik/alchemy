import type { Rpc } from "@cloudflare/workers-types";
import type { RuntimeContext } from "alchemy/RuntimeContext";
import type { EventLifetime } from "alchemy/Workers/EventLifetime";
import type { EffectEntrypointExport } from "alchemy/Workers/Workerd/WorkerBridge";
import { captureWorkerServices } from "alchemy/Workers/Workerd/WorkerRuntimeContext";
import * as Effect from "effect/Effect";
import type * as Scope from "effect/Scope";
import { Worker } from "./Worker.ts";
import { WorkerExecutionContext } from "./WorkerRuntime.ts";

type EventServices = RuntimeContext | WorkerExecutionContext | EventLifetime | Scope.Scope;

type MethodServices<Method> = Method extends (...args: never[]) => infer Result
  ? Effect.Services<Result>
  : never;

type EntrypointServices<Shape> = Exclude<MethodServices<Shape[keyof Shape]>, EventServices>;

type RpcShape<Shape> = {
  [Key in keyof Shape]: Shape[Key] extends (...args: infer Args) => infer Result
    ? Result extends Effect.Effect<infer Value, unknown, infer _Services>
      ? [Args] extends [Rpc.Serializable<Args>]
        ? [Value] extends [Rpc.Serializable<Value>]
          ? Shape[Key]
          : never
        : never
      : never
    : Shape[Key];
};

/**
 * Declare a named RPC export on an Effect Worker. Yield the declaration
 * during Worker init to register it. The setup Effect shares the Worker's
 * isolate, and each RPC method runs with its own request scope and
 * `WorkerExecutionContext`, including any `ctx.props` delivered by workerd.
 * RPC methods have access to the services available where the declaration
 * is yielded. Methods take and return serializable values. Failed Effects
 * and defects reject the RPC call.
 *
 * ### Named RPC entrypoints
 * **Example:** Declare and yield a named export
 * ```typescript
 * import * as Cloudflare from "@alchemy.run/cloudflare";
 * import * as Effect from "effect/Effect";
 * import * as HttpServerResponse from "effect/http/HttpServerResponse";
 *
 * const api = Cloudflare.Entrypoint("Api", Effect.succeed({
 *   greet: (name: string) => Effect.succeed(`Hello, ${name}!`),
 * }));
 *
 * export default class Target extends Cloudflare.Worker<Target>()(
 *   "Target",
 *   { main: import.meta.url },
 *   Effect.gen(function* () {
 *     yield* api;
 *     return { fetch: Effect.succeed(HttpServerResponse.text("OK")) };
 *   }),
 * ) {}
 * ```
 *
 * **Example:** Bind the named export from a caller
 * ```typescript
 * const target = yield* Target;
 * yield* Cloudflare.Worker("Caller", {
 *   main: "./caller.ts",
 *   env: { API: Cloudflare.WorkerEntrypoint(target, "Api") },
 * });
 * ```
 *
 * @primitive
 * @product Workers
 * @category Workers & Compute
 */
export const Entrypoint = <Shape extends object, Error, InitServices>(
  name: string,
  impl: Effect.Effect<Shape & RpcShape<Shape>, Error, InitServices>,
): Effect.Effect<void, Error, Worker | InitServices | EntrypointServices<Shape>> =>
  Effect.gen(function* () {
    if (name === "default") {
      return yield* Effect.die(new Error('A named Worker entrypoint cannot be called "default"'));
    }
    const worker = yield* Worker;
    const shape = yield* impl;
    const services = yield* Effect.context<EntrypointServices<Shape>>();
    yield* worker.export(name, {
      kind: "entrypoint",
      shape,
      services: captureWorkerServices(services, [WorkerExecutionContext]),
    } satisfies EffectEntrypointExport);
  });
