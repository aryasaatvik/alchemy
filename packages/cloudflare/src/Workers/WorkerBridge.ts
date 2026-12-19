import type * as cf from "@cloudflare/workers-types";
import { RuntimeContext } from "alchemy/RuntimeContext";
import {
  getWorkerExport as getSharedWorkerExport,
  type Pin,
  type SharedBuildOptions,
  type WorkerBuild as SharedWorkerBuild,
} from "alchemy/Workers/Worker";
import {
  makeEntrypointBridge as makeWorkerdEntrypointBridge,
  makeWorkerBridge as makeWorkerdWorkerBridge,
  workerdBuildOptions,
} from "alchemy/Workers/Workerd/WorkerBridge";
import type { DurableObject, WorkerEntrypoint } from "cloudflare:workers";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { runtimeIdentityLayer } from "../CloudflareEnvironmentService.ts";
import { Framework } from "../Website/Framework.ts";
import { registerNativeBuild } from "./runEffect.ts";
import {
  ExportedHandlerMethods,
  WorkerExecutionContext,
  fromExecutionContext,
} from "./WorkerRuntime.ts";
import type { WorkerRuntimeContext } from "./WorkerRuntimeContext.ts";

export { handleRpcExit } from "alchemy/Workers/Worker";

/**
 * The isolate-lifetime artifacts produced by a single layer build: the built
 * service Context, the resolved export for this entrypoint, the user's
 * RPC shape (a thunk — the shape is only populated once `serve` has run),
 * and the telemetry Layer override registered during init (a thunk for the
 * same reason).
 */
export type WorkerBuild<Export = any> = SharedWorkerBuild<Export, WorkerRuntimeContext>;

const buildOptions: SharedBuildOptions = {
  ...workerdBuildOptions,
  extra: (env) =>
    runtimeIdentityLayer(
      typeof env.ALCHEMY_CLOUDFLARE_ACCOUNT_ID === "string"
        ? env.ALCHEMY_CLOUDFLARE_ACCOUNT_ID
        : undefined,
    ),
};

interface FrameworkHandler {
  readonly fetch?: (
    request: Request,
    env: Record<string, unknown>,
    ctx: cf.ExecutionContext,
  ) => Response | Promise<Response>;
}

type LoadFramework = () => FrameworkHandler | Promise<FrameworkHandler>;

const frameworkFetch = (
  loadFramework: LoadFramework,
  request: Request,
  env: Record<string, unknown>,
  ctx: cf.ExecutionContext,
) =>
  Effect.promise(async () => {
    const framework = await loadFramework();
    if (framework.fetch !== undefined) return framework.fetch(request, env, ctx);
    const assets = env.ASSETS;
    if (
      typeof assets === "object" &&
      assets !== null &&
      "fetch" in assets &&
      typeof assets.fetch === "function"
    ) {
      return assets.fetch(request);
    }
    return new Response("Not Found", { status: 404 });
  });

/**
 * Makes the WorkerEntrypoint class and bridges to Effect fetch and RPC calls.
 */
export const makeWorkerBridge = (
  Base: typeof WorkerEntrypoint | typeof DurableObject,
  {
    stack,
    entrypoint,
    prewarm,
    framework,
  }: {
    stack: { name: string; stage: string };
    entrypoint: any;
    prewarm?: boolean;
    framework?: LoadFramework;
  },
) =>
  makeWorkerdWorkerBridge<WorkerRuntimeContext>(Base, {
    entrypoint,
    prewarm,
    stack,
    buildOptions:
      framework === undefined
        ? buildOptions
        : {
            ...buildOptions,
            extra: (env) =>
              Layer.merge(
                buildOptions.extra!(env),
                Layer.succeed(Framework, {
                  fetch: (request) =>
                    WorkerExecutionContext.pipe(
                      Effect.flatMap((ctx) => frameworkFetch(framework, request, env, ctx.raw)),
                    ),
                }),
              ),
          },
    ...(framework === undefined
      ? {}
      : {
          fetchFallback: (
            request: Request,
            env: Record<string, unknown>,
            ctx: cf.ExecutionContext,
          ) => frameworkFetch(framework, request, env, ctx),
        }),
    handlers: ExportedHandlerMethods,
    onBuild: registerNativeBuild,
    services: (ctx, env, built) =>
      Layer.mergeAll(
        Layer.succeed(WorkerExecutionContext, fromExecutionContext(ctx as any, env)),
        Layer.succeed(RuntimeContext, built.runtimeContext),
      ),
  });

/**
 * Makes a factory of named `WorkerEntrypoint` classes, one per
 * `Cloudflare.WorkerEntrypoint` the Worker declares: `EntrypointBridge("Gateway")`
 * is the class the generated entry exports as `Gateway`. Each call runs
 * through the same per-event pipeline as the default export (a request
 * scope, telemetry, `WorkerExecutionContext` with this call's `ctx.props`).
 */
export const makeEntrypointBridge = (
  Base: typeof WorkerEntrypoint,
  { stack, entrypoint }: { stack: { name: string; stage: string }; entrypoint: any },
) =>
  makeWorkerdEntrypointBridge<WorkerRuntimeContext>(Base, {
    entrypoint,
    stack,
    buildOptions,
    services: (ctx, env, built) =>
      Layer.mergeAll(
        Layer.succeed(WorkerExecutionContext, fromExecutionContext(ctx as any, env)),
        Layer.succeed(RuntimeContext, built.runtimeContext),
      ),
  });

export const getWorkerExport = <Export = any>(options: {
  entrypoint: any;
  stack: { name: string; stage: string };
  exportName: string;
}): { build: (pin: Pin) => Promise<WorkerBuild<Export>> } =>
  getSharedWorkerExport<Export, WorkerRuntimeContext>(options, buildOptions);
