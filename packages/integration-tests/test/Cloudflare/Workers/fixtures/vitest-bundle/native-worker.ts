import * as Cloudflare from "@alchemy.run/cloudflare";
import { WorkerEnvironment } from "alchemy/Workers/WorkerEnvironment";
import * as Effect from "effect/Effect";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import * as Layer from "effect/Layer";
import { NativeServices, nativeServices } from "./native-services.ts";

export class NativeWorker extends Cloudflare.Worker<NativeWorker, Cloudflare.WorkerShape>()(
  "NativeWorker",
) {}

export default NativeWorker.make(
  { main: import.meta.url, env: { NATIVE_FIXTURE: "fixture binding" } },
  Effect.gen(function* () {
    yield* Cloudflare.NativeExport({
      kind: "durableObject",
      bindingName: "DASHBOARD_AGENT",
      className: "DashboardAgent",
      module: "./native-classes.ts",
      exportName: "DashboardAgent",
    });
    yield* Cloudflare.NativeExport({
      kind: "entrypoint",
      className: "DynamicWorkflowBinding",
      module: "@cloudflare/dynamic-workflows",
      exportName: "DynamicWorkflowBinding",
    });
    yield* Cloudflare.NativeExport({
      kind: "workflow",
      bindingName: "AGENT_MODULE_WORKFLOWS",
      className: "AgentModuleWorkflow",
      module: "./native-classes.ts",
      exportName: "AgentModuleWorkflow",
    });

    const services = yield* NativeServices;
    return {
      fetch: Effect.gen(function* () {
        const request = yield* Cloudflare.Request;
        const env = yield* WorkerEnvironment;
        if (new URL(request.url).pathname === "/services") {
          return yield* HttpServerResponse.json({
            build: services.build,
            value: services.value,
          }).pipe(Effect.orDie);
        }
        const response = yield* Effect.promise(async () =>
          // The SDK package entry imports cloudflare:workers. Keep it out of
          // declaration evaluation just like the hosted classes.
          (await import("agents")).routeAgentRequest(request, env),
        );
        return response
          ? HttpServerResponse.raw(response)
          : HttpServerResponse.empty({ status: 404 });
      }),
    };
  }),
).pipe(Layer.provideMerge(nativeServices));
