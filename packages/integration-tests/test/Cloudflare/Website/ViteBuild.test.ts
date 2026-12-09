import * as Cloudflare from "@alchemy.run/cloudflare";
import { Runtime, layerRuntime, type RuntimeWorker } from "@alchemy.run/cloudflare-runtime/core";
import * as AssetsBinding from "@alchemy.run/cloudflare-runtime/core/bindings/assets/Assets";
import * as DurableObjectBinding from "@alchemy.run/cloudflare-runtime/core/bindings/DurableObjectNamespace";
import * as WorkflowBinding from "@alchemy.run/cloudflare-runtime/core/bindings/workflows";
import { CloudflareEnvironment } from "@alchemy.run/cloudflare/CloudflareEnvironment";
import { makeSourceContext } from "@alchemy.run/cloudflare/Workers/Source";
import { makeEffectVirtualEntry } from "@alchemy.run/cloudflare/Workers/Sources/Rolldown";
import { viteBuild } from "@alchemy.run/cloudflare/Workers/Sources/Vite";
import { describeViteEffectEntry } from "@alchemy.run/cloudflare/Workers/Sources/ViteEffectEntry";
import { describe, expect } from "@alchemy.run/test";
import * as Test from "@alchemy.run/test/Alchemy";
import * as Credentials from "@distilled.cloud/cloudflare/Credentials";
import type { BundleFile, BundleOutput } from "alchemy/Bundle/Bundle";
import * as Stack from "alchemy/Stack";
import { Stage } from "alchemy/Stage";
import { inMemoryState } from "alchemy/State";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as Layer from "effect/Layer";
import { MinimumLogLevel } from "effect/References";
import * as pathe from "pathe";
import { cloneFixture } from "../Utils/Fixture.ts";
import { expectResponse } from "../Utils/Http.ts";
import { expectWorkerExists, waitForWorkerToBeDeleted } from "../Utils/Worker.ts";
import { exerciseLazyFramework, loadViteEffectWorker } from "./ViteEffect.fixture.ts";

// The build output of a `Website.Vite` Worker, mirroring
// `@cloudflare/vite-plugin`'s `explicit-resource-management` and
// `prerendering` playgrounds, deployed and under `alchemy dev`.

const { test } = Test.make({ providers: Cloudflare.providers() });
const { test: devTest } = Test.make({ providers: Cloudflare.providers(), dev: true });

const logLevel = Effect.provideService(MinimumLogLevel, process.env.DEBUG ? "Debug" : "Info");
const tempRoot = pathe.resolve(import.meta.dirname, "../../../.tmp");
const explicitResourceManagementFixtureDir = pathe.resolve(
  import.meta.dirname,
  "vite-explicit-resource-management-fixture",
);
const prerenderingFixtureDir = pathe.resolve(import.meta.dirname, "vite-prerendering-fixture");
const reactRouterRscFixtureDir = pathe.resolve(import.meta.dirname, "react-router-rsc-fixture");

type Mode = "live" | "dev";

// The Worker's built chunks, concatenated.
const readWorkerOutput = (rootDir: string) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const directory = pathe.join(rootDir, "dist/ssr");
    const files = (yield* fs.readDirectory(directory, { recursive: true })).filter((file) =>
      /\.m?js$/.test(file),
    );
    const sources = yield* Effect.forEach(files, (file) =>
      fs.readFileString(pathe.join(directory, file)),
    );
    return sources.join("\n");
  });

const expectText = (url: string, expected: string, status = 200) =>
  expectResponse(url, (res) =>
    res.status === status && res.body === expected
      ? undefined
      : `${res.status} ${JSON.stringify(res.body.slice(0, 300))}, expected ${JSON.stringify(expected)}`,
  );

const moduleCode = ({ content }: BundleFile) =>
  typeof content === "string" ? content : new TextDecoder().decode(content);

