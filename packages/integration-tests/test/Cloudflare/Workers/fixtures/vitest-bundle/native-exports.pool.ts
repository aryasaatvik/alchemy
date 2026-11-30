/// <reference types="@cloudflare/vitest-plugin/types" />
import type * as cf from "@cloudflare/workers-types";
import { evictDurableObject, runDurableObjectAlarm, runInDurableObject } from "cloudflare:test";
import { env, exports } from "cloudflare:workers";
import { expect, it } from "vitest";
import type { DashboardAgent } from "./native-classes.ts";

const namespace: DurableObjectNamespace<DashboardAgent> = Reflect.get(env, "DASHBOARD_AGENT");
const self: cf.Fetcher = Reflect.get(exports, "default");

it("preserves native RPC arguments, errors, SDK state and both forms of SDK schedule", async () => {
  const agent = namespace.getByName("rpc");
  const first = await agent.increment(3, "increment");
  expect(first).toMatchObject({ label: "increment", state: 3, arguments: 2 });
  await expect(agent.reject()).rejects.toThrow("native rejection");
  await expect(agent.getState()).resolves.toEqual({ state: 3, instance: first.instance });

  const services = {
    build: 1,
    value: "shared layer",
    config: "fixture binding",
    contextMatches: true,
  };
  await expect(agent.readServices()).resolves.toEqual(services);
  await expect(agent.readServices()).resolves.toEqual(services);
  for (const [when, label] of [
    [0, "delay"],
    [new Date(), "date"],
  ] as const) {
    await agent.scheduleReceipt(when, label);
    // An immediate alarm can win the race with the test helper.
    await runDurableObjectAlarm(agent);
    await expect
      .poll(() => runInDurableObject(agent, (_, state) => state.storage.get(`receipt:${label}`)))
      .toEqual(services);
  }
  await expect(runInDurableObject(agent, (_, state) => state.storage.get("alarm"))).resolves.toBe(
    true,
  );
  await expect
    .poll(() => runInDurableObject(agent, (_, state) => state.storage.get("finalized")))
    .toBe(true);

  const after = await self.fetch("https://self.test/services");
  await expect(after.json()).resolves.toEqual({ build: 1, value: "shared layer" });
  await expect(agent.interrupt()).resolves.toBe(true);
  await expect(agent.rejectEffect()).rejects.toThrow("Effect rejection");
});

it("routes SDK WebSockets and reads the connection attachment after eviction", async () => {
  const agent = namespace.getByName("socket");
  const first = await agent.increment(8, "socket");
  const url = "https://self.test/agents/dashboard-agent/socket";
  await expect((await self.fetch(url)).json()).resolves.toEqual({
    instance: first.instance,
    state: 8,
  });
  const response = await self.fetch(url, { headers: { Upgrade: "websocket" } });
  expect(response.status).toBe(101);
  const socket = response.webSocket!;
  socket.accept();
  try {
    await evictDurableObject(agent);
    const message = new Promise<unknown>((resolve) => {
      socket.addEventListener("message", (event) => {
        if (typeof event.data === "string" && event.data.includes('"attachment"')) {
          resolve(JSON.parse(event.data));
        }
      });
    });
    socket.send("read attachment");
    const after = await agent.getState();
    expect(after.instance).not.toBe(first.instance);
    expect(after.state).toBe(8);
    await expect(message).resolves.toEqual({
      instance: after.instance,
      attachment: { instance: first.instance, state: 8 },
    });
  } finally {
    socket.close();
  }
});

it("passes native loopback props into the Dynamic Workflow binding and runs a raw step", async () => {
  const binding = Reflect.get(
    exports,
    "DynamicWorkflowBinding",
  )({
    props: { bindingName: "AGENT_MODULE_WORKFLOWS", metadata: { version: 7 } },
  });
  const run = await binding.create({ id: "native-workflow", params: "native payload" });
  try {
    await expect(run.id).resolves.toBe("native-workflow");
    await expect
      .poll(() => run.status(), { timeout: 8000 })
      .toMatchObject({
        status: "complete",
        output: { metadata: { version: 7 }, payload: "native payload" },
      });
  } finally {
    run[Symbol.dispose]?.();
    binding[Symbol.dispose]?.();
  }
});
