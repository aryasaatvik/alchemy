import { stripVTControlCharacters } from "node:util";
import type { AdditionalModuleRule } from "@alchemy.run/cloudflare-runtime/rolldown/options";
import * as Artifacts from "alchemy/Artifacts";
import * as Bundle from "alchemy/Bundle/Bundle";
import { initialCwd } from "alchemy/Util/Node";
import { sha256Object } from "alchemy/Util/sha256";
import * as Shared from "alchemy/Workers/Workerd/Bundle";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import path from "pathe";
import picomatch from "picomatch";
import { isWorkflowExport } from "../../Workflows/Workflow.ts";
import { isDurableObjectExport } from "../DurableObject.ts";
import type { SourceContext, SourceProvider } from "../Source.ts";
import type { SqlMigrationSnapshot } from "../SqlMigrationsRuntime.ts";
import type { WorkerProps } from "../Worker.ts";
import { isEntrypointExport } from "../WorkerEntrypoint.ts";
import type { WorkerExport } from "../WorkerRuntimeContext.ts";
import type { ModuleRule } from "./Prebuilt.ts";
import { bundleSource, entryWrapperForHash } from "./shared.ts";

export type { WorkerBuildOptions } from "alchemy/Workers/Workerd/Bundle";

export interface WorkerBundleOptions extends Omit<Shared.WorkerBundleOptions, "entry"> {
  entry:
    | SourceContext["entry"]
    | {
        kind: "vitest";
        exports: readonly EffectEntryExport[];
        entryWrapper?: string;
        root?: string;
      };
  rules?: readonly ModuleRule[] | undefined;
}

/**
 * The bundler options for a Worker's props, as local dev records them in its
 * hashed config (a change restarts the instance). Builds themselves go
 * through the Worker's source provider (`resolveSource`), which derives the
 * same options from its {@link SourceContext} in {@link makeRolldownSource}.
 */
export const workerBundleOptions = (options: {
  id: string;
  props: Pick<
    WorkerProps,
    "main" | "isExternal" | "exports" | "build" | "rules" | "entryWrapper" | "prewarm"
  >;
  compatibility: WorkerBundleOptions["compatibility"];
  stack: WorkerBundleOptions["stack"];
}): Omit<WorkerBundleOptions, "entry"> & Pick<SourceContext, "entry"> => ({
  id: options.id,
  main: options.props.main!,
  compatibility: options.compatibility,
  entry: options.props.isExternal
    ? { kind: "external" }
    : {
        kind: "effect",
        exports: options.props.exports ?? {},
        prewarm: options.props.prewarm,
        entryWrapper: options.props.entryWrapper,
      },
  stack: options.stack,
  extraOptions: options.props.build,
  rules: options.props.rules,
});

/**
 * Lower the Worker's `rules` to bundler module rules: an import whose
 * resolved file matches a rule's glob is emitted as its own module, of the
 * rule's type, instead of being loaded by rolldown. Globs match the path
 * relative to the entry's directory (`../` included), or an absolute path;
 * `!` globs exclude across all user rules, as in the prebuilt
 * (`bundle: false`) walk. JavaScript and TypeScript are always bundled; JSON
 * is bundled unless a rule matches it, so a large document (an OpenAPI spec)
 * can upload as a Text module instead of an object literal built at startup.
 */
