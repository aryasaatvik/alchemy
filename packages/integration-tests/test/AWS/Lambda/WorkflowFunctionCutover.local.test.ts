import { execFileSync, spawnSync } from "node:child_process";
import { appendFile, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { expect, it } from "@alchemy.run/test";
import * as Lambda from "@distilled.cloud/aws/lambda";
import { Effect, Layer, Redacted, Schedule, Stream } from "effect";
import { services } from "./fixtures/workflow-floci/services.ts";

const endpoint = process.env.WORKFLOW_FLOCI_ENDPOINT;
const legacy = process.env.WORKFLOW_FLOCI_BASELINE_ROOT;
const fixture = "packages/integration-tests/test/AWS/Lambda/fixtures/workflow-cutover";
const current = path.resolve(import.meta.dirname, "../../../../..");

type Build = "legacy" | "candidate";
type Operation = "start" | "success" | "failure" | "early" | "interrupt" | "resume" | "status";
interface Receipt {
  executionId: string;
  executionRef: string;
}
interface Invocation {
  arn: string;
  build: Build;
  version: string;
  requestId: string;
}

const buildFunction = async (root: string, destination: string) => {
  const sdk = "@aws/durable-execution-sdk-js";
  const sdkEntry = Bun.resolveSync(sdk, path.join(root, fixture));
  const sdkDir = path.join(destination, "node_modules", sdk);
  await mkdir(sdkDir, { recursive: true });
  for (const [entry, output, external] of [
    [
      path.join(root, fixture, "runtime.ts"),
      path.join(destination, "index.mjs"),
      [sdk, "@effect/platform-bun/BunHttpServer", "react-devtools-core"],
    ],
    [sdkEntry, path.join(sdkDir, "index.mjs"), []],
  ] as const) {
    const bundle = await Bun.build({
      entrypoints: [entry],
      target: "node",
      external: [...external],
    });
    if (!bundle.success) throw new AggregateError(bundle.logs);
    await writeFile(output, await bundle.outputs[0]!.text());
  }
  await writeFile(
    path.join(sdkDir, "package.json"),
    JSON.stringify({ type: "module", main: "index.mjs" }),
  );
  execFileSync("zip", ["-qr", "function.zip", "index.mjs", "node_modules"], { cwd: destination });
  return new Uint8Array(await Bun.file(path.join(destination, "function.zip")).arrayBuffer());
};

const until = <A, E, R>(effect: Effect.Effect<A, E, R>, predicate: (value: A) => boolean) =>
  effect.pipe(
    Effect.repeat({ until: predicate, schedule: Schedule.spaced("200 millis"), times: 100 }),
    Effect.tap((value) =>
      predicate(value) ? Effect.void : Effect.die(new Error("Expected Floci state did not settle")),
    ),
  );

it.skipIf(!endpoint || !legacy)(
  "moves live from beta.85 to the rebuilt Lambda and completes suspended work both ways",
  async () => {
    const url = new URL(endpoint!);
    expect(url.origin).toBe(`http://127.0.0.1:${url.port}`);
    const layer = services(url.origin);
    const run = <A, E>(effect: Effect.Effect<A, E, Layer.Success<typeof layer>>) =>
      Effect.runPromise(effect.pipe(Effect.provide(layer)));
    const functionName = `lane1-cutover-${crypto.randomUUID().slice(0, 8)}`;
    const temporary = await mkdtemp(path.join(tmpdir(), "lane1-cutover-"));
    const roots = { legacy: legacy!, candidate: current };
    const client = async (
      build: Build,
      operation: Operation,
      id: string,
      options: { executionRef?: string; suspend?: boolean; qualifier?: string } = {},
    ) => {
      const subprocess = Bun.spawn(
        [
          process.execPath,
          "run",
          path.join(roots[build], fixture, "client.ts"),
          JSON.stringify({ endpoint: url.origin, functionName, operation, id, ...options }),
        ],
        { stdout: "pipe", stderr: "pipe" },
      );
      const [exit, output, error] = await Promise.all([
        subprocess.exited,
        new Response(subprocess.stdout).text(),
        new Response(subprocess.stderr).text(),
      ]);
      if (exit !== 0) throw new Error(`${build} ${operation} exited ${exit}: ${error}`);
      return JSON.parse(output);
    };
    const start = async (build: Build, id: string, suspend = false, qualifier?: string) => {
      const result: Receipt = await client(build, "start", id, { suspend, qualifier });
      expect(result.executionRef).toContain("/durable-execution/");
      return result;
    };
    const history = (executionRef: string) =>
      Lambda.getDurableExecutionHistory
        .items({ DurableExecutionArn: executionRef })
        .pipe(Stream.runCollect);
    const pending = (receipt: Receipt, deferred: string) =>
      run(
        until(
          history(receipt.executionRef),
          (events) =>
            events.some(
              (event) => event.EventType === "ContextStarted" && event.Name === deferred,
            ) && events.some((event) => event.EventType === "InvocationCompleted"),
        ),
      );
    const settled = (receipt: Receipt) =>
      run(
        until(
          Lambda.getDurableExecution({ DurableExecutionArn: receipt.executionRef }),
          (value) => value.Status !== "RUNNING",
        ),
      );
    const act = (build: Build, operation: Operation, receipt: Receipt) =>
      client(build, operation, receipt.executionId, { executionRef: receipt.executionRef });
    const prefix = process.env.WORKFLOW_FLOCI_CONTAINER_PREFIX;
    if (prefix === undefined || !/^lane1-[a-z0-9-]+$/.test(prefix)) {
      throw new Error("Cutover requires the isolated Floci Lambda container prefix");
    }
    const invocations = (receipt: Receipt, count: number) =>
      run(
        until(
          Effect.sync(() => {
            const ids = execFileSync(
              "docker",
              ["ps", "-aq", "--filter", `name=${prefix}-${functionName}-`],
              { encoding: "utf8" },
            )
              .trim()
              .split(/\s+/)
              .filter(Boolean);
            return ids
              .flatMap((id) => {
                const logs = spawnSync("docker", ["logs", id], { encoding: "utf8" });
                return (logs.stdout + logs.stderr).split("\n");
              })
              .sort()
              .flatMap((line) => {
                const match = line.match(/CUTOVER_INVOCATION (\{[^\n]*\})/);
                if (!match) return [];
                const invocation: Invocation = JSON.parse(match[1]!);
                return invocation.arn === receipt.executionRef ? [invocation] : [];
              });
          }),
          (events) => new Set(events.map((event) => event.requestId)).size >= count,
        ),
      ).then((events) => events.at(-1)!);
    const record = async (event: string, details: object) => {
      const line = JSON.stringify({ event, ...details });
      const receipt = process.env.WORKFLOW_FLOCI_RECEIPT;
      if (receipt) await appendFile(receipt, `${line}\n`);
      console.log(line);
    };
    const env = (build: Build) => ({
      Variables: {
        AWS_ENDPOINT_URL: Redacted.make("http://floci:4566"),
        CUTOVER_BUILD: Redacted.make(build),
      },
    });

    let created = false;
    try {
      const [oldCode, newCode] = await Promise.all([
        buildFunction(roots.legacy, path.join(temporary, "legacy")),
        buildFunction(roots.candidate, path.join(temporary, "candidate")),
      ]);
      await run(
        Lambda.createFunction({
          FunctionName: functionName,
          Runtime: "nodejs24.x",
          Handler: "index.handler",
          Role: "arn:aws:iam::000000000000:role/cutover-fixture",
          Timeout: 30,
          Code: { ZipFile: Redacted.make(oldCode) },
          Environment: env("legacy"),
          DurableConfig: { ExecutionTimeout: 120, RetentionPeriodInDays: 1 },
          Publish: true,
        }),
      );
      created = true;
      await run(
        Lambda.createAlias({ FunctionName: functionName, Name: "live", FunctionVersion: "1" }),
      );

      const pinProbe = await start("legacy", "pin-probe");
      const kinds = ["success", "failure", "early", "interrupt", "resume", "status"] as const;
      let oldRuns = await Promise.all(
        kinds.map(async (kind) => ({
          kind,
          receipt: await start("legacy", `legacy-${kind}`, kind === "resume"),
        })),
      );
      await Promise.all([
        pending(pinProbe, "approval"),
        ...oldRuns.map(({ kind, receipt }) =>
          pending(receipt, kind === "resume" ? "hold/1/suspended-0" : "approval"),
        ),
      ]);

      await run(
        Lambda.updateFunctionCode({ FunctionName: functionName, ZipFile: Redacted.make(newCode) }),
      );
      await run(
        Lambda.updateFunctionConfiguration({
          FunctionName: functionName,
          Environment: env("candidate"),
        }),
      );
      const published = await run(Lambda.publishVersion({ FunctionName: functionName }));
      expect(published.Version).toBe("2");
      await run(
        Lambda.updateAlias({ FunctionName: functionName, Name: "live", FunctionVersion: "2" }),
      );
      expect(
        (await run(Lambda.getAlias({ FunctionName: functionName, Name: "live" }))).FunctionVersion,
      ).toBe("2");

      // The legacy sender isolates the emulator's version behavior from the port.
      await act("legacy", "success", pinProbe);
      const pinExecution = await settled(pinProbe);
      const pinStatus = await act("legacy", "status", pinProbe);
      const pinsVersions = pinStatus.result === "approved:legacy:1";
      expect(pinExecution.Status).toBe("SUCCEEDED");
      const pinReplay = await invocations(pinProbe, 2);
      await record("pin", {
        pinsVersions,
        providerVersion: pinExecution.Version,
        status: pinStatus,
        ...pinReplay,
      });
      if (!pinsVersions) {
        // Keep the wire proof valid if the emulator re-routes alias-started
        // executions. Explicitly target immutable v1 for the legacy waiters.
        oldRuns = await Promise.all(
          kinds.map(async (kind) => ({
            kind,
            receipt: await start("legacy", `numbered-legacy-${kind}`, kind === "resume", "1"),
          })),
        );
      }

      for (const [waiter, sender, matrix, version] of [
        ["legacy", "candidate", oldRuns, "1"],
        [
          "candidate",
          "legacy",
          await Promise.all(
            kinds.map(async (kind) => ({
              kind,
              receipt: await start("candidate", `candidate-${kind}`, kind === "resume"),
            })),
          ),
          "2",
        ],
      ] as const) {
        for (const { kind, receipt } of matrix) {
          const waitName = kind === "resume" ? "hold/1/suspended-0" : "approval";
          await pending(receipt, waitName);
          if (kind === "early") {
            expect(await act(sender, "early", receipt)).toMatchObject({
              _tag: "NotYetWaiting",
              deferredName: "future",
            });
          }
          if (kind === "status") {
            expect(await act(sender, "status", receipt)).toEqual({ _tag: "Running" });
          }
          if (kind === "resume") {
            await act(sender, "resume", receipt);
            await pending(receipt, "hold/1/suspended-1");
            const replay = await invocations(receipt, 2);
            expect(replay).toMatchObject({ build: waiter, version });
            await record("resume", { waiter, sender, kind, ...replay });
          }
          const operation =
            kind === "failure"
              ? "failure"
              : kind === "interrupt" || kind === "resume"
                ? "interrupt"
                : "success";
          await act(sender, operation, receipt);
          const execution = await settled(receipt);
          expect(execution.Version).toBe(version);
          const status = await act(sender, "status", receipt);
          expect(status).toEqual(
            operation === "interrupt"
              ? { _tag: "Interrupted" }
              : operation === "failure"
                ? {
                    _tag: "Failed",
                    error: { _tag: "Rejected", reason: `rejected:${waiter}:${version}` },
                  }
                : { _tag: "Completed", result: `approved:${waiter}:${version}` },
          );
          const replay = await invocations(receipt, kind === "resume" ? 3 : 2);
          expect(replay).toMatchObject({ build: waiter, version });
          await record("completion", { waiter, sender, kind, operation, status, ...replay });
        }
      }
    } finally {
      try {
        if (created) await run(Lambda.deleteFunction({ FunctionName: functionName }));
      } finally {
        await rm(temporary, { recursive: true, force: true });
      }
    }
  },
  { timeout: 120_000, retry: 0, tags: ["local", "provider:aws:lambda"] },
);
