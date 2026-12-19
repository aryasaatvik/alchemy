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
  Models,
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
import { getCurrentTools } from "@earendil-works/pi-ai/utils/transcript";
import type { RuntimeContext } from "alchemy/RuntimeContext";
import { messageOf } from "alchemy/Util/error";
import {
  AiError,
  LanguageModel,
  Tool as AiTool,
  type Prompt,
  Response,
  type Toolkit,
} from "effect/ai";
import * as Cause from "effect/Cause";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Option from "effect/Option";
import * as Predicate from "effect/Predicate";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { ModelRequest } from "../ModelRequest.ts";

export const API = "alchemy-effect-ai";

/**
 * Runs one round through the model's middleware, as the session of the
 * round's Pi provider session id acts.
 */
export type RoundModel = (
  sessionId: string | undefined,
) => <A, E>(effect: Effect.Effect<A, E>) => Effect.Effect<A, unknown, RuntimeContext>;

/**
 * The name of the conversation whose rounds Pi sends under a provider session
 * id, as `Pi.ModelRequest` gives it; `undefined` for one the harness has not
 * seen a request of.
 */
export type ConversationOf = (sessionId: string | undefined) => string | undefined;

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

/** Pi's system prompt with the latest version of each named section. */
const systemOf = (messages: ReadonlyArray<Message>) => {
  const text: string[] = [];
  const sections = new Map<string, string>();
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
  }
  return [...text, ...sections.values()].join("\n\n");
};

/**
 * New signatures identify the adapter that wrote them. The earlier adapter
 * stored the metadata directly on reasoning and tool-call parts.
 */
const signatureOf = (metadata: Response.ProviderMetadata): string =>
  JSON.stringify({ [API]: metadata });

const decodeSignature = Schema.decodeUnknownOption(
  Schema.fromJsonString(Response.ProviderMetadata),
);
const isMetadata = Schema.is(Response.ProviderMetadata);

const mergeMetadata = (
  current: Response.ProviderMetadata | undefined,
  next: Response.ProviderMetadata,
): Response.ProviderMetadata => {
  const merged = { ...current };
  for (const [provider, value] of Object.entries(next)) {
    const previous = merged[provider];
    merged[provider] =
      Predicate.isObject(previous) &&
      !Array.isArray(previous) &&
      Predicate.isObject(value) &&
      !Array.isArray(value)
        ? Object.assign({}, previous, value)
        : value;
  }
  return merged;
};

const optionsOf = (
  signature: string | undefined,
  part: "text" | "thinking" | "toolCall",
): { readonly options?: Prompt.ProviderOptions } => {
  if (signature === undefined) return {};
  const decoded = decodeSignature(signature);
  if (Option.isNone(decoded)) return {};
  const kept = decoded.value;
  if (API in kept) return isMetadata(kept[API]) ? { options: kept[API] } : {};
  return part === "text" ? {} : { options: kept };
};

/**
 * Pi's transcript as an Effect prompt. For a model that takes images, the
 * images of a run of tool results follow it as one user message: Anthropic
 * Messages, OpenAI Responses and OpenRouter chat completions all take images
 * from the user, while a chat-completions tool message to most models takes
 * only text. A model without images is told an image was there.
 */
export const promptOf = (
  messages: ReadonlyArray<Message>,
  provider: string,
  images = false,
): Prompt.RawInput => {
  const prompt = systemOf(messages);
  const out: Array<Prompt.MessageEncoded> = [];
  if (prompt.length > 0) out.push({ role: "system", content: prompt });
  /** Images of the tool results since the last other message. */
  let attached: Array<Prompt.FilePartEncoded> = [];
  const attach = () => {
    if (attached.length === 0) return;
    out.push({
      role: "user",
      content: [{ type: "text", text: "Attached image(s) from tool result:" }, ...attached],
    });
    attached = [];
  };
  for (const message of messages) {
    if (message.role !== "toolResult") attach();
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
        const replay =
          message.api === API && message.provider === provider ? optionsOf : () => ({});
        out.push({
          role: "assistant",
          content: message.content.map((part) =>
            part.type === "text"
              ? { type: "text" as const, text: part.text, ...replay(part.textSignature, part.type) }
              : part.type === "thinking"
                ? {
                    type: "reasoning" as const,
                    text: part.thinking,
                    ...replay(part.thinkingSignature, part.type),
                  }
                : {
                    type: "tool-call" as const,
                    id: part.id,
                    name: part.name,
                    params: part.arguments,
                    ...replay(part.thoughtSignature, part.type),
                  },
          ),
        });
        break;
      }
      case "toolResult": {
        let result: string;
        if (images) {
          const text: Array<string> = [];
          let imaged = false;
          for (const part of message.content) {
            if (part.type === "text") text.push(part.text);
            else {
              imaged = true;
              attached.push({ type: "file", mediaType: part.mimeType, data: part.data });
            }
          }
          result = text.length === 0 && imaged ? "(see attached image)" : text.join("\n");
        } else {
          result = message.content
            .map((part) => (part.type === "text" ? part.text : `[image ${part.mimeType}]`))
            .join("\n");
        }
        out.push({
          role: "tool",
          content: [
            {
              type: "tool-result",
              id: message.toolCallId,
              name: message.toolName,
              isFailure: message.isError,
              result,
            },
          ],
        });
        break;
      }
    }
  }
  attach();
  return out;
};

