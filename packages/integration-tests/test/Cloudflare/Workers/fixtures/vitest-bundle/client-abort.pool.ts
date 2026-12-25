/// <reference types="@cloudflare/vitest-plugin/types" />
import { createExecutionContext, waitOnExecutionContext } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { afterEach, expect, it, vi } from "vitest";
import Worker from "./abort-worker.ts";

const warmWorker = async () => {
  const context = createExecutionContext();
  const worker: { fetch(request: Request): Promise<Response> } = Reflect.construct(Worker, [
    context,
    env,
  ]);
  const response = await worker.fetch(new Request("https://worker.test/"));
  expect(response.status).toBe(200);
  await expect(response.text()).resolves.toBe("ready");
  await waitOnExecutionContext(context);
  return { worker, context };
};

afterEach(() => vi.restoreAllMocks());

it("returns a native 499 without dispatching a pre-aborted fetch", async () => {
  const { worker, context } = await warmWorker();
  const upstream = vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response());
  const response = await worker.fetch(
    new Request("https://worker.test/pending", { signal: AbortSignal.abort() }),
  );
  expect(response).toBeInstanceOf(Response);
  expect(response.status).toBe(499);
  expect(upstream).not.toHaveBeenCalled();
  await waitOnExecutionContext(context);
});

it("returns a native 499 and aborts a pending upstream fetch", async () => {
  const { worker, context } = await warmWorker();
  const started = Promise.withResolvers<AbortSignal>();
  const cancelled = Promise.withResolvers<void>();
  vi.spyOn(globalThis, "fetch").mockImplementation((_input, init) => {
    const signal = init?.signal;
    if (!signal) throw new Error("Upstream fetch did not receive an abort signal");
    started.resolve(signal);
    return new Promise<Response>((_resolve, reject) => {
      signal.addEventListener(
        "abort",
        () => {
          cancelled.resolve();
          reject(signal.reason);
        },
        { once: true },
      );
    });
  });

  const controller = new AbortController();
  const pending = worker.fetch(
    new Request("https://worker.test/pending", { signal: controller.signal }),
  );
  const signal = await started.promise;
  expect(signal.aborted).toBe(false);
  controller.abort();

  const response = await pending;
  expect(response).toBeInstanceOf(Response);
  expect(response.status).toBe(499);
  expect(signal.aborted).toBe(true);
  await cancelled.promise;
  await waitOnExecutionContext(context);
});
