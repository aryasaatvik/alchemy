import type { InputProps } from "alchemy/Input";
import type { Named, Tag } from "alchemy/Named";
import type { MakeShape, PlatformIdentity, PlatformServices } from "alchemy/Platform";
import type { Rpc } from "alchemy/Rpc";
import { effectClass } from "alchemy/Util/effect";
import type { ConfigError } from "effect/Config";
import * as Effect from "effect/Effect";
import type { Container } from "../Containers/Container.ts";
import type { Providers } from "../Providers.ts";
import type { AssetsConfig } from "../Workers/Assets.ts";
import {
  Worker,
  type NormalizedBindings,
  type ViteOptions,
  type WorkerAssetsConfig,
  type WorkerBindingProps,
  type WorkerProps,
  type WorkerServices,
  type WorkerShape,
  type WorkerTypeId,
} from "../Workers/Worker.ts";
import { Framework, frameworkPlanStub } from "./Framework.ts";

export interface ViteProps<Bindings extends WorkerBindingProps = {}>
  extends
    Omit<WorkerProps<Bindings>, "vite" | "main" | "assets" | "rules" | "entryWrapper">,
    ViteOptions {
  /**
   * Optional configuration for static asset routing behavior.
   * Supports `runWorkerFirst`, `htmlHandling`, `notFoundHandling`, etc.
   */
  assets?: AssetsConfig;
}

type ViteEffectProps = InputProps<
  Omit<ViteProps, "script" | "source"> & { main: string; script?: never; source?: never }
>;

