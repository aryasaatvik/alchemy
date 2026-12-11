import type { Message } from "@earendil-works/pi-ai";
import * as Context from "effect/Context";

/** Pi's source messages and provider identity for the current model call. */
export interface ModelRequest {
  readonly messages: ReadonlyArray<Message>;
  readonly sessionId: string | undefined;
  /**
   * The conversation the call runs for, named as generation hooks name it
   * (`ConversationName`). `undefined` outside a harness.
   */
  readonly conversation: string | undefined;
  readonly signal: AbortSignal | undefined;
}

/**
 * The round the Effect model is answering. The source messages retain the Pi-only
 * metadata dropped when they become a Prompt, such as a tool result's durable details.
 */
export const ModelRequest = Context.Reference<ModelRequest | undefined>("Pi.ModelRequest", {
  defaultValue: () => undefined,
});
