/// <reference types="@cloudflare/vitest-plugin/types" />
import { SELF } from "cloudflare:test";
import { expect, it, vi } from "vitest";
import type {} from "./sentry-receipts.ts";

it("captures an exception raised before the Effect fetch handler", async () => {
  await expect(SELF.fetch("https://worker.test/")).rejects.toThrow(
    "Sentry observed Effect init failure",
  );
  await vi.waitFor(() => {
    expect(globalThis.entryWrapperEvents).toContainEqual([
      expect.anything(),
      expect.arrayContaining([
        [
          expect.objectContaining({ type: "event" }),
          expect.objectContaining({
            exception: {
              values: expect.arrayContaining([
                expect.objectContaining({ value: "Sentry observed Effect init failure" }),
              ]),
            },
          }),
        ],
      ]),
    ]);
  });
});
