import { realpathSync } from "node:fs";
import { makeEntrypointLayer } from "alchemy/Runtime";
import { Self } from "alchemy/Self";
import { StackContext } from "alchemy/StackContext";
import { Stage } from "alchemy/Stage";
import { PlatformServices } from "alchemy/Util/PlatformServices";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Effect from "effect/Effect";
import path from "pathe";
import {
  isRunnableDevEnvironment,
  type EnvironmentOptions,
  type Plugin,
  type ViteDevServer,
} from "vite";
import {
  describeEffectExports,
  WorkerBundle,
  type EffectEntryExport,
  type WorkerBundleOptions,
} from "./Sources/Rolldown.ts";
import { assertCloudflareTelemetryCompatibility } from "./Telemetry.ts";
import { isWorker } from "./Worker.ts";

export type { EffectEntryExport } from "./Sources/Rolldown.ts";

export interface WorkerBundlePluginOptions {
  /** Effect Worker entry, absolute or relative to the Vite project root. */
  readonly main: string;
  /** The stack identity embedded in the Worker bridge. */
  readonly stack: WorkerBundleOptions["stack"];
  /** Use the same compatibility date and flags in the Workers pool. */
  readonly compatibility: WorkerBundleOptions["compatibility"];
  /** Wrap the default Effect Worker export. Relative paths resolve from the Vite project root. */
  readonly entryWrapper?: string;
  /** Override the Worker's Rolldown build options. */
  readonly build?: WorkerBundleOptions["extraOptions"];
  /**
   * Skip declaration evaluation and supply the generated exports explicitly.
   * Use this when the entry imports workerd-only modules or construction
   * needs services beyond the local platform and process configuration.
   */
  readonly exports?: readonly EffectEntryExport[];
}

const declarationEnvironment = "alchemyWorkerDeclaration";

const readWorker = async (
  server: ViteDevServer | undefined,
  main: string,
  stack: WorkerBundlePluginOptions["stack"],
) => {
  const environment = server?.environments[declarationEnvironment];
  if (!environment || !isRunnableDevEnvironment(environment)) {
    throw new Error("Effect Worker export derivation requires a runnable Vite dev environment");
  }
  const { default: entrypoint } = await environment.runner.import(main);
  // This is the same declaration build that fills Worker.Props.exports in
  // a plan. The stack is an in-memory registry of declarations and bindings.
  return Effect.runPromise(
    Self.pipe(
      Effect.provide(makeEntrypointLayer(Self, entrypoint)),
      // Read metadata before crossing into Promise code. Resources are proxies
      // whose missing properties, including `then`, resolve to callable Outputs.
      Effect.flatMap(
        Effect.fnUntraced(function* (worker) {
          if (isWorker(worker)) {
            const props = worker.Props;
            if (props && !props.isExternal && props.exports !== undefined) {
              const context = yield* StackContext;
              return {
                id: worker.LogicalId,
                exports: describeEffectExports(props.exports),
                build: props.build,
                rules: props.rules,
                bindings: context.bindings[worker.FQN] ?? [],
              };
            }
          }
          throw new Error(`Expected an Effect Worker default export in ${main}`);
        }),
      ),
      Effect.provideService(StackContext, { ...stack, resources: {}, bindings: {}, actions: {} }),
      Effect.provideService(Stage, stack.stage),
      Effect.provideService(
        ConfigProvider.ConfigProvider,
        ConfigProvider.orElse(
          ConfigProvider.fromUnknown({ ALCHEMY_PHASE: "plan" }),
          ConfigProvider.fromEnv(),
        ),
      ),
      Effect.provide(PlatformServices),
    ),
  );
};

