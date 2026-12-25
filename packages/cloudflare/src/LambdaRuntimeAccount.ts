import * as Output from "alchemy/Output";
import { CurrentRuntimeContext } from "alchemy/RuntimeContext";
import * as Effect from "effect/Effect";
import { identityEnvKey, requireRuntimeAccount } from "./CloudflareEnvironmentService.ts";

// Separate from `CloudflareEnvironmentService`, which the Worker bridge loads:
// `alchemy/Output` would pull planner tooling into every Worker bundle.

/** Carry the scoped token's account output to the Lambda that binds it. */
export const bindLambdaRuntimeAccount = (account: Output.Output<string, never>) =>
  Effect.gen(function* () {
    if (globalThis.__ALCHEMY_RUNTIME__) return;
    const host = yield* CurrentRuntimeContext;
    if (host?.Type === "AWS.Lambda.Function" || host?.Type === "AWS.Lambda.WebFunction") {
      yield* host.set(identityEnvKey, account.pipe(Output.map(requireRuntimeAccount)));
    }
  });
