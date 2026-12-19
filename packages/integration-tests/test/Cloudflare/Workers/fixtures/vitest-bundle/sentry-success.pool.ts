import type { Fetcher } from "@cloudflare/workers-types";
import { exports } from "cloudflare:workers";
import { expect, it, vi } from "vitest";
import type {} from "./sentry-receipts.ts";

const worker = (): Fetcher & { greet(name: string): Promise<string> } =>
  Reflect.get(exports, "default")({ props: { suffix: " with context" } });

it("preserves fetch, context, waitUntil and JS RPC", async () => {
  const stub = worker();
  const response = await stub.fetch("https://worker.test/");
  expect(response.status).toBe(200);
  await expect(response.text()).resolves.toBe("effect fetch with context");
  await expect(stub.greet("RPC")).resolves.toBe("Hello, RPC!");
  await vi.waitFor(() => expect(globalThis.entryWrapperBackgroundCompleted).toBe(true));
});

it("closes an Effect response stream on cancellation", async () => {
  const response = await worker().fetch("https://worker.test/stream");
  const reader = response.body!.getReader();
  const chunk = await reader.read();
  expect(new TextDecoder().decode(chunk.value)).toBe("first");
  await reader.cancel();
  await vi.waitFor(() => expect(globalThis.entryWrapperStreamClosed).toBe(true));
});