const toModuleRules = (main: string, rules: readonly ModuleRule[] | undefined) => {
  const globs = rules?.flatMap((rule) => rule.globs) ?? [];
  const exclude = globs.filter((glob) => glob.startsWith("!")).map((glob) => glob.slice(1));
  const root = path.dirname(main);
  const isExcluded = exclude.length ? picomatch(exclude, { dot: true }) : () => false;
  // Absolute globs match any file; relative ones match from the entry's
  // directory (`../shared/*.png` too), and `**` globs from the filesystem
  // root for files outside it.
  const targetsOf = (id: string) => {
    const file = path.normalize(id);
    const relative = path.relative(root, file);
    const outside = relative.startsWith("../") || path.isAbsolute(relative);
    return outside ? [file, relative, file.replace(/^\//, "")] : [file, relative];
  };
  const moduleRules = (rules ?? []).flatMap((rule) => {
    const include = rule.globs.filter((glob) => !glob.startsWith("!"));
    if (include.length === 0) return [];
    const isIncluded = picomatch(include, { dot: true });
    return [
      {
        type: rule.type,
        test: (id: string) => {
          if (/\.[cm]?[jt]sx?$/.test(id)) return false;
          const targets = targetsOf(id);
          return (
            targets.some((target) => isIncluded(target)) &&
            !targets.some((target) => isExcluded(target))
          );
        },
      },
    ];
  });
  return moduleRules.length ? moduleRules : undefined;
};

/**
 * Rolldown resolves imports to real paths, so an absolute glob under a
 * symlink (macOS `/var` → `/private/var`) is matched by its real base.
 */
const realGlobs = (rules: readonly ModuleRule[] | undefined) =>
  Effect.gen(function* () {
    if (rules === undefined) return rules;
    const fs = yield* FileSystem.FileSystem;
    const real = (glob: string) => {
      const negated = glob.startsWith("!");
      const body = negated ? glob.slice(1) : glob;
      if (!path.isAbsolute(body)) return Effect.succeed(glob);
      const { base } = picomatch.scan(body);
      return fs.realPath(base).pipe(
        Effect.map((resolved) => `${negated ? "!" : ""}${resolved}${body.slice(base.length)}`),
        Effect.orElseSucceed(() => glob),
      );
    };
    return yield* Effect.forEach(rules, (rule) =>
      Effect.forEach(rule.globs, real).pipe(Effect.map((globs) => ({ ...rule, globs }))),
    );
  });

/**
 * Point rolldown's failure to load an imported non-JavaScript file (a font,
 * markdown, an image) at the `rules` that upload it as a module. A text file
 * that happens to parse as JavaScript fails later, without a default export.
 */
const withRulesHint = (error: Bundle.BundleError): Bundle.BundleError => {
  const errors = (
    error.cause as { errors?: Array<{ code?: string; id?: string; message?: string }> }
  )?.errors;
  const exts = (errors ?? []).flatMap((e) => {
    const message = e.message ? stripVTControlCharacters(e.message) : "";
    const file =
      e.code === "UNLOADABLE_DEPENDENCY"
        ? message.match(/Could not load (\S+)/)?.[1]
        : e.code === "PARSE_ERROR"
          ? e.id
          : e.code === "MISSING_EXPORT"
            ? message.match(/"default" is not exported by "([^"]+)"/)?.[1]
            : undefined;
    const ext = file && path.extname(file);
    return ext && !/^\.([cm]?[jt]sx?|json|css)$/.test(ext) ? [ext] : [];
  });
  if (exts.length === 0) return error;
  const unique = [...new Set(exts)];
  const isText = (ext: string) => TEXT_EXTENSIONS.test(ext);
  const rules = [
    { type: "Text", exts: unique.filter(isText) },
    { type: "Data", exts: unique.filter((ext) => !isText(ext)) },
  ]
    .filter((rule) => rule.exts.length)
    .map(
      (rule) =>
        `{ type: "${rule.type}", globs: [${rule.exts.map((ext) => `"**/*${ext}"`).join(", ")}] }`,
    );
  return Bundle.BundleError.make({
    message: `${error.message}\nTo import these files as Worker modules, add rules: [${rules.join(", ")}] to the Worker.`,
    cause: error.cause,
  });
};

/** Extensions the hint suggests importing as `Text` rather than `Data`. */
const TEXT_EXTENSIONS =
  /^\.(md|markdown|mdx|csv|tsv|ya?ml|toml|ini|xml|svg|graphql|gql|glsl|wgsl|vert|frag|prompt)$/;

const resolveModuleSpecifier = (specifier: string, cwd: string) =>
  specifier.startsWith("./") || specifier.startsWith("../")
    ? path.resolve(cwd, specifier)
    : specifier;

export const WorkerBundle = Shared.makeWorkerBundle<WorkerBundleOptions, AdditionalModuleRule>({
  // Loaded lazily so importing the Cloudflare provider (or the CLI, whose
  // command tree reaches this module) never loads rolldown's native
  // binding — only actually bundling a Worker does (#562).
  loadCompatPlugins: () =>
    import("@alchemy.run/cloudflare-runtime/rolldown").then((module) => module.default),
  virtualEntry: (options) =>
    options.entry.kind === "vitest"
      ? makeEffectVirtualEntry(options.entry.exports, options.stack, {
          vitest: true,
          entryWrapper: options.entry.entryWrapper,
          root: options.entry.root,
        })
      : options.entry.kind === "effect"
        ? makeEffectVirtualEntry(describeEffectExports(options.entry.exports), options.stack, {
            entryWrapper: options.entry.entryWrapper,
            prewarm: options.entry.prewarm,
          })
        : undefined,
  moduleRules: (options, main) =>
    realGlobs(options.rules).pipe(Effect.map((rules) => toModuleRules(main, rules))),
  mapError: withRulesHint,
});

const reservedClassNames = new Set(
  (
    "arguments await break case catch class const continue debugger default delete do else enum eval " +
    "export extends false finally for function if implements import in instanceof interface let " +
    "new null package private protected public return static super switch this throw true try " +
    "typeof var void while with yield " +
    "Effect env DurableObject WorkerEntrypoint WorkflowEntrypoint makeDurableObjectBridge " +
    "makeWorkerBridge makeWorkflowBridge withSqlMigrations makeEntrypointLayer entrypoint framework load " +
    "entryWrapperModule wrap meta withRpcProxy withRpcPrototype makeEntrypointBridge EntrypointBridge DurableObjectBridge WorkflowBridgeFn " +
    "Object Reflect Symbol Proxy TypeError"
  ).split(" "),
);

/**
 * Export a bridge class under `name`. A name that isn't an identifier, like
 * `Billing.Account`, is exported by alias.
 */
const exportClass = (name: string, base: string, local: string, vitest = false) => {
  const identifier =
    /^[A-Za-z_$][A-Za-z0-9_$]*$/.test(name) &&
    !reservedClassNames.has(name) &&
    !/^(WorkerEntrypoint|DurableObject|Workflow)Class\d+$/.test(name);
  if (vitest) {
    return identifier
      ? `export const ${name} = withRpcPrototype(${base});`
      : `const ${local} = withRpcPrototype(${base});\nexport { ${local} as ${JSON.stringify(name)} };`;
  }
  return identifier
    ? `export class ${name} extends ${base} {}`
    : `const ${local} = class extends ${base} {};\nexport { ${local} as ${JSON.stringify(name)} };`;
};

// The pool checks the exported prototype before forwarding an RPC call.
// Construct the unmodified bridge so its instance proxy still dispatches it.
const vitestRpcPrototype = `const withRpcPrototype = (Bridge) => {
  class Wrapped extends Bridge {
    constructor(...args) { return new Bridge(...args); }
  }
  Object.setPrototypeOf(Wrapped.prototype, new Proxy(Bridge.prototype, {
    has(target, key) {
      return Reflect.has(target, key) || (typeof key === "string" && key !== "then");
    },
    get(target, key, receiver) {
      return !Reflect.has(target, key) && receiver instanceof Bridge
        ? Reflect.get(receiver, key)
        : Reflect.get(target, key, receiver);
    },
  }));
  return Wrapped;
};

`;

/** The code generator needs names and migration data, not runtime closures. */
export type EffectEntryExport = { readonly name: string } & (
  | { readonly kind: "durableObject" | "entrypoint" | "workflow" }
  | { readonly kind: "sqlMigrations"; readonly snapshot: SqlMigrationSnapshot }
  | Extract<WorkerExport, { kind: "native" }>
);

export const describeEffectExports = (
  exports: Record<string, WorkerExport>,
): EffectEntryExport[] => {
  const description: EffectEntryExport[] = [];
  for (const [name, entry] of Object.entries(exports)) {
    if (isEntrypointExport(entry) || isDurableObjectExport(entry) || isWorkflowExport(entry)) {
      description.push({ name, kind: entry.kind });
    } else if (entry.kind === "native") {
      description.push({ ...entry, name });
    } else if (entry.kind === "sqlMigrations") {
      description.push({ name, kind: entry.kind, snapshot: entry.snapshot });
    }
  }
  return description;
};

export const makeEffectVirtualEntry = (
  exports: readonly EffectEntryExport[],
  stack: { name: string; stage: string },
  options?: { prewarm?: boolean | undefined; entryWrapper?: string; root?: string } & (
    | { framework: string | undefined }
    | { vitest: true }
    | { framework?: never; vitest?: never }
  ),
) => {
  const vite = options && "framework" in options ? options : undefined;
  const vitest = options !== undefined && "vitest" in options;
  const doClasses: string[] = [];
  const entrypoints: string[] = [];
  const wfClasses: string[] = [];
  const nativeClasses: string[] = [];
  const root = options?.root ?? initialCwd;
  const migrations: Record<string, SqlMigrationSnapshot> = {};
  for (const entry of exports) {
    if (entry.kind === "durableObject") {
      doClasses.push(entry.name);
    } else if (entry.kind === "entrypoint") {
      entrypoints.push(entry.name);
    } else if (entry.kind === "workflow") {
      wfClasses.push(entry.name);
    } else if (entry.kind === "sqlMigrations") {
      migrations[entry.name] = entry.snapshot;
    } else if (entry.kind === "native") {
      nativeClasses.push(
        `export { ${JSON.stringify(entry.exportName)} as ${JSON.stringify(entry.name)} } from ${JSON.stringify(resolveModuleSpecifier(entry.module, root))};`,
      );
    }
  }
  const hasMigrations = Object.keys(migrations).length > 0;
  const hasDoClasses = doClasses.length > 0;
  const hasWfClasses = wfClasses.length > 0;
  const hasEntrypoints = entrypoints.length > 0;
  const entryWrapper =
    options?.entryWrapper === undefined || vite !== undefined
      ? options?.entryWrapper
      : resolveModuleSpecifier(options.entryWrapper, root);
  const bridge = "makeWorkerBridge(WorkerEntrypoint, meta)";
  const worker = entryWrapper === undefined ? bridge : `wrap(${bridge})`;
  return (importPath: string) => `
import * as Effect from "effect/Effect";

import { env, DurableObject, WorkerEntrypoint${hasWfClasses ? ", WorkflowEntrypoint" : ""} } from "cloudflare:workers";
import { makeDurableObjectBridge, ${hasEntrypoints ? "makeEntrypointBridge, " : ""}makeWorkerBridge${hasWfClasses ? ", makeWorkflowBridge" : ""}${hasMigrations ? ", withSqlMigrations" : ""} } from "@alchemy.run/cloudflare/Bridge";
import { makeEntrypointLayer } from "alchemy/Runtime";

import entrypoint from ${JSON.stringify(importPath)};${
    entryWrapper === undefined
      ? ""
      : `
import * as entryWrapperModule from ${JSON.stringify(entryWrapper)};

const wrap = (bridge) => {
  const wrapper = Reflect.get(entryWrapperModule, "default");
  if (typeof wrapper !== "function") {
    throw new TypeError("entryWrapper must default-export a function");
  }
  const wrapped = wrapper(bridge);
  if (typeof wrapped !== "function") {
    throw new TypeError("entryWrapper must return a WorkerEntrypoint class");
  }
  return wrapped;
};
`
  }${
    vite?.framework === undefined
      ? ""
      : `
let framework;
const load = () => framework ??= import(${JSON.stringify(vite.framework)})
  .then((module) => module.default ?? module)
  .catch((error) => {
    framework = undefined;
    throw error;
  });
`
  }
const meta = {${
    vite === undefined
      ? ""
      : `
  framework: ${vite.framework === undefined ? "() => ({})" : "load"},`
  }
  entrypoint: ${hasMigrations ? `withSqlMigrations(entrypoint, ${JSON.stringify(migrations)})` : "entrypoint"},
  stack: {
    name: ${JSON.stringify(stack.name)},
    stage: ${JSON.stringify(stack.stage)},
  },${options?.prewarm ? "\n  prewarm: true," : ""}
};

${
  vite === undefined
    ? ""
    : `const withRpcProxy = (bridge) =>
  Object.defineProperty(bridge, Symbol.for("alchemy.workerd.rpcProxy"), { value: true });

`
}${vitest ? vitestRpcPrototype : ""}export default ${
    vitest ? `withRpcPrototype(${worker})` : vite === undefined ? worker : `withRpcProxy(${worker})`
  };

// Export hosted classes. Native exports keep their original prototypes.
${[
  ...nativeClasses,
  ...(hasDoClasses
    ? [
        "const DurableObjectBridge = makeDurableObjectBridge(DurableObject, meta);",
        ...doClasses.map((id, i) =>
          exportClass(
            id,
            vite === undefined
              ? `DurableObjectBridge(${JSON.stringify(id)})`
              : `withRpcProxy(DurableObjectBridge(${JSON.stringify(id)}))`,
            `DurableObjectClass${i}`,
            vitest,
          ),
        ),
      ]
    : []),
  ...(hasWfClasses
    ? [
        "const WorkflowBridgeFn = makeWorkflowBridge(WorkflowEntrypoint, meta);",
        ...wfClasses.map((id, i) =>
          exportClass(id, `WorkflowBridgeFn(${JSON.stringify(id)})`, `WorkflowClass${i}`),
        ),
      ]
    : []),
  ...(hasEntrypoints
    ? [
        "const EntrypointBridge = makeEntrypointBridge(WorkerEntrypoint, meta);",
        ...entrypoints.map((id, i) =>
          exportClass(
            id,
            vite === undefined
              ? `EntrypointBridge(${JSON.stringify(id)})`
              : `withRpcProxy(EntrypointBridge(${JSON.stringify(id)}))`,
            `WorkerEntrypointClass${i}`,
            vitest,
          ),
        ),
      ]
    : []),
].join("\n")}
`;
};

/**
 * The default source provider: bundle `props.main` with rolldown.
 *
 * `hash()` deliberately builds — recomputing "without building" is
 * impossible for rolldown without a source-tree memo hash, and today's
 * semantics accept that. The build routes through `Artifacts.cached`
 * under the same key as `build()`, so a diff that had to build shares
 * its output with the reconcile in the same run.
 */
export const makeRolldownSource = (options: {
  main: string;
  rules: readonly ModuleRule[] | undefined;
}): SourceProvider => {
  const bundleOptions = (ctx: SourceContext): WorkerBundleOptions => ({
    id: ctx.id,
    main: options.main,
    compatibility: ctx.compatibility,
    entry: ctx.entry,
    stack: ctx.stack,
    extraOptions: ctx.extraOptions,
    rules: options.rules,
  });
  return bundleSource({
    hashInput: (ctx) =>
      ctx.entry.kind === "effect" && ctx.entry.entryWrapper !== undefined
        ? sha256Object([entryWrapperForHash(ctx.entry.entryWrapper, initialCwd)])
        : Effect.undefined,
    build: (ctx) =>
      Effect.gen(function* () {
        const bundler = yield* WorkerBundle;
        return yield* bundler.build(bundleOptions(ctx));
      }).pipe(Artifacts.cached("build")),
    watch: (ctx) =>
      Effect.gen(function* () {
        const bundler = yield* WorkerBundle;
        return bundler.watch(bundleOptions(ctx));
      }),
  });
};
