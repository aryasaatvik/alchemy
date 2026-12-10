/**
 * A pi-ai provider backed by an Effect AI `LanguageModel`: Pi's transcript
 * becomes an Effect `Prompt`, the model's stream parts become Pi's
 * assistant-message events. Tool calls are never resolved here; Pi runs
 * them as its own durable tasks.
 *
 * @internal
 */
import { ThinkingLevel, type ModelOptions } from "@alchemy.run/ai/Model";
import type {
  AssistantMessage,
  AssistantMessageEvent,
  Message,
  Model,
  Provider,
  SimpleStreamOptions,
  StopReason,
  TextContent,
  ThinkingContent,
  Tool as PiTool,
  ToolCall as PiToolCall,
  TranscriptContext,
  Usage,
} from "@earendil-works/pi-ai";
import { createProvider } from "@earendil-works/pi-ai/models";
import { createAssistantMessageDiagnostic } from "@earendil-works/pi-ai/utils/diagnostics";
import { createAssistantMessageEventStream } from "@earendil-works/pi-ai/utils/event-stream";
import {
  applyOpenRouterReportedCost,
  type OpenRouterUsageAccounting,
} from "@earendil-works/pi-ai/utils/openrouter-cost";
import type { RuntimeContext } from "alchemy/RuntimeContext";
import {
  AiError,
  LanguageModel,
  Tool as AiTool,
  type Prompt,
  type Response,
  type Toolkit,
} from "effect/ai";
import * as Cause from "effect/Cause";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";

import { ModelRequest } from "../ModelRequest.ts";
import { messageOf } from "./promise.ts";

export const API = "alchemy-effect-ai";

/**
 * Runs one round through the model's middleware, as the session of the
 * round's Pi provider session id acts.
 */
export type RoundModel = (
  sessionId: string | undefined,
) => <A, E>(effect: Effect.Effect<A, E>) => Effect.Effect<A, unknown, RuntimeContext>;

/** Runs the model's Effect where the harness was yielded. */
export type RunModel = <A, E>(
  effect: Effect.Effect<A, E, RuntimeContext>,
  signal: AbortSignal | undefined,
) => Promise<Exit.Exit<A, E>>;

const emptyUsage = (): Usage => ({
  input: 0,
  output: 0,
  cacheRead: 0,
  cacheWrite: 0,
  totalTokens: 0,
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
});

/**
 * Pi counts `input` without cache reads and writes, and `totalTokens` as
 * every token the call processed.
 */
const usageOf = (usage: Response.Usage): Usage => {
  const cacheRead = usage.inputTokens.cacheRead ?? 0;
  const cacheWrite = usage.inputTokens.cacheWrite ?? 0;
  // Providers disagree on `uncached`: OpenRouter's subtracts cache reads but not cache writes.
  // The total less both cache counts is right for every provider, so it wins when present.
  const total = usage.inputTokens.total;
  const input =
    total !== undefined
      ? Math.max(0, total - cacheRead - cacheWrite)
      : (usage.inputTokens.uncached ?? 0);
  const output = usage.outputTokens.total ?? 0;
  return {
    ...emptyUsage(),
    input,
    output,
    cacheRead,
    cacheWrite,
    ...(usage.outputTokens.reasoning !== undefined
      ? { reasoning: usage.outputTokens.reasoning }
      : {}),
    totalTokens: input + output + cacheRead + cacheWrite,
  };
};

/** OpenRouter's accounting, as its Effect provider files it on the finish part. */
const openRouterUsageOf = (
  metadata: Response.FinishPartEncoded["metadata"],
): OpenRouterUsageAccounting | undefined => {
  const openrouter = metadata?.openrouter;
  if (openrouter === null || typeof openrouter !== "object" || Array.isArray(openrouter)) return;
  const usage = (openrouter as Record<string, unknown>).usage;
  if (usage === null || typeof usage !== "object" || Array.isArray(usage)) return;
  return usage as unknown as OpenRouterUsageAccounting;
};