const contentKeyOf = (part: Response.StreamPartEncoded): string | undefined => {
  switch (part.type) {
    case "text-start":
    case "text-delta":
    case "text-end":
      return `text:${part.id}`;
    case "reasoning-start":
    case "reasoning-delta":
    case "reasoning-end":
      return `thinking:${part.id}`;
    case "tool-params-start":
    case "tool-params-delta":
    case "tool-params-end":
    case "tool-call":
      return `tool:${part.id}`;
    default:
      return undefined;
  }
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

export const makeAssistant = (
  model: Pick<Model<string>, "id" | "api" | "provider">,
  push: (event: AssistantMessageEvent) => void,
) => {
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

  // Merged across a block's parts: Anthropic signs thinking on a delta,
  // OpenAI names its item on start and end.
  const metadataOf = new Map<number, Response.ProviderMetadata>();
  const keepMetadata = (part: Response.StreamPartEncoded) => {
    if (part.metadata === undefined || Object.keys(part.metadata).length === 0) return;
    const key = contentKeyOf(part);
    const index = key === undefined ? undefined : indexOf.get(key);
    if (index === undefined) return;
    const metadata = mergeMetadata(metadataOf.get(index), part.metadata);
    metadataOf.set(index, metadata);
    const signature = signatureOf(metadata);
    const content = partial.content[index]!;
    if (content.type === "text") content.textSignature = signature;
    else if (content.type === "thinking") content.thinkingSignature = signature;
    else if (content.type === "toolCall") content.thoughtSignature = signature;
  };

  const append = (part: Response.StreamPartEncoded) => {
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
        push({ type: "thinking_delta", contentIndex: index, delta: part.delta, partial });
        return;
      }
      case "reasoning-end": {
        const index = indexOf.get(`thinking:${part.id}`);
        if (index === undefined) return;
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
  };

  return {
    partial,
    onPart: (part: Response.StreamPartEncoded) => {
      append(part);
      keepMetadata(part);
    },
  };
};

/**
 * Stream one answer from an Effect `LanguageModel` as Pi's events.
 */
const streamWith =
  (
    languageModel: LanguageModel.LanguageModel,
    run: RunModel,
    round: RoundModel | undefined,
    conversationOf: ConversationOf | undefined,
  ) =>
  (
    model: Model<string>,
    context: TranscriptContext,
    options?: Pick<SimpleStreamOptions, "signal" | "sessionId" | "reasoning">,
  ) => {
    const events = createAssistantMessageEventStream();
    const push = (event: AssistantMessageEvent) => events.push(event);
    const { partial, onPart } = makeAssistant(model, push);

    const tools = getCurrentTools(context.messages);
    // oxlint-disable-next-line effecttsgo/unsafe-effect-type-assertion -- tool calls are not resolved here, so the toolkit's handlers are never needed
    const streamed = languageModel
      .streamText({
        prompt: promptOf(context.messages, model.provider, model.input.includes("image")),
        toolkit: toolkitOf(tools),
        disableToolCallResolution: true,
        toolCallValidation: "deferred",
      })
      .pipe(
        Stream.runForEach((part) =>
          Effect.sync(() => onPart(part as unknown as Response.StreamPartEncoded)),
        ),
      ) as Effect.Effect<void, unknown>;
    const request = (round === undefined ? streamed : round(options?.sessionId)(streamed)).pipe(
      Effect.provideService(ThinkingLevel, options?.reasoning),
      Effect.provideService(ModelRequest, {
        messages: context.messages,
        sessionId: options?.sessionId,
        conversation: conversationOf?.(options?.sessionId),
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
  conversationOf?: ConversationOf,
): Provider => {
  const stream = streamWith(languageModel, run, round, conversationOf);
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

/**
 * The model id Pi keeps for the model `name` at `contextWindow` tokens of
 * context: `name` itself at the model's own window. It is how a
 * conversation's window survives in its model reference, which Pi stores
 * with the conversation.
 */
export const windowedModelId = (name: string, contextWindow: number | undefined): string =>
  contextWindow === undefined ? name : `${name}#${contextWindow}`;

/** The context window a model id of the provider `name` sets, or `undefined` for its own. */
export const windowOfModelId = (name: string, modelId: string): number | undefined => {
  if (!modelId.startsWith(`${name}#`)) return undefined;
  const digits = modelId.slice(name.length + 1);
  return /^[1-9]\d*$/.test(digits) ? Number(digits) : undefined;
};

/**
 * `models`, where `getModel(name, windowedModelId(name, n))` is the model
 * `name` with a context window of `n` tokens. Pi reads the window it
 * compacts against from the model it gets for a conversation's model
 * reference, so the window is the conversation's. The model keeps its id, so
 * answers and usage are recorded under the model's name.
 */
export const withContextWindows = <M extends Models>(models: M): M =>
  new Proxy(models, {
    get: (target, key, receiver) =>
      key === "getModel"
        ? (provider: string, id: string) => {
            const contextWindow = windowOfModelId(provider, id);
            if (contextWindow === undefined) return target.getModel(provider, id);
            const model = target.getModel(provider, provider);
            return model === undefined ? undefined : { ...model, contextWindow };
          }
        : Reflect.get(target, key, receiver),
  });
