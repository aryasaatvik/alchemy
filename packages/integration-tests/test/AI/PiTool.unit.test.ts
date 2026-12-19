import { threadStateStoreOf } from "@alchemy.run/ai/ThreadState";
import { endRun, ToolCall, toolDetails, type ToolSpec } from "@alchemy.run/ai/Tool";
import { toRegistration, type RunTool } from "@alchemy.run/pi/Tool";
import { describe, expect, test } from "@alchemy.run/test";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

const tags = ["unit", "provider:pi"];

const spec: ToolSpec = {
  description: "Send the reply.",
  parameters: Schema.Struct({ text: Schema.String }),
  success: Schema.Struct({ status: Schema.String, task: Schema.String }),
  outputLimits: { maxBytes: 2048, maxLines: 1, retain: "head" },
};

const run: RunTool = (effect, services) =>
  Effect.runPromiseExit(effect.pipe(Effect.provideContext(services)) as Effect.Effect<never>);

/** Pi's call of the registered tool, as task `task-7` of conversation `c-1`. */
const call = (handler: Parameters<typeof toRegistration>[2]) => {
  const values = new Map<string, string>();
  const registration = toRegistration("send_reply", spec, handler, run, (id) =>
    threadStateStoreOf(
      {
        get: (key) => Effect.succeed(values.get(key)),
        put: (key, value) =>
          Effect.sync(() => {
            values.set(key, value);
          }),
      },
      id,
    ),
  );
  const api = { conversationId: "c-1", callId: "call-1", taskId: "task-7", env: undefined };
  return Effect.promise(() =>
    registration.execute({ text: "Hi" }, api as never, { abortSignal: undefined } as never),
  ).pipe(Effect.map((result) => ({ registration, result })));
};

describe("a Pi tool's call", { tags }, () => {
  test.effect("a handler can end the run, attach details and read its task id", () =>
    Effect.gen(function* () {
      const { registration, result } = yield* call(() =>
        Effect.gen(function* () {
          const { taskId } = yield* ToolCall;
          yield* toolDetails({ messageId: "m-1" });
          yield* endRun;
          return { status: "sent", task: taskId ?? "none" };
        }),
      );
      expect(registration.outputLimits).toEqual({ maxBytes: 2048, maxLines: 1, retain: "head" });
      expect(result.structuredOutput).toEqual({ status: "sent", task: "task-7" });
      expect(result.details).toEqual({ messageId: "m-1" });
      expect(result.control).toEqual({ terminate: true });
    }),
  );

  test.effect("a handler that asks nothing leaves the run going", () =>
    Effect.gen(function* () {
      const { result } = yield* call(() => Effect.succeed({ status: "sent", task: "" }));
      expect(result.control).toBeUndefined();
      expect(result.details).toBeUndefined();
    }),
  );
});
