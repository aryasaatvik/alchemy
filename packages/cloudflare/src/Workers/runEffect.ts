import type * as cf from "@cloudflare/workers-types";
import { RuntimeContext } from "alchemy/RuntimeContext";
import type { Pin } from "alchemy/Workers/Worker";
import { processEvent } from "alchemy/Workers/WorkerBridge";
import * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import type * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import type { WorkerBuild } from "./WorkerBridge.ts";
import { fromExecutionContext, WorkerExecutionContext } from "./WorkerRuntime.ts";

export interface NativeEffectHost {
  /** The invocation operations common to WorkerEntrypoint and DurableObject. */
  readonly ctx: Pick<cf.ExecutionContext, "waitUntil" | "props"> & { readonly exports?: object };
  readonly env: object;
}

let nativeBuild: ((pin: Pin) => Promise<WorkerBuild>) | undefined;

/** @internal The generated default bridge registers its build before any events run. */
export const registerNativeBuild = (build: (pin: Pin) => Promise<WorkerBuild>): void => {
  nativeBuild = build;
};

/**
 * Run an Effect from a native class hosted by an Effect Worker. The callback
 * shares the Worker's lazy isolate layer build, including binding-backed
 * configuration and telemetry. Service requirements are resolved at runtime
 * from the layers exposed by the Worker's exported Layer (for example, with
 * `Layer.provideMerge`). Each call has a fresh scope and passes work to the
 * native context's `waitUntil`. An abort signal interrupts the call's fiber,
 * and failures reject the Promise with the squashed cause.
 *
 * ### Running an Effect from an RPC method
 * **Example:** Read a Worker binding from a native Durable Object
 * ```typescript
 * import { runEffect } from "@alchemy.run/cloudflare";
 * import { DurableObject } from "cloudflare:workers";
 * import * as Config from "effect/Config";
 * import * as Effect from "effect/Effect";
 *
 * export class DashboardAgent extends DurableObject {
 *   environment() {
 *     return runEffect(
 *       { ctx: this.ctx, env: this.env },
 *       Effect.gen(function* () {
 *         return yield* Config.String("ENVIRONMENT");
 *       }),
 *     );
 *   }
 * }
 * ```
 *
 * @primitive
 * @product Workers
 * @category Workers & Compute
 */
export const runEffect = <A, E, R>(
  host: NativeEffectHost,
  effect: Effect.Effect<A, E, R>,
  options?: { readonly signal?: AbortSignal },
): Promise<A> => {
  if (nativeBuild === undefined) {
    return Promise.reject(
      new Error("runEffect requires a native class hosted by an Effect Worker"),
    );
  }

  const { ctx, env } = host;
  return processEvent<A, WorkerBuild>(nativeBuild, {
    makeEffect: () => [effect, Context.empty()],
    services: (built) =>
      Layer.mergeAll(
        // DurableObjectState exposes the shared context operations used by
        // fromExecutionContext. Worker-only operations require a Worker event.
        Layer.succeed(
          WorkerExecutionContext,
          fromExecutionContext(ctx as cf.ExecutionContext, env),
        ),
        Layer.succeed(RuntimeContext, built.runtimeContext),
      ),
    waitUntil: (promise) => ctx.waitUntil(promise),
    signal: options?.signal,
    onExit: (exit) =>
      exit._tag === "Success" ? exit.value : Promise.reject(Cause.squash(exit.cause)),
  });
};
