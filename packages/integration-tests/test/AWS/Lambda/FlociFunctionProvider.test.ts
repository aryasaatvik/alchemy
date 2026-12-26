import { createHash } from "node:crypto";
import { fileURLToPath } from "node:url";
import { FlociFunctionProvider } from "@alchemy.run/aws/Lambda/FlociFunctionProvider";
import { Function, type FunctionProps } from "@alchemy.run/aws/Lambda/Function";
import { buildInputs, writeBuildRecord } from "@alchemy.run/aws/Lambda/FunctionBuildRecord";
import { makeFunctionBundler } from "@alchemy.run/aws/Lambda/FunctionBundle";
import { DockerLive } from "@alchemy.run/docker/Docker";
import { expect, it } from "@alchemy.run/test";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { AlchemyContext } from "alchemy/AlchemyContext";
import { ArtifactStore, createArtifactStore } from "alchemy/Artifacts";
import * as Bundle from "alchemy/Bundle/Bundle";
import { canonicalHash } from "alchemy/Local/LocalProvider";
import * as ProviderSessionConfig from "alchemy/Local/ProviderSessionConfig";
import * as Output from "alchemy/Output";
import { Provider } from "alchemy/Provider";
import { ResourceContext } from "alchemy/ResourceContext";
import { Stack } from "alchemy/Stack";
import { unzipFiles } from "alchemy/Util/zip";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import { ChildProcessSpawner } from "effect/process/ChildProcessSpawner";
import * as Schedule from "effect/Schedule";
import * as Stream from "effect/Stream";

const getFunction = "GET /2015-03-31/functions/fn";
const session = { note: () => Effect.void };

/**
 * Just enough of the emulator to tell a resume from a full reconcile: a full
 * one reaches IAM, which refuses it.
 */
const makeEmulator = (aliases: Record<string, string> = {}) => {
  const requests: string[] = [];
  const state = {
    /** `CodeSha256` by version; `undefined` means the function is gone. */
    code: { $LATEST: "deployed" } as Record<string, string | undefined>,
    /** `Description` by version, for those published with one. */
    descriptions: {} as Record<string, string | undefined>,
    /** Versions with a running durable execution. */
    running: new Set<string>(),
    aliases,
    requests,
  };
  const missing = () =>
    Response.json(
      { __type: "ResourceNotFoundException", message: "gone" },
      { status: 404, headers: { "x-amzn-errortype": "ResourceNotFoundException" } },
    );
  const fetch = (async (input, init) => {
    const request = new Request(input, init);
    const url = new URL(request.url);
    expect(url.hostname).toBe("localhost");
    if (url.pathname.startsWith("/_floci/")) return new Response("");
    const path = url.pathname.replace("/2015-03-31/functions/fn", "");
    requests.push(`${request.method} ${url.pathname}`);
    if (request.method === "PUT" && path === "/code") {
      const body = (await request.json()) as { ZipFile?: string };
      state.code.$LATEST =
        body.ZipFile === undefined
          ? "from-s3"
          : createHash("sha256").update(Buffer.from(body.ZipFile, "base64")).digest("base64");
      return Response.json({ CodeSha256: state.code.$LATEST });
    }
    if (request.method === "GET" && path === "/versions") {
      return Response.json({
        Versions: Object.keys(state.code).map((Version) => ({
          Version,
          Description: state.descriptions[Version],
        })),
      });
    }
    if (url.pathname.endsWith("/functions/fn/durable-executions")) {
      expect(url.searchParams.getAll("Statuses")).toEqual(["RUNNING"]);
      const running = state.running.has(url.searchParams.get("Qualifier")!);
      return Response.json({ DurableExecutions: running ? [{ Status: "RUNNING" }] : [] });
    }
    if (request.method === "DELETE" && path === "") {
      delete state.code[url.searchParams.get("Qualifier")!];
      return new Response(null, { status: 204 });
    }
    if (path === "/versions") {
      const { CodeSha256, Description } = (await request.json()) as {
        CodeSha256?: string;
        Description?: string;
      };
      expect(CodeSha256).toBe(state.code.$LATEST);
      const numbers = Object.keys(state.code).filter((version) => version !== "$LATEST");
      const Version = String(Math.max(0, ...numbers.map(Number)) + 1);
      state.code[Version] = state.code.$LATEST;
      state.descriptions[Version] = Description;
      return Response.json({ Version, CodeSha256 });
    }
    if (path === "/aliases") {
      return Response.json({
        Aliases: Object.entries(aliases).map(([Name, FunctionVersion]) => ({
          Name,
          FunctionVersion,
        })),
      });
    }
    if (request.method === "PUT" && path.startsWith("/aliases/")) {
      const { FunctionVersion } = (await request.json()) as { FunctionVersion: string };
      aliases[path.slice("/aliases/".length)] = FunctionVersion;
      return Response.json({ FunctionVersion });
    }
    if (path === "/configuration") {
      const qualifier = url.searchParams.get("Qualifier") ?? "$LATEST";
      return Response.json({ CodeSha256: state.code[aliases[qualifier] ?? qualifier] });
    }
    // The full reconcile starts with IAM GetRole. Stop it at that boundary.
    if (request.method === "POST") {
      return new Response(
        "<ErrorResponse><Error><Code>AccessDenied</Code><Message>IAM probe</Message></Error></ErrorResponse>",
        { status: 403 },
      );
    }
    if (url.pathname === "/") {
      return new Response(
        "<ListAllMyBucketsResult><Buckets><Bucket><Name>assets</Name></Bucket></Buckets></ListAllMyBucketsResult>",
      );
    }
    if (url.searchParams.has("tagging")) {
      return new Response(
        "<Tagging><TagSet><Tag><Key>alchemy::assets-bucket</Key><Value>true</Value></Tag></TagSet></Tagging>",
      );
    }
    if (request.method === "PUT") return new Response("");
    return state.code.$LATEST === undefined
      ? missing()
      : Response.json({ Configuration: { FunctionName: "fn", CodeSha256: state.code.$LATEST } });
  }) as typeof globalThis.fetch;
  return Object.assign(state, { fetch });
};
type Emulator = ReturnType<typeof makeEmulator>;

