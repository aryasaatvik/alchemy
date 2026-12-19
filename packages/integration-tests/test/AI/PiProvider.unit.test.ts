import { ThinkingLevel } from "@alchemy.run/ai/Model";
import { ModelRequest } from "@alchemy.run/pi";
import { API, makeProvider } from "@alchemy.run/pi/internal/provider";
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
  modelOptions: Parameters<typeof makeProvider>[3] = { reasoning: true },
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
      modelOptions,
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
      expect(JSON.parse(thinking.thinkingSignature!)).toEqual({ [API]: signed });
      expect(JSON.parse(call.thoughtSignature!)).toEqual({ [API]: thought });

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

  test.effect("only the original provider receives signatures from stored conversations", () =>
    Effect.gen(function* () {
      const stored = yield* answer([{ type: "finish", reason: "stop", usage }]);
      stored.content = [
        { type: "thinking", thinking: "Hm.", thinkingSignature: JSON.stringify(signed) },
        {
          type: "toolCall",
          name: "wait",
          id: "call-1",
          arguments: {},
          thoughtSignature: JSON.stringify(thought),
        },
      ];
      for (const provider of [stored.provider, "different"]) {
        const seen: Seen = {};
        yield* answer(
          [{ type: "finish", reason: "stop", usage }],
          [
            { role: "user", content: "Hi", timestamp: 0 },
            { ...stored, provider },
          ],
          {},
          seen,
        );
        const replayed = seen.prompt!.content.find((m) => m.role === "assistant")!;
        expect(replayed.content.map((part) => part.options)).toEqual(
          provider === stored.provider ? [signed, thought] : [{}, {}],
        );
      }
    }),
  );

  test.effect("signatures from another provider's answers are not given back", () =>
    Effect.gen(function* () {
      const seen: Seen = {};
      yield* answer(
        [{ type: "finish", reason: "stop", usage }],
        [
          { role: "user", content: "Hi", timestamp: 0 },
          {
            role: "assistant",
            api: "anthropic-messages",
            provider: "anthropic",
            model: "claude",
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

describe("how a tool result's images reach an Effect model", { tags }, () => {
  const png = "iVBORw0KGgo=";
  const jpeg = "/9j/4AAQ";
  /** Two calls answered together: a screenshot with a caption, and a bare photo. */
  const messages: Array<Message> = [
    { role: "user", content: "Look", timestamp: 0 },
    {
      role: "assistant",
      api: "alchemy-effect-ai",
      provider: "fake",
      model: "fake",
      content: [
        { type: "toolCall", id: "shot", name: "screenshot", arguments: {} },
        { type: "toolCall", id: "photo", name: "photo", arguments: {} },
      ],
      usage: {
        input: 0,
        output: 0,
        cacheRead: 0,
        cacheWrite: 0,
        totalTokens: 0,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
      },
      stopReason: "toolUse",
      timestamp: 0,
    },
    {
      role: "toolResult",
      toolCallId: "shot",
      toolName: "screenshot",
      content: [
        { type: "text", text: "The page" },
        { type: "image", data: png, mimeType: "image/png" },
      ],
      isError: false,
      timestamp: 0,
    },
    {
      role: "toolResult",
      toolCallId: "photo",
      toolName: "photo",
      content: [{ type: "image", data: jpeg, mimeType: "image/jpeg" }],
      isError: false,
      timestamp: 0,
    },
  ];

  test.effect("a model that takes images gets them as a user message after the results", () =>
    Effect.gen(function* () {
      const seen: Seen = {};
      yield* answer([{ type: "finish", reason: "stop", usage }], messages, {}, seen, {
        images: true,
      });
      const content = seen.prompt!.content;
      expect(content.map((message) => message.role)).toEqual([
        "user",
        "assistant",
        "tool",
        "tool",
        "user",
      ]);
      expect(content[2]!.content).toMatchObject([
        { type: "tool-result", id: "shot", result: "The page" },
      ]);
      expect(content[3]!.content).toMatchObject([
        { type: "tool-result", id: "photo", result: "(see attached image)" },
      ]);
      expect(content[4]!.content).toMatchObject([
        { type: "text", text: "Attached image(s) from tool result:" },
        { type: "file", mediaType: "image/png", data: png },
        { type: "file", mediaType: "image/jpeg", data: jpeg },
      ]);
    }),
  );

  test.effect("a model without images is told an image was there", () =>
    Effect.gen(function* () {
      const seen: Seen = {};
      yield* answer([{ type: "finish", reason: "stop", usage }], messages, {}, seen, {});
      const content = seen.prompt!.content;
      expect(content.map((message) => message.role)).toEqual(["user", "assistant", "tool", "tool"]);
      expect(content[2]!.content).toMatchObject([
        { type: "tool-result", id: "shot", result: "The page\n[image image/png]" },
      ]);
      expect(content[3]!.content).toMatchObject([
        { type: "tool-result", id: "photo", result: "[image image/jpeg]" },
      ]);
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
