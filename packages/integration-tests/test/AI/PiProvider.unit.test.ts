import { ThinkingLevel } from "@alchemy.run/ai/Model";
import { ModelRequest } from "@alchemy.run/pi";
import { makeProvider } from "@alchemy.run/pi/internal/provider";
import { describe, expect, test } from "@alchemy.run/test";
import { AiError, LanguageModel, type Prompt, type Response, Tool } from "effect/ai";
import * as Effect from "effect/Effect";
import * as Stream from "effect/Stream";

const tags = ["unit", "provider:pi"];

type Provider = ReturnType<typeof makeProvider>;
type Transcript = Parameters<Provider["streamSimple"]>[1];
type SimpleStreamOptions = NonNullable<Parameters<Provider["streamSimple"]>[2]>;
type Message = Transcript["messages"][number];
type AssistantMessage = Extract<Message, { role: "assistant" }>;
type Content = AssistantMessage["content"][number];
type ThinkingContent = Extract<Content, { type: "thinking" }>;
type ToolCall = Extract<Content, { type: "toolCall" }>;

const usage = {
  inputTokens: { uncached: 70, total: 100, cacheRead: 20, cacheWrite: 10 },
  outputTokens: { total: 5, text: 5, reasoning: undefined },
};

interface Seen {
  prompt?: Prompt.Prompt;
  level?: string | undefined;
  toolDescriptions?: ReadonlyArray<string | undefined>;
  round?: ModelRequest | undefined;
}

/** The message Pi records when a model streams `parts` for `messages`. */
const answer = (
  parts:
    | ReadonlyArray<Response.StreamPartEncoded>
    | Stream.Stream<Response.StreamPartEncoded, AiError.AiError>,
  messages: ReadonlyArray<Message> = [{ role: "user", content: "Hi", timestamp: 0 }],
  options: SimpleStreamOptions = {},
  seen: Seen = {},
) =>
  Effect.gen(function* () {
    const languageModel = yield* LanguageModel.make({
      generateText: () => Effect.die("unused"),
      streamText: (request) =>
        Stream.unwrap(
          Effect.gen(function* () {
            seen.prompt = request.prompt;
            seen.level = yield* ThinkingLevel;
            seen.toolDescriptions = request.tools.map(Tool.getDescription);
            seen.round = yield* ModelRequest;
            return Stream.isStream(parts) ? parts : Stream.fromIterable(parts);
          }),
        ),
    });
    const provider = makeProvider(
      "fake",
      languageModel,
      (effect) => Effect.runPromiseExit(effect as Effect.Effect<never, never>),
      { reasoning: true },
    );
    const [model] = provider.getModels();
    return yield* Effect.promise(async (): Promise<AssistantMessage> => {
      for await (const event of provider.streamSimple(
        model!,
        { messages: [...messages] } as unknown as Transcript,
        options,
      )) {
        if (event.type === "done") return event.message;
        if (event.type === "error") return event.error;
      }
      throw new Error("the stream ended without an answer");
    });
  });