const eventually = (condition: () => boolean) =>
  Effect.sync(condition).pipe(
    Effect.repeat({ until: (met) => met, schedule: Schedule.spaced("20 millis") }),
    Effect.timeout("10 seconds"),
  );

const stackServices = (dir: string) =>
  Layer.mergeAll(
    Layer.succeed(Stack, { name: "test", stage: "dev", resources: {}, bindings: {}, actions: {} }),
    Layer.succeed(AlchemyContext, { dotAlchemy: dir, dev: true, adopt: false }),
    // As in a deploy: the build writes to the resource's own directory.
    Layer.succeed(ResourceContext, {
      logicalId: "Fn",
      fqn: "Fn",
      instanceId: "instance",
      type: Function.Type,
    }),
  );

/** One `alchemy dev` session: its own provider, sharing only disk and emulator. */
const inSession =
  (
    dir: string,
    emulator: Emulator,
    placement: Record<string, string> = { API_URL: "http://127.0.0.1:1" },
  ) =>
  <A, E>(run: (provider: any) => Effect.Effect<A, E, any>) =>
    Effect.gen(function* () {
      return yield* run(yield* Provider<Function>(Function.Type));
    }).pipe(
      Effect.provide(
        FlociFunctionProvider().pipe(
          Layer.provide(
            Layer.mergeAll(
              stackServices(dir),
              Layer.sync(ArtifactStore, createArtifactStore),
              ProviderSessionConfig.layer("AWS", {
                local: { lambda: { environment: placement } },
              }),
              FetchHttpClient.layer,
              Layer.succeed(FetchHttpClient.Fetch, emulator.fetch),
              ConfigProvider.layer(ConfigProvider.fromUnknown({ ALCHEMY_FLOCI_EXTERNAL: "1" })),
              DockerLive,
            ),
          ),
        ),
      ),
      Effect.scoped,
    );

