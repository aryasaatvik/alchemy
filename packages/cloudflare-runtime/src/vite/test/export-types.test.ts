import { describe, expect, test } from "vitest";
import { configuredExportTypes, mergeExportTypes, renderExportWrappers } from "../export-types.ts";

describe("configuredExportTypes", () => {
  test("is empty without a worker config", () => {
    expect(configuredExportTypes({})).toEqual({});
    expect(configuredExportTypes({ worker: { name: "worker", bindings: [] } })).toEqual({});
  });

  test("derives export types from declared namespaces and workflows", () => {
    expect(
      configuredExportTypes({
        worker: {
          name: "worker",
          bindings: [],
          durableObjectNamespaces: [{ className: "Counter", sql: true }],
          workflows: [{ workflowName: "example", className: "ExampleWorkflow" }],
        },
      }),
    ).toEqual({
      Counter: "DurableObject",
      ExampleWorkflow: "WorkflowEntrypoint",
    });
  });
});

describe("mergeExportTypes", () => {
  test("adds detected exports that were not configured", () => {
    expect(mergeExportTypes({ Counter: "DurableObject" }, { Api: "WorkerEntrypoint" })).toEqual({
      Counter: "DurableObject",
      Api: "WorkerEntrypoint",
    });
  });

  test("keeps the configured type when detection disagrees", () => {
    expect(mergeExportTypes({ Counter: "DurableObject" }, { Counter: "WorkerEntrypoint" })).toEqual(
      {
        Counter: "DurableObject",
      },
    );
  });
});

describe("renderExportWrappers", () => {
  test("wraps each export with the factory for its type", () => {
    expect(
      renderExportWrappers({
        Api: "WorkerEntrypoint",
        Counter: "DurableObject",
        ExampleWorkflow: "WorkflowEntrypoint",
      }),
    ).toEqual([
      'const Wrapped0 = createWorkerEntrypointWrapper("Api");\nexport { Wrapped0 as "Api" };',
      'const Wrapped1 = createDurableObjectWrapper("Counter");\nexport { Wrapped1 as "Counter" };',
      'const Wrapped2 = createWorkflowEntrypointWrapper("ExampleWorkflow");\nexport { Wrapped2 as "ExampleWorkflow" };',
    ]);
  });

  test("skips names the generated entry already uses", () => {
    expect(
      renderExportWrappers({
        default: "WorkerEntrypoint",
        ModuleRunnerDO: "DurableObject",
      }),
    ).toEqual([]);
  });

  test("aliases export names that are not valid identifiers", () => {
    expect(
      renderExportWrappers({
        "not-an-identifier": "WorkerEntrypoint",
        "with space": "DurableObject",
        "1leading": "WorkerEntrypoint",
        $valid_name0: "WorkerEntrypoint",
      }),
    ).toEqual([
      'const Wrapped0 = createWorkerEntrypointWrapper("not-an-identifier");\nexport { Wrapped0 as "not-an-identifier" };',
      'const Wrapped1 = createDurableObjectWrapper("with space");\nexport { Wrapped1 as "with space" };',
      'const Wrapped2 = createWorkerEntrypointWrapper("1leading");\nexport { Wrapped2 as "1leading" };',
      'const Wrapped3 = createWorkerEntrypointWrapper("$valid_name0");\nexport { Wrapped3 as "$valid_name0" };',
    ]);
  });
});
