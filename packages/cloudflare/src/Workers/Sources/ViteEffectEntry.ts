import path from "node:path";
import { fileURLToPath } from "node:url";
import { workerEntryId } from "@alchemy.run/cloudflare-runtime/rolldown/plugins";
import type { CloudflareVitePluginOptions } from "@alchemy.run/cloudflare-runtime/vite";
import { initialCwd } from "alchemy/Util/Node";
import type * as vite from "vite";
import type { SourceContext } from "../Source.ts";
import {
  describeEffectExports,
  makeEffectVirtualEntry,
  type EffectEntryExport,
} from "./Rolldown.ts";

export const VITE_EFFECT_ENTRY = "virtual:alchemy/vite-effect";
const RESOLVED_ENTRY = `\0${VITE_EFFECT_ENTRY}`;

export interface ViteEffectEntry {
  readonly mainPath: string;
  readonly exports: readonly EffectEntryExport[];
  readonly stack: SourceContext["stack"];
  readonly serverEntry?: string;
  readonly entryWrapper?: string;
  readonly prewarm?: boolean | undefined;
}

export const describeViteEffectEntry = (
  main: string | null | undefined,
  entry: SourceContext["entry"],
  stack: SourceContext["stack"],
  serverEntry?: string,
  entryWrapper?: string,
): ViteEffectEntry | undefined => {
  if (entry.kind === "external" || main == null) return;
  return {
    mainPath: main.startsWith("file:") ? fileURLToPath(main) : path.resolve(initialCwd, main),
    exports: describeEffectExports(entry.exports),
    stack: { name: stack.name, stage: stack.stage },
    serverEntry,
    entryWrapper: entryWrapper ?? entry.entryWrapper,
    prewarm: entry.prewarm,
  };
};

const getEntryInput = (build: vite.BuildEnvironmentOptions | undefined) =>
  build?.rolldownOptions?.input ?? build?.rollupOptions?.input;

const selectFrameworkEntry = (
  input: vite.Rolldown.InputOption | undefined,
  environment: string,
) => {
  if (typeof input === "string" || input === undefined) return input;
  if (!Array.isArray(input) && Object.hasOwn(input, "index")) return input.index;
  const entries = [...new Set(Object.values(input))];
  if (entries.length > 1) {
    throw new Error(
      `Website.Vite found multiple server entries in Vite environment "${environment}". Set serverEntry to select the framework handler.`,
    );
  }
  return entries[0];
};

/** Added before the Cloudflare options plugin so it sees the framework's input. */
export const viteEffectEntryPlugin = (
  entry: ViteEffectEntry,
  environments: CloudflareVitePluginOptions["viteEnvironments"],
): vite.Plugin => {
  const entryEnvironment = environments?.entry ?? "ssr";
  const workers = new Set([entryEnvironment, ...(environments?.children ?? [])]);
  let root: string;
  let framework: string | undefined;

  return {
    name: "alchemy:vite-effect-entry",
    config(config) {
      root = path.resolve(config.root ?? ".");
      const input = getEntryInput(config.environments?.[entryEnvironment]?.build);
      const serverEntry = entry.serverEntry ?? selectFrameworkEntry(input, entryEnvironment);
      framework =
        serverEntry === VITE_EFFECT_ENTRY || serverEntry === workerEntryId(VITE_EFFECT_ENTRY)
          ? undefined
          : serverEntry;
    },
    configResolved: {
      // Check before the Cloudflare options plugin repairs name collisions.
      // A late framework hook can replace its input after we captured it.
      order: "pre",
      handler(config) {
        if (config.command !== "build") return;
        const input = getEntryInput(config.environments[entryEnvironment]?.build);
        const main =
          typeof input === "string" ? input : Array.isArray(input) ? input[0] : input?.index;
        if (main !== workerEntryId(VITE_EFFECT_ENTRY)) {
          throw new Error(
            `Website.Vite expected its Effect Worker entry in Vite environment "${entryEnvironment}". A Vite hook replaced the Worker input. Configure the framework input before the Cloudflare options plugin, or set serverEntry and remove the late input override.`,
          );
        }
      },
    },
    configEnvironment(name, _config, { command }) {
      if (workers.has(name)) {
        return {
          define: { "globalThis.__ALCHEMY_RUNTIME__": "true" },
          // Vite cannot scan a virtual entry. Crawl the implementation
          // directly so the first event does not trigger dependency reloads.
          ...(command === "serve" && {
            optimizeDeps: {
              ...(name === entryEnvironment && { entries: [entry.mainPath] }),
            },
          }),
        };
      }
    },
    resolveId: {
      order: "pre",
      async handler(id, importer) {
        if (id === VITE_EFFECT_ENTRY) return RESOLVED_ENTRY;
        if (importer !== RESOLVED_ENTRY) return;
        // Resolve from the project because the generated importer has no directory.
        const rootImporter = path.join(root, "package.json");
        if (
          (id === framework || id === entry.entryWrapper) &&
          !path.isAbsolute(id) &&
          !/^[\w+.-]+:/.test(id)
        ) {
          const relative = await this.resolve(path.resolve(root, id), rootImporter, {
            skipSelf: true,
          });
          if (relative) return relative;
        }
        return this.resolve(id, rootImporter, { skipSelf: true });
      },
    },
    load(id) {
      if (id === RESOLVED_ENTRY) {
        return makeEffectVirtualEntry(entry.exports, entry.stack, {
          framework,
          root,
          entryWrapper: entry.entryWrapper,
          prewarm: entry.prewarm,
        })(entry.mainPath);
      }
    },
  };
};