/** A project whose function was deployed, and whose watcher recorded it. */
const makeDeployed = Effect.fn(function* (
  emulator: Emulator,
  bundle = true,
  bindings: ReadonlyArray<{ sid: string; data: unknown }> = [],
) {
  const fs = yield* FileSystem.FileSystem;
  const dir = yield* fs.realPath(yield* fs.makeTempDirectoryScoped());
  const src = `${dir}/src`;
  yield* fs.makeDirectory(src);
  const main = `${src}/index.ts`;
  const helper = `${src}/helper.ts`;
  yield* fs.writeFileString(`${dir}/package.json`, `{"name":"fixture","type":"module"}`);
  // A constant shared across modules: `build` and `watch` must inline it alike.
  yield* fs.writeFileString(helper, `export const value = "one"; export const unused = 1;`);
  yield* fs.writeFileString(
    main,
    `import { value } from "./helper.ts"; export const handler = () => value;`,
  );
  const news = { main, functionName: "fn", isExternal: true, bundle } as FunctionProps;
  const bundler = yield* makeFunctionBundler;
  const result = yield* bundler
    .bundleCode("Fn", news as any)
    .pipe(Effect.provide(stackServices(dir)));
  const sha = createHash("sha256")
    .update((yield* result.buildArchive).archive)
    .digest("base64");
  emulator.code.$LATEST = sha;
  for (const version of Object.values(emulator.aliases)) emulator.code[version] = sha;
  const input = {
    id: "Fn",
    fqn: "Fn",
    instanceId: "instance",
    news,
    olds: news,
    output: {
      functionName: "fn",
      functionArn: "arn",
      qualifiedArn: "arn",
      functionUrl: undefined,
      roleName: "role",
      roleArn: "roleArn",
      code: { hash: result.identityHash },
      codeSha256: sha,
    } as Function["Attributes"],
    oldBindings: [] as any[],
    newBindings: [] as any[],
  };
  const recordFile = `${dir}/floci/functions/fn.json`;
  // The first session ends with the watcher's record of what it serves. The
  // live reconcile needs a real emulator, so write what its watcher would.
  const plan = yield* bundler.resolveBundlePlan(news as any);
  const built = yield* Bundle.watch(plan.inputOptions, plan.outputOptions, plan.extra).pipe(
    Stream.filter((event) => event._tag === "Success"),
    Stream.runHead,
    Effect.map(Option.getOrThrow),
    Effect.provide(stackServices(dir)),
  );
  yield* writeBuildRecord(dir, "fn", {
    version: 1,
    code: result.identityHash,
    codeSha256: sha,
    placement: yield* canonicalHash({ environment: { API_URL: "http://127.0.0.1:1" } }),
    applied: yield* canonicalHash({ news: { ...news, layers: [] }, bindings }),
    files: bundle ? buildInputs(built.build)! : {},
  });
  return { fs, dir, main, helper, input, recordFile };
});
type Input = Effect.Success<ReturnType<typeof makeDeployed>>["input"];

/** Plans and applies `input`, reporting whether it resumed. */
const apply = Effect.fn(function* (provider: any, emulator: Emulator, input: Input, plan = input) {
  emulator.requests.length = 0;
  expect(yield* provider.diff(plan)).toMatchObject({ action: "update" });
  expect(emulator.requests).toEqual([]);
  const exit = yield* Effect.exit(
    provider.reconcile({ ...input, bindings: input.newBindings, session }),
  );
  return exit._tag === "Success"
    ? { resumed: exit.value as Function["Attributes"] }
    : { reconciled: emulator.requests.includes("POST /") };
});
const reconciled = { reconciled: true };

it.live(
  "floci resumes an unchanged Lambda without redeploying it",
  () =>
    Effect.gen(function* () {
      const emulator = makeEmulator();
      const { dir, input, recordFile, fs } = yield* makeDeployed(emulator);
      yield* inSession(
        dir,
        emulator,
      )((provider) =>
        Effect.gen(function* () {
          const before = yield* fs.stat(recordFile);
          expect(yield* apply(provider, emulator, input)).toEqual({ resumed: input.output });
          expect(emulator.requests).toEqual([getFunction, `${getFunction}/aliases`]);
          expect(yield* provider.diff(input)).toEqual({ action: "noop" });
          // The watcher's own first build is the deployed bundle, so it only
          // renews the record.
          yield* fs.stat(recordFile).pipe(
            Effect.repeat({
              until: (now) => String(now.ino) !== String(before.ino),
              schedule: Schedule.spaced("20 millis"),
              times: 250,
            }),
          );
          expect(emulator.requests.filter((r) => r.startsWith("PUT"))).toEqual([]);
        }),
      );
      // The renewed record serves the next session.
      yield* inSession(
        dir,
        emulator,
      )((provider) =>
        Effect.gen(function* () {
          expect(yield* apply(provider, emulator, input)).toEqual({ resumed: input.output });
          // Recreated under this name, it is a different function.
          yield* Effect.exit(provider.delete({ ...input, session }));
          expect(yield* fs.exists(recordFile)).toBe(false);
        }),
      );
    }).pipe(Effect.provide(NodeServices.layer)),
  { tags: ["unit", "local"] },
);

