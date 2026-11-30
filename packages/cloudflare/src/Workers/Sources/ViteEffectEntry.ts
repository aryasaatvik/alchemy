import { existsSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { CloudflareVitePluginOptions } from "@alchemy.run/cloudflare-runtime/vite";
import { initialCwd } from "alchemy/Util/Node";
import type * as vite from "vite";
import type { SourceContext } from "../Source.ts";
import { makeEffectVirtualEntry } from "./Rolldown.ts";

export const VITE_EFFECT_ENTRY = "virtual:alchemy/vite-effect";
const RESOLVED_ENTRY = `\0${VITE_EFFECT_ENTRY}`;

export interface ViteEffectEntry {
  readonly mainPath: string;
  readonly exports: Extract<SourceContext["entry"], { kind: "effect" }>["exports"];
  readonly stack: SourceContext["stack"];
  readonly serverEntry?: string;
}

export const describeViteEffectEntry = (
  main: string | null | undefined,
  entry: SourceContext["entry"],
  stack: SourceContext["stack"],
  serverEntry: string | undefined,
): ViteEffectEntry | undefined => {
  if (entry.kind === "external" || main == null) return;
  return {
    mainPath: main.startsWith("file:") ? fileURLToPath(main) : path.resolve(initialCwd, main),
    exports: entry.exports,
    stack,
    serverEntry,
  };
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
      const build = config.environments?.[entryEnvironment]?.build;
      const input = build?.rolldownOptions?.input ?? build?.rollupOptions?.input;
      // Match the Cloudflare options plugin's environment input and path
      // conventions. Vite runs config-file plugins before inline plugins in
      // each enforce group, so TanStack has already set its virtual input.
      const first = typeof input === "string" ? input : Object.values(input ?? {})[0];
      const specifier = entry.serverEntry ?? first;
      if (specifier === undefined || specifier.includes(VITE_EFFECT_ENTRY)) {
        framework = undefined;
      } else {
        const absolute = path.resolve(root, specifier);
        framework =
          specifier.startsWith("./") || specifier.startsWith("../") || existsSync(absolute)
            ? absolute
            : specifier;
      }
    },
    configEnvironment(name, _config, { command }) {
      if (workers.has(name)) {
        return {
          define: { "globalThis.__ALCHEMY_RUNTIME__": "true" },
          // A virtual entry is invisible to Vite's dependency scanner. Keep
          // the Effect graph in the module runner so it loads once without
          // triggering a new dependency optimization during the first event.
          ...(command === "serve" && {
            optimizeDeps: {
              exclude: ["effect", "alchemy", "@alchemy.run/cloudflare", "@effect/platform-node"],
            },
          }),
        };
      }
    },
    resolveId(id, importer) {
      if (id === VITE_EFFECT_ENTRY) return RESOLVED_ENTRY;
      if (importer === RESOLVED_ENTRY) {
        // The synthetic importer has no directory for package resolution.
        return this.resolve(id, path.join(root, "package.json"), { skipSelf: true });
      }
    },
    load(id) {
      if (id === RESOLVED_ENTRY) {
        return makeEffectVirtualEntry(entry.exports, entry.stack, { framework })(entry.mainPath);
      }
    },
  };
};