describe("what a Pi answer records from an Effect model", { tags }, () => {
  test.effect(
    "replays an updated tool whose original definition was removed in the same edit",
    () =>
      Effect.gen(function* () {
        const original = { name: "book", description: "Original booking tool", parameters: {} };
        const updated = { ...original, description: "Updated booking tool" };
        const seen: Seen = {};
        yield* answer(
          [{ type: "finish", reason: "stop", usage }],
          [
            { role: "system", content: "", toolsAdded: [original], timestamp: 0 },
            {
              role: "system",
              content: "",
              toolsRemoved: [original],
              toolsAdded: [updated],
              timestamp: 1,
            },
            { role: "user", content: "Book a time", timestamp: 2 },
          ],
          {},
          seen,
        );
        expect(seen.toolDescriptions).toEqual(["Updated booking tool"]);
      }),
  );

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

  test.effect("input leaves out cache writes an uncached count still holds", () =>
    Effect.gen(function* () {
      const message = yield* answer([
        {
          type: "finish",
          reason: "stop",
          usage: {
            ...usage,
            inputTokens: { uncached: 80, total: 100, cacheRead: 20, cacheWrite: 10 },
          },
        },
      ]);
      expect(message.usage.input).toBe(70);
    }),
  );

  test.effect("OpenRouter's billed cost becomes the total", () =>
    Effect.gen(function* () {
      const billed = (openrouterUsage: Record<string, Prompt.ProviderOptions[string]>) =>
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

describe("how a Pi answer thinks with an Effect model", { tags }, () => {
  const signed = { anthropic: { info: { type: "thinking", signature: "sig-1" } } } as const;
  const thought = { google: { thoughtSignature: "tool-sig" } } as const;

  test.effect("reasoning and tool-call metadata are kept and given back on the next turn", () =>
    Effect.gen(function* () {
      const message = yield* answer([
        { type: "reasoning-start", id: "r" },
        { type: "reasoning-delta", id: "r", delta: "Hm.", metadata: signed },
        { type: "reasoning-end", id: "r" },
        { type: "tool-call", id: "call-1", name: "wait", params: {}, metadata: thought },
        { type: "finish", reason: "tool-calls", usage },
      ]);
      const thinking = message.content[0] as ThinkingContent;
      const call = message.content[1] as ToolCall;
      expect(JSON.parse(thinking.thinkingSignature!)).toEqual(signed);
      expect(JSON.parse(call.thoughtSignature!)).toEqual(thought);

      const seen: Seen = {};
      yield* answer(
        [{ type: "finish", reason: "stop", usage }],
        [{ role: "user", content: "Hi", timestamp: 0 }, message],
        {},
        seen,
      );
      const replayed = seen.prompt!.content.find((m) => m.role === "assistant")!;
      expect(replayed.content).toMatchObject([
        { type: "reasoning", text: "Hm.", options: signed },
        { type: "tool-call", id: "call-1", options: thought },
      ]);
    }),
  );

  test.effect("unrecognized signatures are not passed through as provider metadata", () =>
    Effect.gen(function* () {
      const seen: Seen = {};
      yield* answer(
        [{ type: "finish", reason: "stop", usage }],
        [
          { role: "user", content: "Hi", timestamp: 0 },
          {
            role: "assistant",
            api: "openai-completions",
            provider: "other",
            model: "other",
            content: [{ type: "thinking", thinking: "Hm.", thinkingSignature: "raw" }],
            usage: message0.usage,
            stopReason: "stop",
            timestamp: 0,
          },
        ],
        {},
        seen,
      );
      const replayed = seen.prompt!.content.find((m) => m.role === "assistant")!;
      expect(replayed.content[0]).not.toHaveProperty("options.anthropic");
    }),
  );

  test.effect("replays legacy OpenAI reasoning and the separate call and item IDs", () =>
    Effect.gen(function* () {
      const seen: Seen = {};
      yield* answer(
        [{ type: "finish", reason: "stop", usage }],
        [
          { role: "user", content: "Hi", timestamp: 0 },
          {
            ...message0,
            role: "assistant",
            stopReason: "toolUse",
            timestamp: 0,
            api: "openai-responses",
            provider: "openai",
            model: "gpt",
            content: [
              {
                type: "thinking",
                thinking: "",
                thinkingSignature: JSON.stringify({
                  type: "reasoning",
                  id: "rs_1",
                  summary: [],
                  encrypted_content: "encrypted",
                }),
              },
              { type: "toolCall", id: "call_1|fc_1", name: "wait", arguments: {} },
            ],
          },
          {
            role: "toolResult",
            toolCallId: "call_1|fc_1",
            toolName: "wait",
            content: [{ type: "text", text: "ok" }],
            isError: false,
            timestamp: 0,
          },
        ],
        {},
        seen,
      );
      expect(seen.prompt!.content.slice(1)).toMatchObject([
        {
          role: "assistant",
          content: [
            {
              type: "reasoning",
              options: { openai: { itemId: "rs_1", encryptedContent: "encrypted" } },
            },
            { type: "tool-call", id: "call_1", options: { openai: { itemId: "fc_1" } } },
          ],
        },
        { role: "tool", content: [{ type: "tool-result", id: "call_1" }] },
      ]);
    }),
  );

  test.effect("replays legacy signed and redacted Anthropic thinking", () =>
    Effect.gen(function* () {
      const seen: Seen = {};
      yield* answer(
        [{ type: "finish", reason: "stop", usage }],
        [
          { role: "user", content: "Hi", timestamp: 0 },
          {
            ...message0,
            role: "assistant",
            stopReason: "toolUse",
            timestamp: 0,
            api: "anthropic-messages",
            provider: "anthropic",
            model: "claude",
            content: [
              { type: "thinking", thinking: "Hm.", thinkingSignature: "sig-1" },
              { type: "thinking", thinking: "", thinkingSignature: "redacted", redacted: true },
            ],
          },
        ],
        {},
        seen,
      );
      const replayed = seen.prompt!.content.find((message) => message.role === "assistant")!;
      expect(replayed.content).toMatchObject([
        { type: "reasoning", text: "Hm.", options: signed },
        {
          type: "reasoning",
          options: { anthropic: { info: { type: "redacted_thinking", redactedData: "redacted" } } },
        },
      ]);
    }),
  );

  test.effect("the model receives the provider's session, signal, and durable tool details", () =>
    Effect.gen(function* () {
      const observations: Seen = {};
      const signal = new AbortController().signal;
      const messages: Array<Message> = [
        { role: "user", content: "Hello", timestamp: 0 },
        {
          role: "toolResult",
          toolCallId: "booking-call",
          toolName: "book",
          content: [{ type: "text", text: "Booked" }],
          details: { bookingId: "booking-1" },
          isError: false,
          timestamp: 0,
        },
      ];
      yield* answer(
        [{ type: "finish", reason: "stop", usage }],
        messages,
        { sessionId: "preserved-session", signal },
        observations,
      );
      expect(observations.round?.sessionId).toBe("preserved-session");
      expect(observations.round?.signal).toBe(signal);
      expect(observations.round?.messages).toEqual(messages);
    }),
  );

  test.effect("the conversation's thinking level reaches the model", () =>
    Effect.gen(function* () {
      const seen: Seen = {};
      yield* answer(
        [{ type: "finish", reason: "stop", usage }],
        undefined,
        { reasoning: "high" },
        seen,
      );
      expect(seen.level).toBe("high");
      const unset: Seen = {};
      yield* answer([{ type: "finish", reason: "stop", usage }], undefined, {}, unset);
      expect(unset.level).toBeUndefined();
    }),
  );
});

describe("how a Pi answer fails with an Effect model", { tags }, () => {
  test.effect("a stream without a finish part fails even after emitting text", () =>
    Effect.gen(function* () {
      const message = yield* answer([
        { type: "text-start", id: "text-1" },
        { type: "text-delta", id: "text-1", delta: "Incomplete answer" },
        { type: "text-end", id: "text-1" },
      ]);
      expect(message.stopReason).toBe("error");
      expect(message.errorMessage).toContain("Network connection lost");
    }),
  );

  test.effect("a provider error keeps its kind, status, retryability and message", () =>
    Effect.gen(function* () {
      const message = yield* answer(
        Stream.fail(
          AiError.make({
            module: "OpenRouter",
            method: "streamText",
            reason: new AiError.InternalProviderError({
              description: "upstream unavailable",
              http: { response: { status: 503, headers: {} }, body: '{"error":"busy"}' },
            }),
          }),
        ),
      );
      expect(message.stopReason).toBe("error");
      expect(message.errorMessage).toMatch(
        /^InternalProviderError \(HTTP 503\): .*upstream unavailable/,
      );
      expect(message.diagnostics?.[0]?.details).toEqual({
        reason: "InternalProviderError",
        retryable: true,
        status: 503,
        body: '{"error":"busy"}',
      });
    }),
  );

  test.effect("a finish with an error reason ends the answer in error", () =>
    Effect.gen(function* () {
      const message = yield* answer([
        { type: "text-start", id: "t" },
        { type: "text-delta", id: "t", delta: "Partial" },
        { type: "text-end", id: "t" },
        { type: "finish", reason: "error", usage },
      ]);
      expect(message.stopReason).toBe("error");
      expect(message.rawStopReason).toBe("error");
      expect(message.errorMessage).toBeDefined();
      expect(message.content).toMatchObject([{ type: "text", text: "Partial" }]);
    }),
  );
});

const message0 = {
  usage: {
    input: 0,
    output: 0,
    cacheRead: 0,
    cacheWrite: 0,
    totalTokens: 0,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
  },
};