const serveBundle = Effect.fn(
  function* (
    bundle: BundleOutput,
    compatibility: { date: string; flags: string[] },
    options?: Pick<RuntimeWorker, "assets" | "bindings" | "durableObjectNamespaces" | "workflows">,
  ) {
    const runtime = yield* Runtime;
    const url = yield* runtime.start({
      name: "vite-build-test",
      compatibilityDate: compatibility.date,
      compatibilityFlags: compatibility.flags,
      modules: bundle.files
        .filter((file) => /\.m?js$/.test(file.path))
        .map((file) => ({ name: file.path, type: "ESModule", content: moduleCode(file) })),
      ...options,
      bindings: options?.bindings ?? [],
    });
    return url.href;
  },
  Effect.provide(
    layerRuntime({ api: { accountId: "local" } }).pipe(
      Layer.provide(Layer.merge(Credentials.fromEnv(), FetchHttpClient.layer)),
    ),
  ),
);

const buildEffectEntry = Effect.fn(function* (
  input: string | Record<string, string>,
  options?: { post?: boolean; serverEntry?: string },
) {
  const fs = yield* FileSystem.FileSystem;
  yield* fs.makeDirectory(tempRoot, { recursive: true });
  const root = yield* fs.makeTempDirectoryScoped({
    directory: tempRoot,
    prefix: "vite-effect-input-",
  });
  yield* fs.writeFileString(pathe.join(root, "package.json"), '{"type":"module"}');
  const mainPath = pathe.join(root, "worker.ts");
  yield* fs.writeFileString(mainPath, "export default {}");
  yield* fs.makeDirectory(pathe.join(root, "src"));
  yield* fs.writeFileString(
    pathe.join(root, "src/server.ts"),
    'export default { fetch() { return new Response("extensionless-server-marker"); } };',
  );
  yield* fs.writeFileString(
    pathe.join(root, "vite.config.ts"),
    `
    export default {
      plugins: [{
        name: "fixture:framework",
        ${options?.post ? 'enforce: "post",' : ""}
        config: () => ({
          environments: { ssr: { build: { rolldownOptions: { input: ${JSON.stringify(input)} } } } },
        }),
        resolveId(id) {
          if (id === "virtual:framework" || id === "virtual:auxiliary") return "\0" + id;
        },
        load(id) {
          if (id === "\0virtual:framework") {
            return 'export default { fetch() { return new Response("framework-index-marker"); } };';
          }
          if (id === "\0virtual:auxiliary") return "export default {}";
        },
      }],
    };
  `,
  );
  const output = yield* viteBuild(
    root,
    {},
    { compatibilityDate: "2026-11-01", compatibilityFlags: ["nodejs_compat"] },
    "ViteEffectEntrySelection",
    undefined,
    {
      mainPath,
      exports: [],
      stack: { name: "ViteEffectEntrySelection", stage: "test" },
      serverEntry: options?.serverEntry,
    },
  );
  const bundle = yield* output.serverBundle;
  if (bundle === undefined) return yield* Effect.die("Expected a Worker bundle");
  return bundle.files
    .filter((file) => /\.[m]?js$/.test(file.path))
    .map(moduleCode)
    .join("\n");
});

const localWebsite = {
  tags: ["provider:cloudflare", "provider:cloudflare:website", "local"],
} as const;

