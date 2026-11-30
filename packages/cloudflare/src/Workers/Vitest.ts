import { realpathSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { makeEntrypointLayer } from "alchemy/Runtime";
import { Self } from "alchemy/Self";
import { StackContext } from "alchemy/StackContext";
import { Stage } from "alchemy/Stage";
import { PlatformServices } from "alchemy/Util/PlatformServices";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Effect from "effect/Effect";
import path from "pathe";
import type { Plugin } from "vite";
import {
  describeEffectExports,
  WorkerBundle,
  type EffectEntryExport,
  type WorkerBundleOptions,
} from "./Sources/Rolldown.ts";
import { isWorker } from "./Worker.ts";

export type { EffectEntryExport } from "./Sources/Rolldown.ts";

export interface WorkerBundlePluginOptions {
  /** Effect Worker entry, absolute or relative to the Vite project root. */
  readonly main: string;
  /** The stack identity embedded in the Worker bridge. */
  readonly stack: WorkerBundleOptions["stack"];
  /** Use the same compatibility date and flags in the Workers pool. */
  readonly compatibility: WorkerBundleOptions["compatibility"];
  /** Override the Worker's Rolldown build options. */
  readonly build?: WorkerBundleOptions["extraOptions"];
  /**
   * Skip declaration evaluation and supply the generated exports explicitly.
   * Use this when the entry imports workerd-only modules or construction
   * needs services beyond the local platform and process configuration.
   */
  readonly exports?: readonly EffectEntryExport[];
}

const readWorker = async (main: string, stack: WorkerBundlePluginOptions["stack"]) => {
  const { default: entrypoint } = await import(pathToFileURL(main).href);
  // This is the same declaration build that fills Worker.Props.exports in
  // a plan. The stack is an in-memory registry of declarations and bindings.
  return Effect.runPromise(
    Self.pipe(
      Effect.provide(makeEntrypointLayer(Self, entrypoint)),
      // Read metadata before crossing into Promise code. Resources are proxies
      // whose missing properties, including `then`, resolve to callable Outputs.
      Effect.map((worker) => {
        if (!isWorker(worker) || worker.Props?.isExternal || worker.Props?.exports === undefined) {
          throw new Error(`Expected an Effect Worker default export in ${main}`);
        }
        return {
          id: worker.LogicalId,
          exports: describeEffectExports(worker.Props.exports),
          build: worker.Props.build,
          rules: worker.Props.rules,
        };
      }),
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
 * hosted Durable Objects and Workflows, and embedded SQL migrations.
 *
 * The plugin evaluates the default Worker's declaration with the stack
 * identity, local platform services and process configuration. Alchemy
 * supplies no resource providers or state store. Configure test bindings
 * in the pool. Use `exports` if the host process cannot evaluate the declaration.
 * Restart Vitest after changing the declaration or its SQL migrations.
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
  return {
    name: "alchemy:workers-vitest-bundle",
    enforce: "pre",
    configResolved(config) {
      const entry = path.resolve(config.root, options.main);
      main = path.normalize(config.resolve.preserveSymlinks ? entry : realpathSync(entry));
    },
    async load(id) {
      if (path.normalize(id) !== main) return;

      const worker =
        options.exports === undefined
          ? await readWorker(main, options.stack).catch((cause) => {
              throw new Error(
                `Cannot derive Effect Worker exports for ${main}. Supply the exports option if this Worker needs custom construction services.`,
                { cause },
              );
            })
          : { id: main, exports: options.exports, build: undefined, rules: undefined };
      const { files } = await Effect.runPromise(
        Effect.gen(function* () {
          const bundler = yield* WorkerBundle;
          return yield* bundler.build({
            id: worker.id,
            main,
            stack: options.stack,
            compatibility: options.compatibility,
            entry: { kind: "vitest", exports: worker.exports },
            extraOptions: options.build ?? worker.build,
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