it.live(
  "a build is not recorded once a file it read has changed or gone",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const dir = yield* fs.realPath(yield* fs.makeTempDirectoryScoped());
      const modules = [`${dir}/index.ts`, `${dir}/schema.sql?raw`];
      yield* fs.writeFileString(`${dir}/index.ts`, "one");
      yield* fs.writeFileString(`${dir}/schema.sql`, "one");
      yield* Effect.sleep("5 millis");
      const build = { startedAt: Date.now(), modules };
      yield* Effect.sleep("5 millis");
      expect(buildInputs(build)).toMatchObject({
        [`${dir}/index.ts`]: expect.any(String),
        [`${dir}/schema.sql`]: expect.any(String),
        [`${dir}/package.json`]: null,
      });
      yield* fs.writeFileString(`${dir}/schema.sql`, "two");
      expect(buildInputs(build)).toBeUndefined();
      yield* fs.remove(`${dir}/schema.sql`);
      expect(buildInputs({ ...build, startedAt: Date.now() + 1000 })).toBeUndefined();
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  { tags: ["unit", "local"] },
);

it.live(
  "floci resumes a Lambda whose props only resolve while applying",
  () =>
    Effect.gen(function* () {
      const emulator = makeEmulator();
      const { dir, input } = yield* makeDeployed(emulator);
      const pending = { ...input, news: { ...input.news, role: Output.literal("later") } } as any;
      yield* inSession(
        dir,
        emulator,
      )((provider) =>
        Effect.gen(function* () {
          expect(yield* provider.diff(pending)).toBeUndefined();
          emulator.requests.length = 0;
          const run = provider.reconcile({ ...input, bindings: [], session });
          expect(yield* run).toEqual(input.output);
          // A reload in the same session plans the same update again.
          yield* provider.diff(pending);
          emulator.requests.length = 0;
          expect(yield* run).toEqual(input.output);
          expect(emulator.requests.filter((r) => r === "POST /")).toEqual([]);
        }),
      );
    }).pipe(Effect.provide(NodeServices.layer)),
  { tags: ["unit", "local"] },
);

it.live(
  "floci reconciles a Lambda in full when anything it was built or placed from changed",
  () =>
    Effect.gen(function* () {
      type Deployed = Effect.Success<ReturnType<typeof makeDeployed>>;
      const bindings = [{ sid: "env", data: { env: { KEY: "value" } } }];
      const cases: Record<
        string,
        (
          deployed: Deployed,
          emulator: Emulator,
        ) =>
          | { input?: Input; plan?: any; placement?: Record<string, string> }
          | Effect.Effect<unknown, any>
      > = {
        "an offline edit": ({ fs, main }) =>
          fs.writeFileString(main, `export const handler = () => "two";`),
        "an offline edit to an import": ({ fs, helper }) =>
          fs.writeFileString(helper, `export const value = "two";`),
        "a removed import": ({ fs, helper }) => fs.remove(helper),
        "a changed manifest": ({ fs, dir }) =>
          fs.writeFileString(`${dir}/package.json`, `{"name":"fixture","sideEffects":false}`),
        "a new tsconfig": ({ fs, dir }) => fs.writeFileString(`${dir}/src/tsconfig.json`, "{}"),
        "no record": ({ fs, recordFile }) => fs.remove(recordFile),
        "a damaged record": ({ fs, recordFile }) => fs.writeFileString(recordFile, "{"),
        "different endpoints": () => ({ placement: { API_URL: "http://127.0.0.1:2" } }),
        "replaced code": (_, emulator) =>
          Effect.sync(() => {
            emulator.code.$LATEST = "drifted";
          }),
        "a missing function": (_, emulator) =>
          Effect.sync(() => {
            emulator.code.$LATEST = undefined;
          }),
        "a changed prop": ({ input }) => ({
          input: { ...input, news: { ...input.news, memorySize: 512 } as FunctionProps },
        }),
        "a changed binding": ({ input }) => ({ input: { ...input, newBindings: bindings } }),
        "a removed binding": () => ({}),
        "a forced plan": ({ input }) => ({ plan: { ...input, force: true } }),
        "a container image": ({ input }) => {
          const image = {
            functionName: "fn",
            architecture: "x86_64" as const,
            image: { uri: "123456789012.dkr.ecr.us-east-1.amazonaws.com/repo:latest" },
          };
          return { input: { ...input, news: image, olds: image } };
        },
      };
      for (const [name, change] of Object.entries(cases)) {
        const emulator = makeEmulator();
        const deployed = yield* makeDeployed(
          emulator,
          true,
          name === "a removed binding" ? bindings : [],
        );
        const changed = change(deployed, emulator);
        const {
          input = deployed.input,
          plan = input,
          placement,
        } = Effect.isEffect(changed) ? (yield* changed, {} as any) : changed;
        const outcome = yield* inSession(
          deployed.dir,
          emulator,
          placement,
        )((provider) =>
          Effect.gen(function* () {
            const first = yield* apply(provider, emulator, input, plan);
            // The interrupted reconcile must not leave a resumable record.
            const kept = yield* deployed.fs.exists(deployed.recordFile);
            return { ...first, kept: kept && name !== "a container image" };
          }),
        );
        expect({ name, ...outcome }).toEqual({ name, ...reconciled, kept: false });
      }
    }).pipe(Effect.provide(NodeServices.layer)),
  { tags: ["unit", "local"], timeout: 60_000 },
);

