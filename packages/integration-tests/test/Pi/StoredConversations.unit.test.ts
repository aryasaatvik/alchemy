import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import * as Pi from "@alchemy.run/pi";
import { describe, expect, test } from "@alchemy.run/test";
import { RuntimeContext } from "alchemy/RuntimeContext";
import { LanguageModel } from "effect/ai";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";
import { Fast } from "./fixtures/models.ts";
import upstream from "./fixtures/store-1.5.0.json" with { type: "json" };
import samva from "./fixtures/store-1.5.2.json" with { type: "json" };
import { Add, AddLive } from "./fixtures/tools.ts";
import { UPGRADED, upgraded, type Value } from "./fixtures/upgrade.ts";

const tags = ["unit", "provider:pi"];

type Store = {
  readonly schema: ReadonlyArray<string>;
  readonly tables: Record<
    string,
    { readonly columns: ReadonlyArray<string>; readonly rows: ReadonlyArray<ReadonlyArray<Value>> }
  >;
};

/** A SQLite file holding `store`, removed with the scope. */
const restored = (store: Store) =>
  Effect.acquireRelease(
    Effect.sync(() => {
      const directory = mkdtempSync(join(tmpdir(), "pi-store-"));
      const path = join(directory, "store.db");
      const database = new DatabaseSync(path);
      for (const statement of store.schema) database.exec(statement);
      for (const [table, { columns, rows }] of Object.entries(store.tables)) {
        const insert = database.prepare(
          `INSERT INTO ${table} (${columns.join(", ")}) VALUES (${columns.map(() => "?").join(", ")})`,
        );
        for (const row of rows) insert.run(...row);
      }
      database.close();
      return { directory, path };
    }),
    ({ directory }) => Effect.sync(() => rmSync(directory, { recursive: true, force: true })),
  );

const schemaVersion = (path: string) =>
  Effect.sync(() => {
    const database = new DatabaseSync(path, { readOnly: true });
    const row = database.prepare("SELECT version FROM pi_durable_schema").get();
    database.close();
    return row?.version;
  });

/** The submission a store recorded for `math-1`. */
const mathSubmission = (store: Store) =>
  Number(store.tables.pi_submissions!.rows.find((row) => row.includes('"math-1"'))![0]);

/** Keeps each prompt the model is sent, and answers it. */
const recording = (requests: string[]) =>
  Fast.layer(
    Layer.effect(
      LanguageModel.LanguageModel,
      LanguageModel.make({
        generateText: () => Effect.die("unused"),
        streamText: ({ prompt }) => {
          requests.push(JSON.stringify(prompt.content));
          return Stream.make(
            { type: "text-start", id: "t" },
            { type: "text-delta", id: "t", delta: "Welcome back." },
            { type: "text-end", id: "t" },
            {
              type: "finish",
              reason: "stop",
              usage: { inputTokens: { total: 1 }, outputTokens: { total: 1 } },
            },
          );
        },
      }),
    ),
  );

describe("conversations an earlier Pi stored", { tags }, () => {
  for (const [version, store, names] of [
    ["1.5.0", upstream, UPGRADED.conversations],
    // Written by the distribution Samva ran before this one, which carried Pi 1.5.2.
    ["1.5.2", samva, [...UPGRADED.conversations, "compacted", "sized"].sort()],
  ] as const) {
    test.effect(`${version}: keep their answers and finish the runs they were killed in`, () =>
      Effect.gen(function* () {
        const { path } = yield* restored(store as Store);
        expect(yield* schemaVersion(path)).toBe(2);
        const report = yield* upgraded(Pi.SqliteFileStorage(path));
        expect(report).toMatchObject({
          ...UPGRADED,
          conversations: names,
          math: { ...UPGRADED.math, submission: mathSubmission(store as Store) },
        });
        expect(yield* schemaVersion(path)).toBe(3);
      }).pipe(Effect.scoped),
    );
  }

  test.effect("1.5.2: go on from their context window, signed reasoning and summary", () =>
    Effect.gen(function* () {
      const { path } = yield* restored(samva as Store);
      const requests: string[] = [];
      const ask = (requestId: string) =>
        Effect.gen(function* () {
          const harness = yield* Pi.Harness({ models: [Fast], tools: [Add] });
          // The model id of `sized` carries its context window: a run fails if it does not resolve.
          for (const name of ["sized", "compacted"]) {
            const conversation = yield* harness.conversationByName(name);
            const submission = yield* conversation.submit({
              type: "input",
              content: "And again.",
              requestId,
            });
            expect(yield* submission.wait).toMatchObject({ status: "done" });
          }
        }).pipe(
          Effect.scoped,
          Effect.provide(
            Layer.mergeAll(
              recording(requests),
              AddLive,
              Pi.SqliteFileStorage(path),
              RuntimeContext.phantom,
            ),
          ),
        );
      yield* ask("later-1");
      // Opened once more, as after an eviction: the migrated store reads the same.
      yield* ask("later-2");

      // The run killed while its model answered is asked again too: not one of these.
      const asked = requests.filter((request) => request.includes("And again."));
      expect(asked).toHaveLength(4);
      const [sized, compacted] = asked;
      expect(sized).toContain("Greet them.");
      expect(sized).toContain('"signature":"sig-1"');
      expect(compacted).toContain("The user said hello.");
      expect(compacted).not.toContain("Say hello again.");
    }).pipe(Effect.scoped),
  );
});
