import type { Fetcher } from "@cloudflare/workers-types";
import { env, exports } from "cloudflare:workers";
import { expect, it } from "vitest";

it("dispatches named RPC through a separately bound caller beside fetch and two Durable Objects", async () => {
  const caller: Fetcher = Reflect.get(env, "CALLER");
  const fetch = Reflect.get(exports, "default")({ props: {} }).fetch("https://target.test/");
  await expect((await fetch).text()).resolves.toBe("TemplatePreview: 137,80,78,71");

  const success = await caller.fetch("https://caller.test/?url=https://preview.test");
  await expect(success.json()).resolves.toEqual({
    ok: true,
    value: {
      png: [137, 80, 78, 71],
      width: 640,
      height: 480,
      documentHeight: 720,
      settled: true,
    },
  });
  const refusal = await caller.fetch("https://caller.test/");
  await expect(refusal.json()).resolves.toEqual({
    ok: false,
    status: 400,
    message: "URL is required",
  });
  const defect = await caller.fetch("https://caller.test/?url=defect");
  expect(defect.status).toBe(502);
  await expect(defect.text()).resolves.toContain("unexpected renderer defect");
});