it.live(
  "floci reconciles again after a failed update, whatever the plan compares it with",
  () =>
    Effect.gen(function* () {
      const env = [{ sid: "env", data: { env: { KEY: "value" } } }];
      // The state of a failed update keeps the props from before it, next to
      // the bindings it was trying to apply.
      const updates: Record<string, (input: Input) => { failed: Input; retried: Input }> = {
        "a reverted prop": (input) => ({
          failed: { ...input, news: { ...input.news, memorySize: 512 } as FunctionProps },
          retried: input,
        }),
        "a retried binding": (input) => ({
          failed: { ...input, newBindings: env },
          retried: { ...input, oldBindings: env, newBindings: env },
        }),
      };
      for (const [name, inputs] of Object.entries(updates)) {
        const emulator = makeEmulator();
        const { dir, input } = yield* makeDeployed(emulator);
        const { failed, retried } = inputs(input);
        yield* inSession(
          dir,
          emulator,
        )((provider) =>
          Effect.gen(function* () {
            expect({ name, ...(yield* apply(provider, emulator, input)) }).toHaveProperty(
              "resumed",
            );
            // The resumed watcher checks the aliases first; `apply` counts requests.
            yield* eventually(() => emulator.requests.some((r) => r.endsWith("/aliases")));
            // The fake engine has no IAM, so every full reconcile fails.
            for (const next of [failed, retried]) {
              expect({ name, ...(yield* apply(provider, emulator, next)) }).toEqual({
                name,
                ...reconciled,
              });
            }
          }),
        );
        // Nor does the next session take the failed update for a finished one.
        yield* inSession(
          dir,
          emulator,
        )((provider) =>
          Effect.gen(function* () {
            expect({ name, ...(yield* apply(provider, emulator, retried)) }).toEqual({
              name,
              ...reconciled,
            });
          }),
        );
      }
    }).pipe(Effect.provide(NodeServices.layer)),
  { tags: ["unit", "local"], timeout: 60_000 },
);

it.live(
  "floci resumes a prebuilt directory only while its files are the deployed ones",
  () =>
    Effect.gen(function* () {
      const emulator = makeEmulator();
      const { dir, input, fs, helper } = yield* makeDeployed(emulator, false);
      const session = inSession(dir, emulator);
      yield* session((provider) =>
        Effect.gen(function* () {
          expect(yield* apply(provider, emulator, input)).toEqual({ resumed: input.output });
        }),
      );
      yield* fs.writeFileString(helper, `export const value = "two";`);
      yield* session((provider) =>
        Effect.gen(function* () {
          expect(yield* apply(provider, emulator, input)).toEqual(reconciled);
        }),
      );
    }).pipe(Effect.provide(NodeServices.layer)),
  { tags: ["unit", "local"] },
);

