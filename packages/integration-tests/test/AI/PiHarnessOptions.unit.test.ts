import * as AI from "@alchemy.run/ai";
import * as Pi from "@alchemy.run/pi";
import { describe, expect, test } from "@alchemy.run/test";
import { RuntimeContext } from "alchemy/RuntimeContext";
import { LanguageModel, type Prompt } from "effect/ai";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";

const tags = ["unit", "provider:pi"];

class Plain extends AI.Model<Plain>()("plain") {}

const usage = { inputTokens: { uncached: 1 }, outputTokens: { total: 1 } };

/** Every system prompt the model was sent. */
const systems: Array<string> = [];

const Replies = Layer.effect(
  LanguageModel.LanguageModel,
  LanguageModel.make({
    generateText: () => Effect.die("unused"),
    streamText: ({ prompt }: { prompt: Prompt.Prompt }) => {
      for (const message of prompt.content) {
        if (message.role === "system") systems.push(message.content);
      }
      return Stream.make(
        { type: "text-start", id: "t" },
        { type: "text-delta", id: "t", delta: "ok" },
        { type: "text-end", id: "t" },
        { type: "finish", reason: "stop", usage },
      );
    },
  }),
);

/** Every compaction the extension was asked about. */
const compactions: Array<string> = [];

class House extends Pi.Extension<House>()(
  "house",
  {
    sections: {
      rules: { text: "RAW-RULES", tag: false },
      wrapped: "WRAPPED-TEXT",
    },
  },
  Effect.succeed({
    sections: {
      today: { render: () => Effect.succeed("RAW-TODAY"), tag: false },
    },
    hooks: {
      beforeCompact: (compaction) =>
        Effect.sync(() => {
          compactions.push(compaction.reason);
          return { summary: "THE-SUMMARY" };
        }),
      afterResponse: () => Effect.die(new Error("the observer broke")),
    },
  }),
) {}

describe("a Pi harness's host options and extension sections", { tags }, () => {
  test.effect("sections without a tag, beforeCompact, prepare and onReport reach Pi", () =>
    Effect.gen(function* () {
      let prepared = 0;
      const reports: Array<string> = [];
      const harness = yield* Pi.Harness({
        models: [Plain],
        extensions: [House],
        // Every entry but the newest is old enough to summarize.
        settings: { compaction: { keepRecentTokens: 1 } },
        prepare: Effect.sync(() => void prepared++),
        onReport: (report) => Effect.sync(() => void reports.push(report.kind)),
      });
      const conversation = yield* harness.createConversation({ name: "a" });
      for (const requestId of ["r-1", "r-2", "r-3"]) {
        yield* conversation.submit({ type: "input", content: `Hi ${requestId}`, requestId });
        yield* conversation.waitForIdle;
      }

      expect(prepared).toBe(1);
      const system = systems.at(-1)!;
      expect(system).toContain("RAW-RULES");
      expect(system).not.toMatch(/<rules>/);
      expect(system).toContain("RAW-TODAY");
      expect(system).not.toMatch(/<today>/);
      expect(system).toMatch(/<wrapped>\s*WRAPPED-TEXT\s*<\/wrapped>/);
      // The hook that died was reported, not failed.
      expect(reports.length).toBeGreaterThan(0);

      yield* conversation.compact("keep it short");
      yield* conversation.waitForIdle;
      expect(compactions).toEqual(["manual"]);
      const { messages } = yield* conversation.context;
      expect(JSON.stringify(messages)).toContain("THE-SUMMARY");
    }).pipe(
      Effect.provide(
        Layer.mergeAll(Plain.layer(Replies), Pi.MemoryStorage, RuntimeContext.phantom),
      ),
    ),
  );
});

class Discovered extends Pi.Extension<Discovered>()("discovered", {
  sections: { preserved: "Keep this prompt section." },
}) {}

describe("an instance's discovered extension tools", { tags }, () => {
  test.effect("replaces the live catalog while leaving the extension installed", () =>
    Effect.gen(function* () {
      const toolA = AI.Tool(
        "first",
        { description: "First descriptor", parameters: Schema.Struct({}), success: Schema.String },
        () => Effect.succeed("first"),
      );
      const toolB = AI.Tool(
        "second",
        { description: "Second descriptor", parameters: Schema.Struct({}), success: Schema.String },
        () => Effect.succeed("second"),
      );
      const harness = yield* Pi.Harness({ models: [Plain], extensions: [Discovered] });
      const conversation = yield* harness.root();
      yield* harness.replaceExtensionTools(Discovered, [toolA]);
      yield* conversation.configure({ tools: [toolA] });
      expect((yield* conversation.agent).tools?.map(({ name }) => name)).toContain("first");

      yield* harness.replaceExtensionTools(Discovered, [toolB]);
      const refused = yield* Effect.result(conversation.configure({ tools: [toolA] }));
      expect(refused._tag).toBe("Failure");
      yield* conversation.configure({ extensions: [Discovered], tools: [] });
      expect((yield* conversation.agent).tools?.map(({ name }) => name)).toContain("second");
      yield* conversation.submit({ type: "input", content: "Hi" });
      yield* conversation.waitForIdle;
      expect(systems.at(-1)).toContain("Keep this prompt section.");
    }).pipe(
      Effect.provide(
        Layer.mergeAll(Plain.layer(Replies), Pi.MemoryStorage, RuntimeContext.phantom),
      ),
    ),
  );
});
