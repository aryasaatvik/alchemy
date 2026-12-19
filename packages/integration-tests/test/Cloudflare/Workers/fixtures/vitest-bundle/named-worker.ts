import * as Cloudflare from "@alchemy.run/cloudflare";
import { RuntimeContext } from "alchemy/RuntimeContext";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import * as Layer from "effect/Layer";

class TemplatePreview extends Cloudflare.DurableObject<TemplatePreview>()(
  "TemplatePreview",
  Effect.succeed(Effect.succeed({ identify: () => Effect.succeed("TemplatePreview") })),
) {}

class PreviewBrowserPool extends Cloudflare.DurableObject<PreviewBrowserPool>()(
  "PreviewBrowserPool",
  Effect.succeed(
    Effect.succeed({
      render: () => Effect.sync(() => new Uint8Array([137, 80, 78, 71]).buffer),
    }),
  ),
) {}

class RenderMetrics extends Context.Service<
  RenderMetrics,
  {
    readonly width: number;
    readonly height: number;
  }
>()("RenderMetrics") {}

export interface RenderRequest {
  readonly url: string;
}

class Renderer extends Cloudflare.WorkerEntrypoint<Renderer>()(
  "PreviewRenderer",
  Effect.gen(function* () {
    const browserPool = yield* PreviewBrowserPool;
    const requestScopes = new WeakSet<object>();
    const { width, height } = yield* RenderMetrics;
    const context = yield* Cloudflare.WorkerExecutionContext;
    return {
      fail: () => Effect.fail(new Error("renderer failed")).pipe(Effect.orDie),
      screenshot: ({ url }: RenderRequest) =>
        Effect.gen(function* () {
          if (url === "") return { ok: false, status: 400, message: "URL is required" } as const;
          if (url === "defect") return yield* Effect.die(new Error("unexpected renderer defect"));
          const { documentHeight } = yield* context.props;
          yield* RuntimeContext;
          const scope = yield* Effect.scope;
          if (requestScopes.has(scope)) return yield* Effect.die(new Error("reused request scope"));
          requestScopes.add(scope);
          yield* Effect.addFinalizer(() => Effect.void);
          const png = yield* browserPool.getByName("browser").render();
          return {
            ok: true,
            value: { png, width, height, documentHeight: Number(documentHeight), settled: true },
          } as const;
        }),
    };
  }),
) {}

export default class NamedWorker extends Cloudflare.Worker<NamedWorker>()(
  "NamedWorker",
  { main: import.meta.url, compatibility: { date: "2026-11-01", flags: ["nodejs_compat"] } },
  Effect.gen(function* () {
    const template = yield* TemplatePreview;
    const browserPool = yield* PreviewBrowserPool;
    yield* Renderer;
    return {
      fetch: Effect.gen(function* () {
        const name = yield* template.getByName("template").identify();
        const png = yield* browserPool.getByName("browser").render();
        return HttpServerResponse.text(`${name}: ${new Uint8Array(png).join(",")}`);
      }),
    };
  }).pipe(
    Effect.provide(
      Layer.mergeAll(
        Cloudflare.Telemetry(),
        Layer.succeed(RenderMetrics, { width: 640, height: 480 }),
      ),
    ),
  ),
) {}