/**
 * A Cloudflare Worker deployed from a Vite project.
 *
 * `Vite` uses the Cloudflare Vite plugin to build both the server bundle
 * and client assets in a single `vite build` invocation — no manual
 * `main` entrypoint, build command, output directory, or Wrangler
 * configuration required.
 *
 * Input files are content-hashed (respecting `.gitignore` by default) so
 * unchanged projects skip the build and deploy entirely.
 *
 *
 * ### Deploying a Static Site
 * For a pure static site (no SSR), a single call is all you need.
 * Vite builds the project and Alchemy deploys the output as a
 * Cloudflare Worker with static assets.
 *
 * **Example:** Static Vite site
 * ```typescript
 * const site = yield* Cloudflare.Website.Vite("Website");
 * ```
 *
 * ### SSR Frameworks
 * SSR frameworks like TanStack Start or SolidStart work with a single
 * call — the `nodejs_compat` compatibility flag is enabled by default
 * so the server bundle can use Node.js APIs.
 *
 * **Example:** TanStack Start
 * ```typescript
 * const app = yield* Cloudflare.Website.Vite("TanStackStart");
 * ```
 *
 * **Example:** SolidStart with worker-first routing
 * ```typescript
 * const app = yield* Cloudflare.Website.Vite("SolidStart", {
 *   assets: { runWorkerFirst: true },
 * });
 * ```
 *
 * **Example:** React Router
 * React Router's server build (`virtual:react-router/server-build`) is a
 * build manifest with no default export, so it cannot be deployed as the
 * Worker entry directly. Point `main` at a module that wraps it with
 * `createRequestHandler` (React Router's Cloudflare template ships this
 * as `workers/app.ts`):
 * ```typescript
 * const app = yield* Cloudflare.Website.Vite("ReactRouter", {
 *   main: "workers/app.ts",
 * });
 * ```
 *
 * ### React Server Components
 * Frameworks that emit more than one server environment (e.g. React
 * Server Components, which split into an `rsc` environment and an `ssr`
 * environment) need `viteEnvironments` to declare which environment
 * produces the deployed Worker entry and which additional server
 * environments to bundle alongside it. The `client` environment is
 * always deployed as static assets.
 *
 * **Example:** React Router with RSC
 * ```typescript
 * const app = yield* Cloudflare.Website.Vite("ReactRouterRSC", {
 *   viteEnvironments: {
 *     entry: "rsc",
 *     children: ["ssr"],
 *   },
 * });
 * ```
 *
 * ### Custom Worker Entry
 * By default the deployed Worker entry is the server bundle the
 * framework produces. When the Worker must export more than the
 * framework's fetch handler — Durable Object classes, additional
 * handlers — point `main` at your own module that wraps the framework
 * handler and re-exports the extras. `main` takes precedence over any
 * entry configured in the Vite config.
 *
 * **Example:** Custom entry hosting Durable Objects
 * ```typescript
 * const app = yield* Cloudflare.Website.Vite("App", {
 *   main: "worker/index.ts",
 *   viteEnvironments: {
 *     entry: "rsc",
 *     children: ["ssr"],
 *   },
 * });
 * ```
 *
 * ### Build Modes
 * Set `mode` to build with Vite's `--mode`, so the matching
 * `.env.[mode]` file loads and `import.meta.env.MODE` is set. A stage can
 * then build against its own endpoints.
 *
 * **Example:** One mode per stage
 * ```typescript
 * const stage = yield* Alchemy.Stage;
 * const app = yield* Cloudflare.Website.Vite("Dashboard", {
 *   mode: stage === "prod" ? "production" : "sandbox",
 * });
 * ```
 *
 * ### Build-only Prerender Worker
 * Framework prerender previews can use a separate Worker entry that has
 * capture handlers and access to the built client assets. It shares the
 * deployed Worker's compatibility settings; its modules are never deployed.
 * The framework sets `TSS_PRERENDERING` in the build process before preview.
 *
 * **Example:** Separate prerender entry
 * ```typescript
 * const app = yield* Cloudflare.Website.Vite("App", {
 *   main: "src/server.ts",
 *   prerenderWorker: {
 *     main: "src/prerender.ts",
 *     env: { TSS_PRERENDERING: "true" },
 *     assets: { runWorkerFirst: true },
 *   },
 * });
 * ```
 *
 * ### Single-Page Applications
 * For SPAs (React, Vue, etc.), configure asset handling so unmatched
 * routes fall back to `index.html` and the client router takes over.
 *
 * **Example:** Vue SPA
 * ```typescript
 * const app = yield* Cloudflare.Website.Vite("Vue", {
 *   assets: {
 *     notFoundHandling: "single-page-application",
 *   },
 * });
 * ```
 *
 * **Example:** Foldkit
 * [Foldkit](https://foldkit.dev) apps are Vite projects, so a single call
 * deploys them — the Foldkit Vite plugin in the app's own `vite.config.ts`
 * composes with the injected Cloudflare plugin, and with `ssr.build` set
 * there its `fetch` handler is the server bundle this resource deploys,
 * exactly as TanStack Start's is. A client-only Foldkit app wants
 * `single-page-application` not-found handling so deep links boot it:
 * ```typescript
 * const app = yield* Cloudflare.Website.Vite("Foldkit", {
 *   assets: {
 *     notFoundHandling: "single-page-application",
 *   },
 * });
 * ```
 * {@link Foldkit | Cloudflare.Website.Foldkit} derives asset routing from
 * the app's rendering mode instead, including SPA fallback for client-only
 * apps in dev and on deploy.
 *
 * **Example:** Octane SPA
 * A client-only [OctaneJS](https://octanejs.dev) app (no `octane.config.ts`
 * routes) is a plain Vite SPA — the `octane()` compiler plugin in the app's
 * own `vite.config.ts` composes with the injected Cloudflare plugin:
 * ```typescript
 * const app = yield* Cloudflare.Website.Vite("Octane", {
 *   assets: {
 *     notFoundHandling: "single-page-application",
 *   },
 * });
 * ```
 * Fullstack Octane apps (routes + SSR in `octane.config.ts`) run their own
 * two-pass build through Octane's Cloudflare adapter — deploy those with
 * `Cloudflare.Website.Octane` instead.
 *
 * ### Serving on a Zone Route with a Path Prefix
 * Cloudflare matches static assets against the full request pathname,
 * so a site attached to a route like `example.com/docs*` only serves
 * assets whose uploaded paths carry the `/docs` prefix. Set Vite's
 * `base` in your `vite.config.ts` — the emitted HTML references its
 * assets under the prefix, and Alchemy keys the uploaded asset manifest
 * with the same resolved `base` so the two always agree.
 *
 * **Example:** vite.config.ts
 * ```typescript
 * import { defineConfig } from "vite";
 *
 * export default defineConfig({
 *   base: "/docs/",
 * });
 * ```
 *
 * **Example:** alchemy.run.ts
 * ```typescript
 * const docs = yield* Cloudflare.Website.Vite("Docs", {
 *   routes: [{ pattern: "example.com/docs*", zoneName: "example.com" }],
 * });
 * ```
 *
 * ### Proxying to a Local Backend in Dev
 * Under `alchemy dev`, Vite's `server.proxy` runs in front of the Worker.
 * Paths it matches go to its target, WebSockets included with
 * `ws: true`, and every other path goes to the Worker. HTTP paths in
 * `assets.runWorkerFirst` reach the Worker before the proxy, as they do
 * with `@cloudflare/vite-plugin`. `server.proxy` only applies in dev; the
 * deployed Worker serves every path.
 *
 * **Example:** vite.config.ts
 * ```typescript
 * import { defineConfig } from "vite";
 *
 * export default defineConfig({
 *   server: {
 *     proxy: {
 *       "/api": "http://localhost:3000",
 *       "/socket": { target: "http://localhost:3000", ws: true },
 *     },
 *   },
 * });
 * ```
 *
 * ### Custom Rebuild Scope
 * By default, every non-gitignored file is hashed to decide whether
 * a rebuild is needed. Use `memo` to narrow the scope when your
 * project has large directories that don't affect the build output.
 *
 * **Example:** Narrowing the memo scope
 * ```typescript
 * const site = yield* Cloudflare.Website.Vite("Docs", {
 *   memo: {
 *     include: ["src/**", "content/**", "package.json"],
 *   },
 * });
 * ```
 *
 * **Example:** Rebuilding when a sibling workspace package changes
 * The default scope only hashes files under the project root (plus the
 * nearest lockfile), so edits to a sibling workspace package the app
 * imports do not retrigger the build on their own. Add the sibling's
 * sources with a `../` include glob — and keep `lockfile: true`, since
 * providing `include` otherwise drops the lockfile from the hash:
 * ```typescript
 * const site = yield* Cloudflare.Website.Vite("Web", {
 *   rootDir: "apps/web",
 *   memo: {
 *     include: ["**\/*", "../../packages/env/src/**"],
 *     lockfile: true,
 *   },
 * });
 * ```
 *
 * ### Effect Implementation
 * Pass an Effect as the third argument to use Worker bindings, queue
 * consumers, cron handlers, Durable Objects and Workflows in your Vite app.
 * Supply `main: import.meta.url` in the module that default-exports the Worker
 * declaration, or pass its path relative to the Alchemy working directory.
 * Alchemy imports that module during planning, so keep framework server
 * imports, including Vite virtual modules, out of it.
 *
 * Vite supplies the framework server entry from its configured Worker
 * environment. Set `serverEntry` relative to `rootDir` to override it with
 * a custom module that exports a `fetch` handler. The generated entry
 * imports that module and makes it available through `Website.Framework`.
 * The Effect implementation's `fetch` handles each request that reaches
 * the Worker. When it is omitted, the framework handles the request.
 * The framework server loads on the first request forwarded to it.
 * Without a framework handler, the fallback serves `env.ASSETS` or a 404.
 * If the Effect module lives outside `rootDir`, add it to `memo.include` so
 * edits invalidate the build.
 *
 * **Example:** TanStack Start with a queue consumer and native workflow
 * ```typescript
 * import * as Cloudflare from "@alchemy.run/cloudflare";
 * import * as Workflows from "alchemy/Workflows";
 * import * as Effect from "effect/Effect";
 * import * as Response from "effect/http/HttpServerResponse";
 * import * as Layer from "effect/Layer";
 * import * as Schema from "effect/Schema";
 * import * as Stream from "effect/Stream";
 * import { Workflow } from "effect/workflow";
 *
 * const Jobs = Cloudflare.Queues.Queue("Jobs");
 * const Greet = Workflow.make("Greet", {
 *   payload: { name: Schema.String },
 *   success: Schema.String,
 *   idempotencyKey: ({ name }) => name,
 * });
 * const GreetLive = Workflows.layer(Greet, ({ name }) =>
 *   Effect.succeed(`Hello, ${name}!`),
 * );
 *
 * export default class App extends Cloudflare.Website.Vite<App>()(
 *   "App",
 *   { rootDir: "apps/web", main: import.meta.url },
 *   Effect.gen(function* () {
 *     const jobs = yield* Jobs;
 *     yield* Cloudflare.Queues.consumeQueueMessages<string>(jobs, {}, (messages) =>
 *       Stream.runForEach(messages, ({ body }) => Effect.logInfo(body)),
 *     );
 *     const greet = yield* Workflows.RunWorkflow(Greet);
 *     const framework = yield* Cloudflare.Website.Framework;
 *     return {
 *       fetch: Effect.gen(function* () {
 *         const request = yield* Cloudflare.Request;
 *         if (request.method === "POST" && new URL(request.url).pathname === "/greet") {
 *           const run = yield* greet.start({ name: "Sam" });
 *           return Response.text(run.executionId, { status: 202 });
 *         }
 *         return Response.fromWeb(yield* framework.fetch(request));
 *       }),
 *     };
 *   }).pipe(
 *     Effect.provide(Layer.mergeAll(
 *       Cloudflare.Queues.EventSourceLive,
 *       GreetLive.pipe(Layer.provideMerge(Cloudflare.Workflows.NativeEngine)),
 *     )),
 *   ),
 * ) {}
 * ```
 *
 * ### Class Form
 * Calling `Vite` with no arguments returns a constructor you can
 * `extend` to declare the Worker as a named class. The class is both
 * an `Effect` you can `yield*` to deploy and a type you can reference
 * elsewhere — useful when other resources need to bind to this Worker.
 *
 * **Example:** Declaring a Worker class
 * ```typescript
 * class Website extends Cloudflare.Website.Vite<Website>()("Website") {}
 *
 * const site = yield* Website;
 * ```
 *
 * ### Report exceptions with Sentry
 * Install `@sentry/cloudflare` and provide a `SENTRY_DSN` binding.
 *
 * **Example:** Instrument the generated Worker entry
 * ```typescript
 * // sentry.ts
 * import type { WorkerEntryWrapper } from "@alchemy.run/cloudflare";
 * import { withSentry } from "@sentry/cloudflare";
 *
 * const wrap: WorkerEntryWrapper<{ SENTRY_DSN: string }> = (worker) =>
 *   withSentry((env) => ({ dsn: env.SENTRY_DSN }), worker);
 * export default wrap;
 * ```
 *
 * ```typescript
 * import * as Cloudflare from "@alchemy.run/cloudflare";
 * import * as Effect from "effect/Effect";
 * import * as HttpServerResponse from "effect/http/HttpServerResponse";
 *
 * export default class App extends Cloudflare.Website.Vite<App>()(
 *   "App",
 *   { main: import.meta.url, entryWrapper: "./sentry.ts" },
 *   Effect.succeed({ fetch: Effect.succeed(HttpServerResponse.text("Hello")) }),
 * ) {}
 * ```
 *
 * @resource
 * @product Website
 * @category Workers & Compute
 */