it.live(
  "a hot swap moves the function's aliases to the new code, and the next session keeps it",
  () =>
    Effect.gen(function* () {
      const emulator = makeEmulator({ live: "1" });
      const { dir, input, fs, main } = yield* makeDeployed(emulator);
      const deployedSha = emulator.code.$LATEST;
      const session = inSession(dir, emulator);
      const edit = (value: string) =>
        fs.writeFileString(main, `export const handler = () => ${JSON.stringify(value)};`);
      const servedByAlias = () => emulator.code[emulator.aliases.live!];
      const record = fs.readFileString(`${dir}/floci/functions/fn.json`).pipe(
        Effect.map((text) => JSON.parse(text) as { codeSha256: string }),
        Effect.repeat({
          until: (saved) => saved.codeSha256 === emulator.code.$LATEST,
          schedule: Schedule.spaced("20 millis"),
          times: 250,
        }),
      );
      yield* session((provider) =>
        Effect.gen(function* () {
          yield* apply(provider, emulator, input);
          yield* Effect.sleep("1 second");
          yield* edit("two");
          yield* eventually(
            () => servedByAlias() !== deployedSha && servedByAlias() === emulator.code.$LATEST,
          );
          // The version that durable executions started on still exists.
          expect(emulator.code["1"]).toBe(deployedSha);
          yield* record;
          // The engine points the alias at the version it published before the swap.
          emulator.aliases.live = "1";
          yield* eventually(() => servedByAlias() === emulator.code.$LATEST);
        }),
      );
      // State still holds the first deploy; the resumed attributes are the served ones.
      const swappedSha = emulator.code.$LATEST;
      yield* session((provider) =>
        Effect.gen(function* () {
          const { resumed } = (yield* apply(provider, emulator, input)) as {
            resumed: Function["Attributes"];
          };
          expect(resumed.codeSha256).toBe(swappedSha);
          expect(resumed.code.hash).not.toBe(input.output.code.hash);
        }),
      );
      // A session killed after replacing `$LATEST`, before moving the alias,
      // leaves the alias behind code that otherwise matches the record.
      emulator.code[emulator.aliases.live!] = "stale";
      yield* session((provider) =>
        Effect.gen(function* () {
          expect(yield* apply(provider, emulator, input)).toHaveProperty("resumed");
          // Resuming counts as ready, so the alias may not still be behind.
          expect(servedByAlias()).toBe(swappedSha);
        }),
      );
      // Old swaps are dropped, and versions the stack declared are not.
      const swapped = emulator.aliases.live!;
      for (let version = 10; version < 25; version++) {
        emulator.code[version] = "older swap";
        emulator.descriptions[version] = emulator.descriptions[swapped];
      }
      emulator.running.add("12");
      yield* session((provider) =>
        Effect.gen(function* () {
          yield* apply(provider, emulator, input);
          yield* Effect.sleep("1 second");
          yield* edit("three");
          yield* eventually(() => emulator.code["15"] === undefined);
          expect(
            Object.keys(emulator.code)
              .map(Number)
              .filter((version) => version >= 10),
          ).toEqual([12, ...Array.from({ length: 10 }, (_, index) => 16 + index)]);
          expect(emulator.code["1"]).toBeDefined();
          expect(emulator.aliases.live).toBe("25");
        }),
      );
    }).pipe(Effect.provide(NodeServices.layer)),
  { tags: ["unit", "local"], timeout: 60_000 },
);

it.live(
  "a dev watcher's bundler installs build.install packages once across code edits",
  () =>
    Effect.gen(function* () {
      // Two builds with the same install inputs, like two hot swaps of one
      // watcher: only the bundle changes, so the second build must not run npm (#3566).
      let npmRuns = 0;
      const spawner = yield* ChildProcessSpawner;
      const counting = ChildProcessSpawner.of({
        ...spawner,
        spawn: (command) => {
          if (command._tag === "StandardCommand" && command.command === "npm") npmRuns++;
          return spawner.spawn(command);
        },
      });
      const { bundleCode } = yield* makeFunctionBundler;
      const build = Effect.fn(
        function* (file: string) {
          const { identityHash, buildArchive } = yield* bundleCode("Fn", {
            main: fileURLToPath(new URL(file, import.meta.url)),
            handler: "handler",
            isExternal: true,
            build: { install: ["uuid"] },
          });
          const files = yield* unzipFiles((yield* buildArchive).archive);
          expect(files["node_modules/uuid/package.json"]).toBeDefined();
          return identityHash;
        },
        Effect.provideService(ChildProcessSpawner, counting),
      );
      const first = yield* build("./external-package-handler.ts");
      const installRuns = npmRuns;
      expect(installRuns).toBeGreaterThan(0);
      const second = yield* build("./async-handler.ts");
      expect(second).not.toBe(first);
      expect(npmRuns).toBe(installRuns);
    }).pipe(Effect.provide(NodeServices.layer)),
  { tags: ["local"], timeout: 120_000 },
);
