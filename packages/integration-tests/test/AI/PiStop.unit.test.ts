import * as AI from "@alchemy.run/ai";
import * as Pi from "@alchemy.run/pi";
import { describe, expect, test } from "@alchemy.run/test";
import { RuntimeContext } from "alchemy/RuntimeContext";
import { LanguageModel } from "effect/ai";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";

const tags = ["unit", "provider:pi"];

class Plain extends AI.Model<Plain>()("plain") {}

const usage = { inputTokens: { uncached: 1 }, outputTokens: { total: 1 } };

/** How many requests reached the model. */
let requests = 0;

const Replies = Layer.effect(
  LanguageModel.LanguageModel,
  LanguageModel.make({
    generateText: () => Effect.die("unused"),
    streamText: () => {
      requests++;
      return Stream.make(
        { type: "text-start", id: "t" },
        { type: "text-delta", id: "t", delta: "ok" },
        { type: "text-end", id: "t" },
        { type: "finish", reason: "stop", usage },
      );
    },
  }),
);

/** How many runs the guard still stops before letting requests through. */
let stops = 0;

class Guard extends Pi.Extension<Guard>()(
  "guard",
  {},
  Effect.succeed({
    hooks: {
      beforeRequest: () =>
        Effect.sync(() => {
          if (stops === 0) return undefined;
          stops--;
          return Pi.stop("over budget");
        }),
    },
  }),
) {}

const Live = Layer.mergeAll(Plain.layer(Replies), Pi.MemoryStorage, RuntimeContext.phantom);

describe("a beforeRequest hook returning Pi.stop", { tags }, () => {
  test.effect("ends the run aborted before its request, and the next input runs", () =>
    Effect.gen(function* () {
      requests = 0;
      stops = 1;
      const harness = yield* Pi.Harness({ models: [Plain], extensions: [Guard] });
      const conversation = yield* harness.root();

      const stopped = yield* conversation.submit({
        type: "input",
        content: "Hi",
        requestId: "r-1",
      });
      const settled = yield* stopped.wait;
      expect(settled).toMatchObject({ status: "unanswered", reason: "aborted" });
      expect(requests).toBe(0);
      // The stopped run's input is in the transcript, without an answer.
      const { messages } = yield* conversation.context;
      expect(messages.map((message) => message.role)).toEqual(["user"]);

      const next = yield* conversation.submit({
        type: "input",
        content: "Again",
        requestId: "r-2",
      });
      expect((yield* next.wait).status).toBe("done");
      expect(requests).toBe(1);
    }).pipe(Effect.provide(Live)),
  );

  test.effect("withdraws an input queued behind the stopped run, as an abort does", () =>
    Effect.gen(function* () {
      requests = 0;
      stops = 1;
      const harness = yield* Pi.Harness({ models: [Plain], extensions: [Guard] });
      const conversation = yield* harness.root();

      const first = yield* conversation.submit({ type: "input", content: "Hi", requestId: "q-1" });
      const queued = yield* conversation.submit({
        type: "input",
        content: "And this",
        requestId: "q-2",
        whenBusy: "followUp",
      });
      expect(yield* first.wait).toMatchObject({ status: "unanswered", reason: "aborted" });
      expect(yield* queued.wait).toMatchObject({ status: "unanswered", reason: "aborted" });
      expect(requests).toBe(0);
    }).pipe(Effect.provide(Live)),
  );
});