export const Vite: {
  <Self>(): {
    <
      const Id extends string,
      Shape extends WorkerShape,
      Req extends WorkerServices | PlatformServices | Tag,
      PropsReq = never,
    >(
      id: Id,
      props: ViteEffectProps | Effect.Effect<ViteEffectProps, ConfigError, PropsReq>,
      impl: Effect.Effect<Shape, ConfigError, Req>,
    ): Effect.Effect<
      Worker & Rpc<Self>,
      never,
      Extract<Req, Container.Application<any>> | Providers | PropsReq
    > &
      Named<Id> &
      PlatformIdentity<Id> & {
        new (): MakeShape<Shape, WorkerShape> & Named<Id> & Tag<WorkerTypeId>;
      };
    <const Bindings extends WorkerBindingProps = {}, Req = never>(
      id: string,
      propsEff?:
        | InputProps<ViteProps<Bindings>>
        | Effect.Effect<InputProps<ViteProps<Bindings>>, never, Req>,
    ): Effect.Effect<Self, never, Req | Providers> & {
      new (): Worker<{
        [binding in keyof NormalizedBindings<Bindings, WorkerAssetsConfig>]: NormalizedBindings<
          Bindings,
          WorkerAssetsConfig
        >[binding];
      }>;
    };
  };
  <
    const Id extends string,
    Shape extends WorkerShape,
    Req extends WorkerServices | PlatformServices,
  >(
    id: Id,
    props: ViteEffectProps | Effect.Effect<ViteEffectProps, ConfigError>,
    impl: Effect.Effect<Shape, ConfigError, Req>,
  ): Effect.Effect<
    Worker & Rpc<Shape>,
    never,
    Extract<Req, Container.Application<any>> | Providers
  > &
    Named<Id> &
    PlatformIdentity<Id>;
  <const Bindings extends WorkerBindingProps = {}, Req = never>(
    id: string,
    propsEff?:
      | InputProps<ViteProps<Bindings>>
      | Effect.Effect<InputProps<ViteProps<Bindings>>, never, Req>,
  ): Effect.Effect<
    Worker<{
      [binding in keyof NormalizedBindings<Bindings, WorkerAssetsConfig>]: NormalizedBindings<
        Bindings,
        WorkerAssetsConfig
      >[binding];
    }>,
    never,
    Req | Providers
  >;
} = ((
  id?: string,
  propsEff?: InputProps<ViteProps> | Effect.Effect<InputProps<ViteProps>, ConfigError>,
  impl?: Effect.Effect<WorkerShape, ConfigError>,
) => {
  const propsFor = <R>(
    id: string,
    propsEff:
      | InputProps<ViteProps>
      | Effect.Effect<InputProps<ViteProps>, ConfigError, R>
      | undefined,
    effect: boolean,
  ) => {
    const validate = (props: InputProps<ViteProps> | undefined) => {
      if (!effect && props?.entryWrapper !== undefined) {
        throw new Error(
          `Website.Vite "${id}" entryWrapper requires an Effect Worker implementation`,
        );
      }
      if (effect && (props?.script !== undefined || props?.source !== undefined)) {
        throw new Error(
          `Website.Vite "${id}" cannot combine an Effect implementation with script or source`,
        );
      }
    };
    if (!Effect.isEffect(propsEff)) validate(propsEff);
    return Effect.map(Effect.isEffect(propsEff) ? propsEff : Effect.succeed(propsEff), (props) => {
      validate(props);
      const { entryWrapper, ...workerProps } = props ?? {};
      return {
        ...workerProps,
        main: effect ? props?.main : null,
        vite: {
          main: effect ? undefined : props?.main,
          ...(effect && { serverEntry: props?.serverEntry, entryWrapper }),
          prerenderWorker: props?.prerenderWorker,
          rootDir: props?.rootDir,
          mode: props?.mode,
          memo: props?.memo,
          viteEnvironments: props?.viteEnvironments,
        },
      };
    });
  };

  const providePlanFramework = (impl: Effect.Effect<WorkerShape, ConfigError>) =>
    globalThis.__ALCHEMY_RUNTIME__
      ? impl
      : Effect.provideService(impl, Framework, frameworkPlanStub);

  if (id === undefined) {
    return (
      id: string,
      propsEff?: InputProps<ViteProps> | Effect.Effect<InputProps<ViteProps>, ConfigError>,
      impl?: Effect.Effect<WorkerShape, ConfigError>,
    ) =>
      impl === undefined
        ? effectClass(Worker(id, propsFor(id, propsEff, false)))
        : Worker<unknown>()(id, propsFor(id, propsEff, true), providePlanFramework(impl));
  }

  return impl === undefined
    ? Worker(id, propsFor(id, propsEff, false))
    : Worker(id, propsFor(id, propsEff, true), providePlanFramework(impl));
}) as any;