const stopOf = (
  reason: Response.FinishReason,
): Extract<StopReason, "stop" | "length" | "toolUse" | "error"> =>
  reason === "tool-calls"
    ? "toolUse"
    : reason === "length"
      ? "length"
      : reason === "error"
        ? "error"
        : "stop";

/**
 * What a failed round leaves on Pi's message. Pi decides whether to retry
 * from `errorMessage`, so it leads with the error's kind and HTTP status,
 * then the provider's own message; the diagnostic keeps them as fields.
 */
const failureOf = (
  cause: Cause.Cause<unknown>,
): Pick<AssistantMessage, "errorMessage" | "diagnostics"> => {
  const error = Cause.squash(cause);
  if (!AiError.isAiError(error)) return { errorMessage: messageOf(error) };
  const reason = error.reason;
  const http = "http" in reason ? reason.http : undefined;
  const status = http?.response?.status;
  const retryAfter = error.retryAfter;
  return {
    errorMessage: `${reason._tag}${status === undefined ? "" : ` (HTTP ${status})`}: ${reason.message}`,
    diagnostics: [
      createAssistantMessageDiagnostic("effect-ai-error", error, {
        reason: reason._tag,
        retryable: error.isRetryable,
        ...(status === undefined ? {} : { status }),
        ...(retryAfter === undefined ? {} : { retryAfterMs: Duration.toMillis(retryAfter) }),
        ...(http?.body === undefined ? {} : { body: http.body }),
      }),
    ],
  };
};

/** Pi's system messages replayed: the prompt text and the tools in effect. */
const systemOf = (messages: ReadonlyArray<Message>) => {
  const text: string[] = [];
  const sections = new Map<string, string>();
  const tools = new Map<string, PiTool>();
  for (const message of messages) {
    if (message.role !== "system") continue;
    const content =
      typeof message.content === "string"
        ? message.content
        : message.content.map((part) => part.text).join("");
    if (content.length > 0) text.push(content);
    for (const [name, section] of Object.entries(message.sections ?? {})) {
      if (section === null) sections.delete(name);
      else sections.set(name, section);
    }
    for (const tool of message.toolsAdded ?? []) tools.set(tool.name, tool);
    for (const tool of message.toolsRemoved ?? []) tools.delete(tool.name);
  }
  return { prompt: [...text, ...sections.values()].join("\n\n"), tools: [...tools.values()] };
};

/**
 * Provider metadata of reasoning and tool-call parts (thinking signatures,
 * item ids) is kept on Pi's message as JSON in its signature fields, and
 * given back to the model as the prompt part's options.
 */
const optionsOf = (signature: string | undefined): { options?: Prompt.ProviderOptions } => {
  if (signature === undefined) return {};
  try {
    const options: unknown = JSON.parse(signature);
    return options !== null && typeof options === "object" && !Array.isArray(options)
      ? { options: options as Prompt.ProviderOptions }
      : {};
  } catch {
    return {};
  }
};

/** Each provider's metadata merged into what was kept for the part so far. */
const mergeMetadata = (
  kept: Record<string, unknown>,
  metadata: Response.ProviderMetadata | undefined,
) => {
  for (const [provider, value] of Object.entries(metadata ?? {})) {
    const before = kept[provider];
    kept[provider] =
      value !== null &&
      typeof value === "object" &&
      !Array.isArray(value) &&
      before !== null &&
      typeof before === "object" &&
      !Array.isArray(before)
        ? { ...before, ...value }
        : value;
  }
};

const signatureOf = (kept: Record<string, unknown>) =>
  Object.keys(kept).length === 0 ? undefined : JSON.stringify(kept);

const OpenAiReasoningItem = Schema.fromJsonString(
  Schema.Struct({
    type: Schema.Literal("reasoning"),
    id: Schema.String,
    encrypted_content: Schema.optional(Schema.NullOr(Schema.String)),
    summary: Schema.Array(
      Schema.Struct({ type: Schema.Literal("summary_text"), text: Schema.String }),
    ),
  }),
);