describe("Effect Worker entry generator", () => {
  const stack = { name: "EntryWrapper", stage: "test" };
  const exports = [
    { name: "Counter", kind: "durableObject" },
    { name: "Delivery", kind: "workflow" },
    { name: "PreviewRenderer", kind: "entrypoint" },
    { name: "preview-renderer", kind: "entrypoint" },
  ] as const;

  devTest(
    "wraps the default Worker before enabling the runtime RPC adapters",
    Effect.sync(() => {
      const entryWrapper = "./wrapper.ts";
      const vite = makeEffectVirtualEntry(exports, stack, { framework: undefined, entryWrapper })(
        "./worker.ts",
      );
      const vitest = makeEffectVirtualEntry(exports, stack, { vitest: true, entryWrapper })(
        "./worker.ts",
      );
      const rolldown = makeEffectVirtualEntry(exports, stack, { entryWrapper })("./worker.ts");
      expect(vite).toContain(
        "export default withRpcProxy(wrap(makeWorkerBridge(WorkerEntrypoint, meta)))",
      );
      expect(vitest).toContain(
        "export default withRpcPrototype(wrap(makeWorkerBridge(WorkerEntrypoint, meta)))",
      );
      expect(rolldown).toContain("export default wrap(makeWorkerBridge(WorkerEntrypoint, meta))");
      const named = 'makeWorkerBridge(WorkerEntrypoint, meta, "PreviewRenderer")';
      expect(vite).toContain(`export class PreviewRenderer extends withRpcProxy(${named}) {}`);
      expect(vitest).toContain(`export const PreviewRenderer = withRpcPrototype(${named});`);
      expect(rolldown).toContain(`export class PreviewRenderer extends ${named} {}`);
      for (const code of [vite, vitest, rolldown]) {
        expect(code).toContain('export { WorkerEntrypointClass1 as "preview-renderer" };');
        expect(code).toContain('makeWorkerBridge(WorkerEntrypoint, meta, "preview-renderer")');
        expect(code.match(/wrap\(/g)).toHaveLength(1);
        expect(code).toContain('DurableObjectBridge("Counter")');
        expect(code).toContain('WorkflowBridgeFn("Delivery")');
      }
    }),
    localWebsite,
  );

  devTest(
    "re-exports native classes unchanged from the project root for all bundle targets",
    Effect.sync(() => {
      const root = "/fixture/project";
      const native = [
        {
          name: "DashboardAgent",
          kind: "native",
          nativeKind: "durableObject",
          module: "./agent.ts",
          exportName: "Dashboard",
        },
        {
          name: "DynamicWorkflowBinding",
          kind: "native",
          nativeKind: "entrypoint",
          module: "@cloudflare/dynamic-workflows",
          exportName: "DynamicWorkflowBinding",
        },
        {
          name: "AgentModuleWorkflow",
          kind: "native",
          nativeKind: "workflow",
          module: "../workflow.ts",
          exportName: "default",
        },
      ] as const;
      for (const target of [{}, { framework: undefined }, { vitest: true }] as const) {
        const code = makeEffectVirtualEntry(native, stack, { ...target, root })("./worker.ts");
        expect(code).toContain(
          'export { "Dashboard" as "DashboardAgent" } from "/fixture/project/agent.ts";',
        );
        expect(code).toContain(
          'export { "DynamicWorkflowBinding" as "DynamicWorkflowBinding" } from "@cloudflare/dynamic-workflows";',
        );
        expect(code).toContain(
          'export { "default" as "AgentModuleWorkflow" } from "/fixture/workflow.ts";',
        );
        expect(code).not.toContain('DurableObjectBridge("DashboardAgent")');
        expect(code).not.toContain('WorkflowBridgeFn("AgentModuleWorkflow")');
        expect(code).not.toContain('meta, "DynamicWorkflowBinding"');
      }
    }),
    localWebsite,
  );

  devTest(
    "rejects a missing default function and a wrapper that returns a non-class value at evaluation",
    Effect.sync(() => {
      const entryWrapper = "./bad-wrapper.ts";
      const code = makeEffectVirtualEntry([], stack, { entryWrapper })("./worker.ts");
      const evaluate = new Function(
        "entryWrapperModule",
        "entrypoint",
        "WorkerEntrypoint",
        "makeWorkerBridge",
        code.replace(/^import .*;$/gm, "").replace("export default", "return"),
      );
      const evaluateWith = (wrapper: unknown) =>
        evaluate(wrapper, {}, class WorkerEntrypoint {}, (base: unknown) => base);
      expect(() => evaluateWith({})).toThrow("entryWrapper must default-export a function");
      expect(() => evaluateWith({ default: () => ({}) })).toThrow(
        "entryWrapper must return a WorkerEntrypoint class",
      );
    }),
    localWebsite,
  );
});

describe("Website.Vite build output", () => {
  devTest(
    "Vite Effect entry prefers the framework index over an auxiliary entry",
    Effect.gen(function* () {
      const code = yield* buildEffectEntry({
        auxiliary: "virtual:auxiliary",
        index: "virtual:framework",
      });
      expect(code).toContain("framework-index-marker");

      // Both keys resolve to the same entry, so no override is needed.
      yield* buildEffectEntry({
        framework: "virtual:framework",
        alias: "virtual:framework",
      });
    }),
    localWebsite,
  );

  devTest(
    "Vite Effect entry rejects ambiguous framework inputs and accepts an extensionless override",
    Effect.gen(function* () {
      const input = { auxiliary: "virtual:auxiliary", framework: "virtual:framework" };
      const exit = yield* Effect.exit(buildEffectEntry(input));
      expect(Exit.isFailure(exit) && String(Cause.squash(exit.cause))).toContain(
        "Set serverEntry to select the framework handler",
      );
      const code = yield* buildEffectEntry(input, { serverEntry: "src/server" });
      expect(code).toContain("extensionless-server-marker");
    }),
    localWebsite,
  );

  devTest(
    "Vite Effect entry rejects a framework plugin that replaces the Worker input in a post config hook",
    Effect.gen(function* () {
      const exit = yield* Effect.exit(buildEffectEntry("virtual:framework", { post: true }));
      expect(Exit.isFailure(exit) && String(Cause.squash(exit.cause))).toContain(
        "A Vite hook replaced the Worker input",
      );
    }),
    localWebsite,
  );

  devTest(
    "an entry wrapper requires an Effect Worker implementation",
    Effect.gen(function* () {
      const entryWrapper = "./wrapper.ts";
      expect(() => Cloudflare.Website.Vite("ExternalSite", { entryWrapper })).toThrow(
        "entryWrapper requires an Effect Worker implementation",
      );
      const stack = Stack.make({
        name: "ExternalWorker",
        providers: Cloudflare.providers(),
        state: inMemoryState(),
      });
      for (const props of [{ main: "./worker.ts" }, { script: "export default {}" }]) {
        const exit = yield* Effect.exit(
          stack(Cloudflare.Worker("ExternalWorker", { ...props, entryWrapper })).pipe(
            Effect.provideService(Stage, "test"),
          ),
        );
        expect(Exit.isFailure(exit) && String(Cause.squash(exit.cause))).toContain(
          "entryWrapper requires a bundled Effect Worker implementation",
        );
      }
    }),
    localWebsite,
  );

  devTest(
    "Website.Vite rejects script and source alongside an Effect implementation",
    Effect.sync(() => {
      const withScript = { main: import.meta.url, script: "export default {}" };
      const withSource = {
        main: import.meta.url,
        source: { provider: "./source.ts", devMode: "server" as const },
      };
      expect(() =>
        // @ts-expect-error JavaScript callers are checked at construction too.
        Cloudflare.Website.Vite("Script", withScript, Effect.void),
      ).toThrow("cannot combine an Effect implementation with script or source");
      expect(() =>
        // @ts-expect-error The class overload rejects a source descriptor as well.
        Cloudflare.Website.Vite<unknown>()("Source", withSource, Effect.void),
      ).toThrow("cannot combine an Effect implementation with script or source");
    }),
    localWebsite,
  );

  devTest(
    "Vite build child bundles the Effect Worker, Durable Object, and Workflow",
    Effect.gen(function* () {
      const Worker = yield* loadViteEffectWorker;
      // Evaluate the fixture for its real init-time export records, without
      // planning or applying anything against a Cloudflare account.
      const stack = yield* Stack.make({
        name: "ViteEffectBuild",
        providers: Cloudflare.providers(),
        state: inMemoryState(),
      })(Worker).pipe(Effect.provideService(Stage, "test"));
      const props = stack.output.Props;
      const compatibility = { date: "2026-11-01", flags: ["nodejs_compat"] };
      const source = makeSourceContext({
        id: "ViteEffectWorker",
        fqn: "ViteEffectWorker",
        workerName: "vite-effect-worker",
        props,
        compatibility,
        stack,
      });
      const entry = describeViteEffectEntry(
        props.main,
        source.entry,
        source.stack,
        props.vite?.serverEntry,
        props.vite?.entryWrapper,
      );
      if (entry === undefined || props.vite?.rootDir === undefined) {
        return yield* Effect.die(
          new Error("Expected a Vite Effect Worker entry and root directory"),
        );
      }

      const output = yield* viteBuild(
        props.vite.rootDir,
        {},
        { compatibilityDate: compatibility.date, compatibilityFlags: compatibility.flags },
        source.fqn,
        undefined,
        entry,
      );
      const bundle = yield* output.serverBundle;
      expect(output.clientDirectory).toBeDefined();
      if (bundle === undefined) return yield* Effect.die("Expected an Effect Worker bundle");
      const entryFile = bundle.files[0];
      const code = moduleCode(entryFile);
      expect(code).toMatch(/export \{[^}]*\bReceipt\b[^}]*\}/);
      expect(code).toMatch(/export \{[^}]*\bNativeEngine\b[^}]*\}/);
      expect(code).toMatch(/export \{[^}]*\bViteApi\b[^}]*\}/);
      expect(code).toContain('"vite-alias"');
      expect(code).toMatch(/export \{[^}]*\bNativeViteApi\b[^}]*\}/);
      expect(code).toContain("x-entry-wrapper");
      const marker = "vite-effect-tanstack:framework-evaluations";
      const framework = bundle.files.find(
        (file) =>
          file.path !== entryFile.path &&
          /\.[m]?js$/.test(file.path) &&
          moduleCode(file).includes(marker),
      );
      expect(framework).toBeDefined();
      const specifier = `./${pathe.relative(pathe.dirname(entryFile.path), framework!.path)}`;
      expect(code).toContain(`import("${specifier}")`);
      expect(code).not.toContain(`from "${specifier}"`);
      const modules = new Map(
        bundle.files.filter((file) => !file.path.endsWith(".map")).map((file) => [file.path, file]),
      );
      const scanner = new Bun.Transpiler();
      const reachable = new Set<string>();
      const visit = (file: BundleFile) => {
        if (reachable.has(file.path)) return;
        reachable.add(file.path);
        for (const { path } of scanner.scanImports(moduleCode(file))) {
          const dependency = modules.get(
            pathe.normalize(pathe.join(pathe.dirname(file.path), path)),
          );
          if (dependency) visit(dependency);
        }
      };
      visit(entryFile);
      expect(reachable).toEqual(new Set(modules.keys()));
      for (const file of bundle.files.filter((file) => file.path.endsWith(".map"))) {
        expect(reachable.has(file.path.slice(0, -4))).toBe(true);
      }
      const sources = Array.from(modules.values(), moduleCode).join("\n");
      expect(sources).not.toContain("rolldown-binding");
      expect(sources).not.toContain("detachQueueConsumersOfScript");
      const workflow = { workflowName: "ViteEffectGreet", className: "NativeEngine" };
      yield* exerciseLazyFramework(
        yield* serveBundle(bundle, compatibility, {
          workflows: [workflow],
          durableObjectNamespaces: [{ className: "Receipt", sql: true }],
          bindings: [
            WorkflowBinding.local({ binding: workflow.className, ...workflow }),
            DurableObjectBinding.local({ binding: "Receipt", className: "Receipt" }),
          ],
        }),
      );
    }),
    { tags: ["provider:cloudflare", "provider:cloudflare:website", "local"], timeout: 90_000 },
  );

  devTest(
    "Vite Effect Worker without a framework serves ASSETS or a 404",
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      yield* fs.makeDirectory(tempRoot, { recursive: true });
      const rootDir = yield* fs.makeTempDirectoryScoped({ directory: tempRoot });
      const mainPath = pathe.join(rootDir, "worker.ts");
      yield* fs.writeFileString(pathe.join(rootDir, "package.json"), '{"type":"module"}');
      yield* fs.writeFileString(
        mainPath,
        `
        import * as Cloudflare from "@alchemy.run/cloudflare";
        import * as Effect from "effect/Effect";
        export default Cloudflare.Website.Vite(
          "Fallback", { main: import.meta.url }, Effect.succeed({})
        );
      `,
      );
      const compatibility = { date: "2026-11-01", flags: ["nodejs_compat"] };
      const output = yield* viteBuild(
        rootDir,
        {},
        {
          compatibilityDate: compatibility.date,
          compatibilityFlags: compatibility.flags,
        },
        "Fallback",
        undefined,
        {
          mainPath,
          stack: { name: "Fallback", stage: "test" },
          exports: [],
        },
      );
      const bundle = yield* output.serverBundle;
      if (!bundle) return yield* Effect.die("Expected an Effect Worker bundle");
      yield* Effect.scoped(
        Effect.gen(function* () {
          const url = yield* serveBundle(bundle, compatibility);
          yield* expectText(new URL("/missing", url).href, "Not Found", 404);
        }),
      );
      const directory = pathe.join(rootDir, "assets");
      yield* fs.makeDirectory(directory);
      yield* fs.writeFileString(pathe.join(directory, "asset.txt"), "asset fallback");
      const url = yield* serveBundle(bundle, compatibility, {
        assets: { directory, runWorkerFirst: true },
        bindings: [AssetsBinding.local("ASSETS")],
      });
      yield* expectText(new URL("/asset.txt", url).href, "asset fallback");
    }),
    localWebsite,
  );

  devTest(
    "Vite collects the React Router RSC entry and its dynamically imported SSR environment",
    Effect.gen(function* () {
      const rootDir = yield* cloneFixture(reactRouterRscFixtureDir, {
        prefix: "alchemy-vite-build-rsc-",
        tempRoot,
        entries: ["app", "package.json", "react-router-vite", "tsconfig.json", "vite.config.ts"],
      });
      const compatibility = { date: "2026-11-01", flags: ["nodejs_compat"] };
      const output = yield* viteBuild(
        rootDir,
        {},
        {
          compatibilityDate: compatibility.date,
          compatibilityFlags: compatibility.flags,
          viteEnvironments: { entry: "rsc", children: ["ssr"] },
        },
        "ViteRscBuild",
      );
      const bundle = yield* output.serverBundle;
      if (!bundle) return yield* Effect.die("Expected a React Router RSC Worker bundle");
      expect(bundle.files.some((file) => file.path.startsWith("dist/ssr/"))).toBe(true);
      expect(bundle.files.some((file) => file.path.startsWith("dist/client/"))).toBe(false);
      const url = yield* serveBundle(bundle, compatibility);
      yield* expectResponse(new URL("/", url).href, (response) =>
        response.status === 200 && response.body.includes("React Router Vite")
          ? undefined
          : `${response.status} ${response.body.slice(0, 300)}`,
      );
      yield* expectResponse(new URL("/worker-render", url).href, (response) =>
        response.status === 200 && response.body.includes("Worker render via the ssr environment.")
          ? undefined
          : `${response.status} ${response.body.slice(0, 300)}`,
      );
    }),
    { ...localWebsite, timeout: 90_000 },
  );

  for (const mode of ["live", "dev"] as const satisfies ReadonlyArray<Mode>) {
    // `explicit-resource-management`: workerd runs `using` natively, so the
    // Worker build keeps it and the Worker disposes in reverse order.
    (mode === "live" ? test : devTest).provider(
      `Vite build: keeps using declarations in the Worker${mode === "dev" ? " (dev)" : ""}`,
      (stack) =>
        Effect.gen(function* () {
          yield* stack.destroy();
          const rootDir = yield* cloneFixture(explicitResourceManagementFixtureDir, {
            prefix: "alchemy-vite-explicit-resource-management-",
            tempRoot,
            entries: ["package.json", "vite.config.ts", "index.html", "src", "worker"],
          });
          const site = yield* stack.deploy(
            Cloudflare.Website.Vite(`ViteExplicitResourceManagement${mode}`, {
              rootDir,
              main: "./worker/index.ts",
              workersDev: true,
              compatibility: { date: "2024-12-30" },
              memo: { include: ["**/*"] },
              ...(mode === "dev" ? { dev: { port: 0 } } : {}),
            }),
          );
          const url = site.url!.replace(/\/$/, "");
          yield* expectText(`${url}/api`, `["socket","session"]`);
          if (mode === "live") {
            const output = yield* readWorkerOutput(rootDir);
            expect(output).toMatch(/\bawait using [\w$]+ =/);
            expect(output).toMatch(/\busing [\w$]+ =/);
            expect(output).not.toMatch(/__using|_usingCtx/);
            const { accountId } = yield* yield* CloudflareEnvironment;
            yield* stack.destroy();
            yield* waitForWorkerToBeDeleted(site.workerName, accountId);
          }
        }).pipe(Effect.ensuring(stack.destroy().pipe(Effect.ignore)), logLevel),
      {
        tags: ["provider:cloudflare:worker", mode === "dev" ? "local" : "live"],
        timeout: 300_000,
      },
    );

    // `prerendering`: a build plugin renders a page through Vite's preview
    // server, where the Worker reaches another Worker over a service
    // binding, into the static assets (build only; dev serves the Worker).
    (mode === "live" ? test : devTest).provider(
      `Vite build: prerenders a page through the preview server${mode === "dev" ? " (dev)" : ""}`,
      (stack) =>
        Effect.gen(function* () {
          yield* stack.destroy();
          const rootDir = yield* cloneFixture(prerenderingFixtureDir, {
            prefix: "alchemy-vite-prerendering-",
            tempRoot,
            entries: ["package.json", "vite.config.ts", "src"],
          });
          const site = yield* stack.deploy(
            Effect.gen(function* () {
              const auxiliary = yield* Cloudflare.Worker(`VitePrerenderingAuxiliary${mode}`, {
                main: pathe.join(rootDir, "src/auxiliary.ts"),
                compatibility: { date: "2024-12-30" },
                ...(mode === "dev" ? { dev: { port: 0 } } : {}),
              });
              return yield* Cloudflare.Website.Vite(`VitePrerendering${mode}`, {
                rootDir,
                main: "./src/index.ts",
                workersDev: true,
                compatibility: { date: "2024-12-30" },
                memo: { include: ["**/*"] },
                env: { AUXILIARY_WORKER: auxiliary },
                ...(mode === "dev" ? { dev: { port: 0 } } : {}),
              });
            }),
          );
          const url = site.url!.replace(/\/$/, "");
          yield* expectText(`${url}/hello`, "Hello world");
          if (mode === "live") {
            yield* expectResponse(`${url}/prerendered`, (res) =>
              res.status === 200 &&
              res.body.includes("<h1>Pre-rendered HTML from auxiliary Worker</h1>")
                ? undefined
                : `${res.status} ${res.body.slice(0, 300)}`,
            );
            const output = yield* readWorkerOutput(rootDir);
            expect(output).toMatch(/\busing [\w$]+ =/);
            expect(output).not.toMatch(/__using|_usingCtx/);
            const { accountId } = yield* yield* CloudflareEnvironment;
            yield* expectWorkerExists(site.workerName, accountId);
            yield* stack.destroy();
            yield* waitForWorkerToBeDeleted(site.workerName, accountId);
          }
        }).pipe(Effect.ensuring(stack.destroy().pipe(Effect.ignore)), logLevel),
      {
        tags: ["provider:cloudflare:worker", mode === "dev" ? "local" : "live"],
        timeout: 300_000,
      },
    );
  }
});