/**
 * Serve Alchemy's generated Effect Worker module to the Cloudflare Workers
 * Vitest pool. The generated entry includes the default Worker bridge,
 * named RPC entrypoints, hosted Durable Objects and Workflows, and embedded SQL migrations.
 *
 * The plugin loads the default Worker's declaration in a Node-side Vite
 * environment using the project's Vite resolution and defines. It evaluates
 * the declaration with the stack identity, local platform services and
 * process configuration. Alchemy supplies no resource providers or state
 * store. The declaration's `Cloudflare.Telemetry()` binding is checked against
 * the pool compatibility date. Configure test bindings in the pool. Use
 * `exports` if the host process cannot evaluate the declaration. This skips
 * declaration-derived validation.
 * Restart Vitest after changing the declaration or its SQL migrations.
 * The Workers pool scans the original source for named exports. List
 * generated names in `additionalExports` if the pool cannot infer their
 * types from bindings. Use `"WorkerEntrypoint"`, `"DurableObject"`, or
 * `"WorkflowEntrypoint"` for the matching class. The same applies to
 * native classes declared with `Cloudflare.NativeExport`.
 *
 * ### Configuring the Workers Pool
 * **Example:** vitest.config.ts with an Effect Worker
 * ```typescript
 * import { workerBundle } from "@alchemy.run/cloudflare/Workers/Vitest";
 * import { cloudflareTest } from "@cloudflare/vitest-plugin";
 * import { defineConfig } from "vitest/config";
 *
 * const main = "./src/worker.ts";
 * const compatibility = { date: "2026-07-28", flags: ["nodejs_compat"] };
 *
 * export default defineConfig({
 *   plugins: [
 *     workerBundle({ main, stack: { name: "my-app", stage: "test" }, compatibility }),
 *     cloudflareTest({
 *       main,
 *       additionalExports: { Api: "WorkerEntrypoint" },
 *       miniflare: {
 *         compatibilityDate: compatibility.date,
 *         compatibilityFlags: compatibility.flags,
 *       },
 *     }),
 *   ],
 * });
 * ```
 *
 * @primitive
 * @product Workers
 * @category Workers & Compute
 */
export const workerBundle = (options: WorkerBundlePluginOptions): Plugin => {
  let main: string;
  let root: string;
  let server: ViteDevServer | undefined;
  let projectDefines: EnvironmentOptions["define"];
  let declarationResolve: EnvironmentOptions["resolve"];
  return {
    name: "alchemy:workers-vitest-bundle",
    enforce: "pre",
    config: {
      order: "pre",
      handler(config) {
        if (options.exports !== undefined) return;
        projectDefines = { ...config.define };
        return {
          environments: { [declarationEnvironment]: { consumer: "server" } },
        };
      },
    },
    configEnvironment: {
      order: "post",
      handler(name, config) {
        if (name === declarationEnvironment) declarationResolve = { ...config.resolve };
      },
    },
    configResolved(config) {
      root = config.root;
      const entry = path.resolve(root, options.main);
      main = path.normalize(config.resolve.preserveSymlinks ? entry : realpathSync(entry));
      const declaration = config.environments[declarationEnvironment];
      if (
        declaration &&
        config.plugins.some((p) => p.name === "vitest:environments-module-runner")
      ) {
        // Vitest inlines dependencies for its own runner and moves global defines
        // into the test sandbox. Restore the project's Node-side settings here.
        declaration.resolve.external = declarationResolve?.external ?? [];
        declaration.resolve.noExternal = declarationResolve?.noExternal ?? [];
        declaration.define = { ...projectDefines, ...declaration.define };
      }
    },
    configureServer(vite) {
      server = vite;
    },
    async load(id) {
      // The declaration runner must transform the source instead of loading this bundle.
      if (this.environment.name === declarationEnvironment) return;
      if (path.normalize(id) !== main) return;

      const worker =
        options.exports === undefined
          ? await readWorker(server, main, options.stack).catch((cause) => {
              throw new Error(
                `Cannot derive Effect Worker exports for ${main}. Supply the exports option if this Worker needs custom construction services.`,
                { cause },
              );
            })
          : {
              id: main,
              exports: options.exports,
              build: undefined,
              rules: undefined,
              bindings: [],
            };
      const { files } = await Effect.runPromise(
        Effect.gen(function* () {
          yield* assertCloudflareTelemetryCompatibility(
            worker.id,
            { compatibility: options.compatibility },
            worker.bindings,
          );
          const bundler = yield* WorkerBundle;
          const build = options.build ?? worker.build;
          return yield* bundler.build({
            id: worker.id,
            main,
            stack: options.stack,
            compatibility: options.compatibility,
            entry: {
              kind: "vitest",
              exports: worker.exports,
              entryWrapper: options.entryWrapper,
              root,
            },
            // The pool loads a module through Vite and cannot serve its sibling chunks.
            extraOptions: { ...build, output: { ...build?.output, codeSplitting: false } },
            rules: worker.rules,
          });
        }).pipe(Effect.provide(PlatformServices)),
      );
      const [entry, ...rest] = files.filter((file) => !file.path.endsWith(".map"));
      if (typeof entry?.content !== "string" || !/\.[cm]?js$/.test(entry.path) || rest.length > 0) {
        throw new Error(`The Workers Vitest pool requires one JavaScript module for ${main}`);
      }
      return entry.content;
    },
  };
};
