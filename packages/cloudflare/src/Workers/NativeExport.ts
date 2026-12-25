import * as Effect from "effect/Effect";
import type { Providers } from "../Providers.ts";
import { WorkflowResource } from "../Workflows/Workflow.ts";
import { Worker } from "./Worker.ts";

interface NativeClassSource {
  /**
   * Module specifier. Relative paths resolve from the deploy working directory
   * for Worker, or the Vite project root for Website.Vite and workerBundle.
   */
  readonly module: string;
  /** Name exported by the source module, including "default" if needed. */
  readonly exportName: string;
}

/** @internal The serializable part of a native class declaration. */
export type NativeClassExport = NativeClassSource & {
  readonly kind: "native";
  readonly nativeKind: NativeExportOptions["kind"];
};

export type NativeExportOptions = NativeClassSource & {
  /** Name under which the generated Worker exports the class. */
  readonly className: string;
} & (
    | { readonly kind: "entrypoint" }
    | { readonly kind: "durableObject"; readonly bindingName?: string }
    | {
        readonly kind: "workflow";
        readonly bindingName?: string;
        /** Existing account-global name to retain. Defaults to a name derived from the script and class. */
        readonly workflowName?: string;
      }
  );

/**
 * Re-export a native workerd class from an Effect Worker. The declaration
 * records its module specifier during planning. The generated Worker imports
 * the class in workerd and preserves its constructor, prototype and RPC
 * signatures. Use the native binding in the class's `env` or via
 * `WorkerEnvironment`. A Durable Object or Workflow binding defaults to
 * the class name. A named entrypoint can be bound with `WorkerEntrypoint`
 * or called through workerd's `exports`.
 *
 * ### Hosting a native Durable Object
 * **Example:** Keep separate binding and class names
 * ```typescript
 * yield* Cloudflare.NativeExport({
 *   kind: "durableObject",
 *   className: "DashboardAgent",
 *   bindingName: "DASHBOARD_AGENT",
 *   module: "./src/dashboard/agent.ts",
 *   exportName: "DashboardAgent",
 * });
 * ```
 *
 * @primitive
 * @product Workers
 * @category Workers & Compute
 */
export const NativeExport = (
  options: NativeExportOptions,
): Effect.Effect<void, never, Worker | Providers> =>
  Effect.gen(function* () {
    const { className, kind, module, exportName } = options;
    if (className === "default") {
      return yield* Effect.die(new Error('A native Worker class cannot be exported as "default"'));
    }

    const worker = yield* Worker;
    if (kind === "durableObject") {
      const name = options.bindingName ?? className;
      yield* worker.bind`${name}`({
        bindings: [{ type: "durable_object_namespace", name, className }],
      });
    } else if (kind === "workflow") {
      const name = options.bindingName ?? className;
      const workflow = yield* WorkflowResource(className, {
        className,
        workflowName: options.workflowName,
        scriptName: options.workflowName === undefined ? worker.workerName : undefined,
      });
      // A pinned physical name must remain resolvable for cold adoption.
      if (options.workflowName !== undefined) {
        yield* workflow.bind`${worker}`({ scriptName: worker.workerName });
      }
      yield* worker.bind`${name}`({
        bindings: [
          {
            type: "workflow",
            name,
            className,
            workflowName: options.workflowName ?? workflow.workflowName,
          },
        ],
      });
    }

    yield* worker.export(className, {
      kind: "native",
      nativeKind: kind,
      module,
      exportName,
    } satisfies NativeClassExport);
  });
