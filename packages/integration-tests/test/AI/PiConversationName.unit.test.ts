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

/** What each hook and model call was told about its conversation, in order. */
let seen: Array<readonly [string, string | undefined]> = [];

const Replies = Layer.effect(
  LanguageModel.LanguageModel,
  LanguageModel.make({
    generateText: () => Effect.die("unused"),
    streamText: () =>
      Stream.unwrap(
        Effect.gen(function* () {
          const request = yield* Pi.ModelRequest;
          seen.push(["model", request?.conversation]);
          return Stream.make(
            { type: "text-start", id: "t" },
            { type: "text-delta", id: "t", delta: "ok" },
            { type: "text-end", id: "t" },
            { type: "finish", reason: "stop", usage },
          );
        }),
      ),
  }),
);

class Observe extends Pi.Extension<Observe>()(
  "observe",
  {},
  Effect.succeed({
    hooks: {
      beforeRequest: ({ conversation }) =>
        Effect.sync(() => void seen.push(["beforeRequest", conversation])),
      afterResponse: (_message, conversation) =>
        Effect.sync(() => void seen.push(["afterResponse", conversation])),
      onYield: (_answer, conversation) =>
        Effect.sync(() => {
          seen.push(["onYield", conversation]);
          return undefined;
        }),
    },
  }),
) {}

/** Pi's tables in memory, opened once and kept for every harness opened on them, as an evicted object's are. */
const sharedStorage = () => {
  const memory = Effect.runSync(
    Effect.flatMap(Pi.Storage, (storage) => storage.instance).pipe(
      Effect.provide(Pi.MemoryStorage),
    ),
  );
  let tables: ReturnType<typeof memory.open> | undefined;
  const open = (prefix: string) =>
    (tables ??= Effect.cached(memory.open(prefix)).pipe(Effect.runSync));
  return Layer.succeed(Pi.Storage, { instance: Effect.succeed({ ...memory, open }) });
};

const open = Pi.Harness({ models: [Plain], extensions: [Observe] });

/**
 * Count the harness's reads of its conversation names document from here
 * on: every read goes through Pi's `snapshot`.
 */
const countNameReads = (harness: Pi.Harness) =>
  Effect.map(harness.raw, (raw) => {
    const counter = { reads: 0 };
    const snapshot = raw.snapshot.bind(raw);
    raw.snapshot = ((token: { definition: { kind: string } }, ...rest: Array<unknown>) => {
      if (token.definition.kind === "alchemy.conversation-names") counter.reads++;
      return (snapshot as (...args: Array<unknown>) => unknown)(token, ...rest);
    }) as typeof raw.snapshot;
    return counter;
  });

const turn = (conversation: Pi.Conversation, requestId: string) =>
  Effect.gen(function* () {
    const submission = yield* conversation.submit({
      type: "input",
      content: `Hi ${requestId}`,
      requestId,
    });
    expect((yield* submission.wait).status).toBe("done");
  });

/** What one turn of the conversation named `name` is told, hook by hook. */
const told = (name: string) => [
  ["beforeRequest", name],
  ["model", name],
  ["afterResponse", name],
  ["onYield", name],
];

describe("a Pi conversation's name in generation hooks and ModelRequest", { tags }, () => {
  test.effect("each named conversation sees its own name, after an eviction too", () =>
    Effect.gen(function* () {
      const storage = sharedStorage();
      const harness = yield* open.pipe(Effect.provide(storage));
      const alpha = yield* harness.createConversation({ name: "alpha" });
      const beta = yield* harness.createConversation({ name: "beta" });
      const counter = yield* countNameReads(harness);

      seen = [];
      yield* turn(alpha, "a-1");
      yield* turn(beta, "b-1");
      yield* turn(alpha, "a-2");
      expect(seen).toEqual([...told("alpha"), ...told("beta"), ...told("alpha")]);
      // The names were learned as the conversations were created.
      expect(counter.reads).toBe(0);

      // A harness opened on the same storage, as after an eviction, resumes
      // both by id: nothing asks for either by name first.
      const reopened = yield* open.pipe(Effect.provide(storage));
      const evicted = yield* countNameReads(reopened);
      const alphaAgain = (yield* reopened.conversation(alpha.id))!;
      const betaAgain = (yield* reopened.conversation(beta.id))!;

      seen = [];
      yield* turn(betaAgain, "b-2");
      yield* turn(alphaAgain, "a-3");
      yield* turn(betaAgain, "b-3");
      expect(seen).toEqual([...told("beta"), ...told("alpha"), ...told("beta")]);
      // One read on the first miss learns every name; no model call or hook reads again.
      expect(evicted.reads).toBe(1);
    }).pipe(Effect.provide(Layer.mergeAll(Plain.layer(Replies), RuntimeContext.phantom))),
  );

  test.effect('a conversation without a name is its id: Pi\'s root is "1"', () =>
    Effect.gen(function* () {
      const harness = yield* open;
      const root = yield* harness.root();
      const unnamed = yield* harness.createConversation();

      seen = [];
      yield* turn(root, "r-1");
      yield* turn(unnamed, "u-1");
      expect(root.id).toBe(1);
      expect(seen).toEqual([...told("1"), ...told(String(unnamed.id))]);
    }).pipe(
      Effect.provide(
        Layer.mergeAll(Plain.layer(Replies), Pi.MemoryStorage, RuntimeContext.phantom),
      ),
    ),
  );
});
