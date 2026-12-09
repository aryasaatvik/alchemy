import { makeProvider } from "@alchemy.run/pi/internal/provider";
import { describe, expect, test } from "@alchemy.run/test";
import type { AssistantMessage, Message } from "@earendil-works/pi-ai";
import { LanguageModel, type Response } from "effect/ai";
import * as Effect from "effect/Effect";
import * as Stream from "effect/Stream";

const tags = ["unit", "provider:pi"];

const usage = {
  inputTokens: { uncached: 70, total: 100, cacheRead: 20, cacheWrite: 10 },
  outputTokens: { total: 5, text: 5, reasoning: undefined },
};

/** The message Pi records when a model streams `parts` for `messages`. */
const answer = (
  parts: ReadonlyArray<Response.StreamPartEncoded>,
  messages: ReadonlyArray<Message> = [{ role: "user", content: "Hi", timestamp: 0 }],
) =>
  Effect.gen(function* () {
    const languageModel = yield* LanguageModel.make({
      generateText: () => Effect.die("unused"),
      streamText: () => Stream.fromIterable(parts),
    });
    const provider = makeProvider("fake", languageModel, (effect) =>
      Effect.runPromiseExit(effect as Effect.Effect<never, never>),
    );
    const [model] = provider.getModels();
    return yield* Effect.promise(async (): Promise<AssistantMessage> => {
      for await (const event of provider.streamSimple(model!, { messages: [...messages] })) {
        if (event.type === "done") return event.message;
        if (event.type === "error") return event.error;
      }
      throw new Error("the stream ended without an answer");
    });
  });

describe("what a Pi answer records from an Effect model", { tags }, () => {
  test.effect("the response id and model come from the response metadata", () =>
    Effect.gen(function* () {
      const message = yield* answer([
        { type: "response-metadata", id: "gen-1", modelId: "vendor/model-2026" },
        { type: "finish", reason: "stop", usage },
      ]);
      expect(message.responseId).toBe("gen-1");
      expect(message.responseModel).toBe("vendor/model-2026");
    }),
  );

  test.effect("input counts uncached tokens and the total counts every token", () =>
    Effect.gen(function* () {
      const message = yield* answer([{ type: "finish", reason: "stop", usage }]);
      expect(message.usage).toMatchObject({
        input: 70,
        output: 5,
        cacheRead: 20,
        cacheWrite: 10,
        totalTokens: 105,
      });
    }),
  );

  test.effect("input without an uncached count is the total less the cache", () =>
    Effect.gen(function* () {
      const message = yield* answer([
        {
          type: "finish",
          reason: "stop",
          usage: { ...usage, inputTokens: { total: 100, cacheRead: 20, cacheWrite: 10 } },
        },
      ]);
      expect(message.usage.input).toBe(70);
    }),
  );

  test.effect("OpenRouter's billed cost becomes the total", () =>
    Effect.gen(function* () {
      const billed = (openrouterUsage: object) =>
        answer([
          {
            type: "finish",
            reason: "stop",
            usage,
            metadata: { openrouter: { usage: openrouterUsage } },
          },
        ]).pipe(Effect.map((message) => message.usage.cost));

      expect(yield* billed({ cost: 0.25, is_byok: false, cost_details: null })).toMatchObject({
        total: 0.25,
        totalFromProvider: true,
      });
      expect(
        yield* billed({
          cost: 0.01,
          is_byok: true,
          cost_details: {
            upstream_inference_cost: null,
            upstream_inference_prompt_cost: 0.2,
            upstream_inference_completions_cost: 0.3,
          },
        }),
      ).toMatchObject({ total: 0.51, totalFromProvider: true });
      const unreported = yield* billed({ cost: null, is_byok: false, cost_details: null });
      expect(unreported.totalFromProvider).toBeUndefined();
    }),
  );
});
