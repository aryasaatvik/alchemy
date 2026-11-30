import * as Cloudflare from "@alchemy.run/cloudflare";
import { expect } from "@alchemy.run/test";
import * as Test from "@alchemy.run/test/Alchemy";
import * as Effect from "effect/Effect";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import Worker from "./fixtures/settlement-worker.ts";

const { test } = Test.make({ providers: Cloudflare.providers(), dev: true });
const deliveries = Schema.Array(
  Schema.Struct({ part: Schema.Number, attempts: Schema.Number, receivedAt: Schema.Number }),
);

const scenarios = [
  { mode: "partial-failure", expected: ["1:1", "2:1", "2:2"] },
  { mode: "delayed-retry", expected: ["1:1", "2:1", "2:2"] },
  { mode: "unsettled-retry", expected: ["1:1", "2:1", "2:2"] },
  { mode: "success", expected: ["1:1", "2:1"] },
  { mode: "failure", expected: ["1:1", "1:2", "2:1", "2:2"] },
];

test.provider(
  "an Effect queue consumer settles each message independently in dev",
  (stack) =>
    Effect.gen(function* () {
      yield* stack.destroy();
      const { url } = yield* stack.deploy(Worker);
      yield* Effect.forEach(
        scenarios,
        ({ mode, expected }) =>
          Effect.gen(function* () {
            const endpoint = new URL(mode, url).href;
            const read = HttpClient.get(endpoint).pipe(
              Effect.flatMap(HttpClientResponse.filterStatusOk),
              Effect.flatMap(HttpClientResponse.schemaBodyJson(deliveries)),
            );
            const sent = yield* HttpClient.post(endpoint);
            expect(sent.status).toBe(202);

            yield* read.pipe(
              Effect.repeat({
                schedule: Schedule.spaced("250 millis"),
                times: 40,
                until: (rows) => rows.length >= expected.length,
              }),
            );
            // Let the broker flush any unintended retries before checking exact counts.
            yield* Effect.sleep("1 second");
            const rows = yield* read;
            expect(rows.map(({ part, attempts }) => `${part}:${attempts}`).sort()).toEqual(
              expected,
            );
            if (mode === "delayed-retry") {
              const first = rows.find((row) => row.part === 2 && row.attempts === 1)!;
              const second = rows.find((row) => row.part === 2 && row.attempts === 2)!;
              expect(second.receivedAt - first.receivedAt).toBeGreaterThanOrEqual(2_000);
            }
          }),
        { concurrency: 1, discard: true },
      );
    }).pipe(Effect.ensuring(stack.destroy().pipe(Effect.orDie))),
  {
    tags: [
      "provider:cloudflare",
      "provider:cloudflare:queue",
      "provider:cloudflare:queues",
      "local",
    ],
    timeout: 60_000,
  },
);