const reasoningOf = (api: string, part: ThinkingContent): Array<Prompt.ReasoningPartEncoded> => {
  const signature = part.thinkingSignature;
  if (api === "openai-responses" && signature !== undefined) {
    const item = Schema.decodeUnknownOption(OpenAiReasoningItem)(signature);
    if (item._tag === "Some") {
      const { id, encrypted_content: encryptedContent, summary } = item.value;
      const texts = summary.length > 0 ? summary.map((entry) => entry.text) : [""];
      return texts.map((text) => ({
        type: "reasoning",
        text,
        options: { openai: { itemId: id, encryptedContent: encryptedContent ?? null } },
      }));
    }
  }
  const info =
    api === "anthropic-messages" && signature
      ? part.redacted
        ? { type: "redacted_thinking", redactedData: signature }
        : { type: "thinking", signature }
      : undefined;
  return [
    {
      type: "reasoning",
      text: part.thinking,
      ...(api === API
        ? optionsOf(signature)
        : info === undefined
          ? {}
          : { options: { anthropic: { info } } }),
    },
  ];
};

/** Pi-ai persisted OpenAI's call id and output item id joined by a pipe. */
const openAiCallIds = (id: string) => {
  const [callId, itemId] = id.split("|");
  return callId?.startsWith("call_") && itemId?.startsWith("fc_") ? { callId, itemId } : undefined;
};

const promptOf = (messages: ReadonlyArray<Message>): Prompt.RawInput => {
  const { prompt } = systemOf(messages);
  const out: Array<Prompt.MessageEncoded> = [];
  const legacyOpenAiCalls = new Map<string, string>();
  if (prompt.length > 0) out.push({ role: "system", content: prompt });
  for (const message of messages) {
    switch (message.role) {
      case "system":
        break;
      case "user":
        out.push({
          role: "user",
          content:
            typeof message.content === "string"
              ? message.content
              : message.content.map((part) =>
                  part.type === "text"
                    ? { type: "text" as const, text: part.text }
                    : { type: "file" as const, mediaType: part.mimeType, data: part.data },
                ),
        });
        break;
      case "assistant": {
        const content: Array<
          Prompt.TextPartEncoded | Prompt.ReasoningPartEncoded | Prompt.ToolCallPartEncoded
        > = [];
        for (const part of message.content) {
          if (part.type === "text") {
            content.push({ type: "text", text: part.text });
          } else if (part.type === "thinking") {
            content.push(...reasoningOf(message.api, part));
          } else {
            const openai = message.api === "openai-responses" ? openAiCallIds(part.id) : undefined;
            if (openai !== undefined) legacyOpenAiCalls.set(part.id, openai.callId);
            content.push({
              type: "tool-call",
              id: openai?.callId ?? part.id,
              name: part.name,
              params: part.arguments,
              ...(openai !== undefined
                ? { options: { openai: { itemId: openai.itemId } } }
                : message.api === API
                  ? optionsOf(part.thoughtSignature)
                  : {}),
            });
          }
        }
        out.push({ role: "assistant", content });
        break;
      }
      case "toolResult":
        out.push({
          role: "tool",
          content: [
            {
              type: "tool-result",
              id: legacyOpenAiCalls.get(message.toolCallId) ?? message.toolCallId,
              name: message.toolName,
              isFailure: message.isError,
              result: message.content
                .map((part) => (part.type === "text" ? part.text : `[image ${part.mimeType}]`))
                .join("\n"),
            },
          ],
        });
        break;
    }
  }
  return out;
};

/** The tools Pi offers, as an Effect toolkit that is declared but never run. */
const toolkitOf = (
  tools: ReadonlyArray<PiTool>,
): Toolkit.WithHandler<Record<string, AiTool.Any>> => ({
  tools: Object.fromEntries(
    tools.map((tool) => [
      tool.name,
      AiTool.dynamic(tool.name, {
        description: tool.description,
        parameters: tool.parameters as never,
      }),
    ]),
  ) as Record<string, AiTool.Any>,
  handle: (() => Effect.die(new Error("Pi runs tool calls itself"))) as never,
});

/**
 * Stream one answer from an Effect `LanguageModel` as Pi's events.
 */
