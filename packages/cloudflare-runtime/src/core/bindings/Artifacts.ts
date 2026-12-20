import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { URL } from "node:url";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Scope from "effect/Scope";
import * as ScopedCache from "effect/ScopedCache";
import type { ArtifactsController, PluginServicesOptions } from "miniflare";
import * as Storage from "../globals/Storage.ts";
import { DEFAULT_COMPATIBILITY_DATE } from "../internal/constants.ts";
import * as Plugin from "../Plugin.ts";
import type { BindingHook } from "../PluginContext.ts";
import { makeRemoteBinding } from "../remote-bindings/RemoteBindings.ts";
import { ConfigError } from "../RuntimeError.shared.ts";
import type * as Config from "../workerd/Config.ts";
import * as Workerd from "../workerd/Workerd.ts";

export const remote = (binding: string, namespace: string) =>
  makeRemoteBinding({ name: binding, type: "artifacts", namespace }, (service) => ({
    name: binding,
    service,
  }));

export class Artifacts extends Plugin.Service<
  Artifacts,
  {
    bind: (binding: string, namespace: string) => Effect.Effect<Config.Worker_Binding, ConfigError>;
  }
>()("cloudflare-runtime/plugin/Artifacts") {}

/** Serve the namespace from local storage and return loopback Git remotes. */
export const local = (binding: string, namespace: string): BindingHook<Artifacts> =>
  Plugin.use(Artifacts, (plugin) => plugin.api.bind(binding, namespace));

const failure = (cause: unknown) =>
  ConfigError.make({
    subtag: "Artifacts",
    message: `Cannot start local Artifacts: ${cause instanceof Error ? cause.message : String(cause)}`,
    cause,
  });

// Keep Miniflare and its Git backend off the startup path for other bindings.
const configure = async (namespace: string, directory: string, controller: ArtifactsController) => {
  const {
    ARTIFACTS_PLUGIN: plugin,
    WorkerOptionsSchema,
    InstanceOptionsSchema,
  } = await import("miniflare");
  const options = WorkerOptionsSchema.parse({
    config: {
      name: "artifacts",
      compatibilityDate: DEFAULT_COMPATIBILITY_DATE,
      env: { REPOS: { type: "artifacts", namespace } },
    },
  });
  const sharedOptions = InstanceOptionsSchema.parse({ resourcePersistencePath: directory });
  // getBindings validates the namespace before getServices opens its directory.
  const binding = (await plugin.getBindings(options, sharedOptions, 0))?.[0];
  const extensions = await plugin.getExtensions?.({ options: [options] });
  if (!binding || !("wrapped" in binding) || !binding.wrapped?.moduleName || !extensions?.length)
    throw new Error("Missing local Artifacts binding");

  // Miniflare normally supplies this shared module outside the plugin.
  const zod = await readFile(
    new URL("./workers/shared/zod.worker.js", import.meta.resolve("miniflare")),
    "utf8",
  );
  controller.beginUpdate();
  // Only the Artifacts plugin runs here. The remaining fields configure
  // unrelated Miniflare plugins (queues, containers, Hyperdrive, ...).
  const input: Pick<
    PluginServicesOptions,
    "options" | "sharedOptions" | "tmpPath" | "artifactsController" | "artifactsEventSubscriptions"
  > = {
    options,
    sharedOptions,
    tmpPath: directory,
    artifactsController: controller,
    artifactsEventSubscriptions: [],
  };
  const result = await plugin.getServices(input as PluginServicesOptions);
  if (!result || Array.isArray(result)) throw new Error("Missing local Artifacts services");
  const socket = result.sockets?.[0];
  if (!socket?.name || !socket.service?.name) throw new Error("Missing Artifacts Git socket");
  return {
    services: result.services as Config.Service[],
    socket,
    name: socket.service.name,
    gitSocket: socket.name,
    extensions,
    moduleName: binding.wrapped.moduleName,
    zod,
  };
};

const startNamespace = Effect.fn(function* (
  namespace: string,
  directory: string,
  workerd: Workerd.Workerd["Service"],
) {
  const controller = yield* Effect.acquireRelease(
    Effect.tryPromise({
      try: async () => new (await import("miniflare")).ArtifactsController(),
      catch: failure,
    }),
    (controller) => Effect.promise(() => controller.dispose()),
  );
  const { services, socket, name, gitSocket, extensions, moduleName, zod } =
    yield* Effect.tryPromise({
      try: () => configure(namespace, directory, controller),
      catch: failure,
    }).pipe(Effect.uninterruptible);

  // Only the Git socket is advertised. Bind the same entrypoint on a private
  // socket for Worker RPC, with a fresh CONNECT host for this namespace.
  const http = { capnpConnectHost: randomUUID() };
  const ports = yield* workerd
    .serve(
      {
        sockets: [socket, { name: "rpc", address: "127.0.0.1:0", service: socket.service, http }],
        extensions: [{ modules: [{ name: "miniflare:zod", esModule: zod }] }],
        services,
      },
      {},
      { onExit: () => controller.detachRuntime() },
    )
    .pipe(Effect.mapError(failure));

  // Stop forwarding Git credentials before workerd releases its port.
  yield* Effect.addFinalizer(() => Effect.sync(() => controller.detachRuntime()));
  if (!ports.rpc || !ports[gitSocket]) return yield* failure("Missing bound Artifacts ports");
  yield* Effect.tryPromise({
    try: () => controller.commitUpdate(new Map(Object.entries(ports))),
    catch: failure,
  });
  const service = { name, external: { address: `127.0.0.1:${ports.rpc}`, http } };
  return { service, extensions, moduleName };
});

export const ArtifactsLive = Layer.effect(
  Artifacts,
  Effect.gen(function* () {
    const storage = yield* Storage.Storage;
    const workerd = yield* Workerd.Workerd;

    // Workers run in separate processes. A single host owns a namespace's
    // SQLite files and Git listener, even while one Worker replaces another.
    const hosts = yield* ScopedCache.makeWith({
      capacity: Infinity,
      timeToLive: (exit) => (Exit.isFailure(exit) ? 0 : Infinity),
      lookup: (namespace: string) =>
        Effect.gen(function* () {
          const directory = "disk" in storage ? storage.disk?.path : undefined;
          if (!directory) return yield* failure("Artifacts requires disk-backed storage");
          const scope = yield* Scope.fork(yield* Effect.scope);
          return yield* startNamespace(namespace, directory, workerd).pipe(
            Scope.provide(scope),
            Effect.onError((cause) => Scope.close(scope, Exit.failCause(cause))),
          );
        }),
    });

    return Artifacts.of(
      Effect.sync(() => {
        const services: Config.Service[] = [];
        const extensions: Config.Extension[] = [];
        return {
          services,
          extensions,
          api: {
            bind: (binding, namespace) =>
              Effect.gen(function* () {
                const host = yield* ScopedCache.get(hosts, namespace);
                if (!services.includes(host.service)) services.push(host.service);
                if (!extensions.length) extensions.push(...host.extensions);
                return {
                  name: binding,
                  wrapped: {
                    moduleName: host.moduleName,
                    innerBindings: [{ name: "namespace", service: { name: host.service.name } }],
                  },
                };
              }),
          },
        };
      }),
    );
  }),
);