const streamWith =
  (languageModel: LanguageModel.LanguageModel, run: RunModel, round: RoundModel | undefined) =>
  (
    model: Model<string>,
    context: TranscriptContext,
    options?: Pick<SimpleStreamOptions, "signal" | "sessionId" | "reasoning">,
  ) => {
    const events = createAssistantMessageEventStream();
    const partial: AssistantMessage = {
      role: "assistant",
      content: [],
      api: model.api,
      provider: model.provider,
      model: model.id,
      usage: emptyUsage(),
      stopReason: "pending",
      timestamp: Date.now(),
    };
    const indexOf = new Map<string, number>();
    const argumentText = new Map<string, string>();
    const metadataOf = new Map<number, Record<string, unknown>>();
    /** Keep a part's provider metadata on its Pi content. */
    const keep = (index: number, metadata: Response.ProviderMetadata | undefined) => {
      if (metadata === undefined) return;
      const kept = metadataOf.get(index) ?? {};
      metadataOf.set(index, kept);
      mergeMetadata(kept, metadata);
      const signature = signatureOf(kept);
      const content = partial.content[index]!;
      if (content.type === "thinking") content.thinkingSignature = signature;
      else if (content.type === "toolCall") content.thoughtSignature = signature;
    };
    const push = (event: AssistantMessageEvent) => events.push(event);

    const onPart = (part: Response.StreamPartEncoded) =>
      Effect.sync(() => {
        switch (part.type) {
          case "text-start": {
            indexOf.set(`text:${part.id}`, partial.content.push({ type: "text", text: "" }) - 1);
            push({ type: "text_start", contentIndex: indexOf.get(`text:${part.id}`)!, partial });
            return;
          }
          case "text-delta": {
            const index = indexOf.get(`text:${part.id}`);
            if (index === undefined) return;
            (partial.content[index] as TextContent).text += part.delta;
            push({ type: "text_delta", contentIndex: index, delta: part.delta, partial });
            return;
          }
          case "text-end": {
            const index = indexOf.get(`text:${part.id}`);
            if (index === undefined) return;
            const content = (partial.content[index] as TextContent).text;
            push({ type: "text_end", contentIndex: index, content, partial });
            return;
          }
          case "reasoning-start": {
            indexOf.set(
              `thinking:${part.id}`,
              partial.content.push({ type: "thinking", thinking: "" }) - 1,
            );
            keep(indexOf.get(`thinking:${part.id}`)!, part.metadata);
            push({
              type: "thinking_start",
              contentIndex: indexOf.get(`thinking:${part.id}`)!,
              partial,
            });
            return;
          }
          case "reasoning-delta": {
            const index = indexOf.get(`thinking:${part.id}`);
            if (index === undefined) return;
            (partial.content[index] as ThinkingContent).thinking += part.delta;
            keep(index, part.metadata);
            push({ type: "thinking_delta", contentIndex: index, delta: part.delta, partial });
            return;
          }
          case "reasoning-end": {
            const index = indexOf.get(`thinking:${part.id}`);
            if (index === undefined) return;
            keep(index, part.metadata);
            const content = (partial.content[index] as ThinkingContent).thinking;
            push({ type: "thinking_end", contentIndex: index, content, partial });
            return;
          }
          case "tool-params-start": {
            const index =
              partial.content.push({
                type: "toolCall",
                id: part.id,
                name: part.name,
                arguments: {},
              }) - 1;
            indexOf.set(`tool:${part.id}`, index);
            keep(index, part.metadata);
            push({ type: "toolcall_start", contentIndex: index, partial });
            return;
          }
          case "tool-params-delta": {
            const index = indexOf.get(`tool:${part.id}`);
            if (index === undefined) return;
            argumentText.set(part.id, (argumentText.get(part.id) ?? "") + part.delta);
            push({ type: "toolcall_delta", contentIndex: index, delta: part.delta, partial });
            return;
          }
          case "tool-call": {
            let index = indexOf.get(`tool:${part.id}`);
            const args =
              part.params !== null && typeof part.params === "object" && !Array.isArray(part.params)
                ? (part.params as PiToolCall["arguments"])
                : {};
            if (index === undefined) {
              index =
                partial.content.push({
                  type: "toolCall",
                  id: part.id,
                  name: part.name,
                  arguments: args,
                }) - 1;
              indexOf.set(`tool:${part.id}`, index);
              push({ type: "toolcall_start", contentIndex: index, partial });
            }
            const call = partial.content[index] as PiToolCall;
            call.arguments = args;
            keep(index, part.metadata);
            push({ type: "toolcall_end", contentIndex: index, toolCall: call, partial });
            return;
          }
          case "response-metadata": {
            if (part.id !== undefined) partial.responseId = part.id;
            if (part.modelId !== undefined) partial.responseModel = part.modelId;
            return;
          }
          case "finish": {
            partial.usage = usageOf(part.usage as Response.Usage);
            const reported = openRouterUsageOf(part.metadata);
            if (reported !== undefined) applyOpenRouterReportedCost(partial.usage, reported);
            partial.stopReason = stopOf(part.reason);
            // Pi has no stop reason for these: kept as the model said it.
            if (part.reason === "content-filter" || part.reason === "error") {
              partial.rawStopReason = part.reason;
            }
            return;
          }
          case "error": {
            throw part.error;
          }
          default:
            return;
        }
      });

    const { tools } = systemOf(context.messages);
    // oxlint-disable-next-line effecttsgo/unsafe-effect-type-assertion -- tool calls are not resolved here, so the toolkit's handlers are never needed
    const streamed = languageModel
      .streamText({
        prompt: promptOf(context.messages),
        toolkit: toolkitOf(tools),
        disableToolCallResolution: true,
        toolCallValidation: "deferred",
      })
      .pipe(
        Stream.runForEach((part) => onPart(part as unknown as Response.StreamPartEncoded)),
      ) as Effect.Effect<void, unknown>;
    const request = (round === undefined ? streamed : round(options?.sessionId)(streamed)).pipe(
      Effect.provideService(ThinkingLevel, options?.reasoning),
      Effect.provideService(ModelRequest, {
        messages: context.messages,
        sessionId: options?.sessionId,
        signal: options?.signal,
      }),
    );

    push({ type: "start", partial });
    void run(request, options?.signal).then((exit) => {
      if (Exit.isSuccess(exit) && partial.stopReason === "error") {
        partial.errorMessage ??= "The model finished with an error";
        push({ type: "error", reason: "error", error: partial });
      } else if (Exit.isSuccess(exit)) {
        if (partial.stopReason === "pending") {
          partial.stopReason = "error";
          partial.errorMessage = "Network connection lost: the stream ended without a finish part.";
          push({ type: "error", reason: "error", error: partial });
          return;
        }
        push({
          type: "done",
          reason: partial.stopReason as Extract<StopReason, "stop" | "length" | "toolUse">,
          message: partial,
        });
      } else {
        const aborted = options?.signal?.aborted === true;
        const error: AssistantMessage = {
          ...partial,
          stopReason: aborted ? "aborted" : "error",
          ...failureOf(exit.cause),
        };
        push({ type: "error", reason: aborted ? "aborted" : "error", error });
      }
    });
    return events;
  };

/** A pi-ai provider named `name` with one model, `name`, backed by `languageModel`. */
export const makeProvider = (
  name: string,
  languageModel: LanguageModel.LanguageModel,
  run: RunModel,
  options: ModelOptions = {},
  round?: RoundModel,
): Provider => {
  const stream = streamWith(languageModel, run, round);
  return createProvider({
    id: name,
    name,
    auth: {
      apiKey: {
        name: "Effect LanguageModel",
        resolve: async () => ({ auth: {}, source: "alchemy" }),
      },
    },
    models: [
      {
        id: name,
        name,
        api: API,
        provider: name,
        baseUrl: "",
        input: options.images ? ["text", "image"] : ["text"],
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
        reasoning: options.reasoning ?? false,
        contextWindow: options.contextWindow ?? 128_000,
        maxTokens: options.maxTokens ?? 8192,
      },
    ],
    api: { stream, streamSimple: stream },
  }) as Provider;
};
