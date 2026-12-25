import * as AWS from "@alchemy.run/aws";
import {
  AWS_ENDPOINT_URL,
  AWS_SERVICE_ENDPOINTS,
  AWS_SERVICE_ENDPOINTS_ENV_VAR,
  AWSEnvironment,
} from "@alchemy.run/aws/Environment";
import { describe, expect, it } from "@alchemy.run/test";
import { Endpoint } from "@distilled.cloud/aws";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { AlchemyContext } from "alchemy/AlchemyContext";
import { ArtifactStore, createArtifactStore } from "alchemy/Artifacts";
import { AuthProviders } from "alchemy/Auth/AuthProvider";
import { ProfileStoreLive } from "alchemy/Auth/Profile";
import { findProvider } from "alchemy/Provider";
import { Stack } from "alchemy/Stack";
import { Stage } from "alchemy/Stage";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Context from "effect/Context";
import { layerWebCrypto } from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import * as Layer from "effect/Layer";
import * as Redacted from "effect/Redacted";
import * as Result from "effect/Result";

const local = {
  accountId: "100000000042",
  region: "eu-west-1",
  endpoint: "http://floci.test:4566",
};
const sesEndpoint = "http://mail.test:8800/ses";

const offlineClient = (requests: string[]) =>
  HttpClient.make((request, url) =>
    Effect.sync(() => {
      requests.push(`${request.method} ${url.href}`);
      if (request.headers["x-amz-target"] === "AmazonSQS.ListQueues") {
        return HttpClientResponse.fromWeb(request, Response.json({ QueueUrls: [] }));
      }
      if (request.method === "GET" && url.pathname.endsWith("/v2/email/account")) {
        return HttpClientResponse.fromWeb(request, Response.json({ SendingEnabled: true }));
      }
      if (request.headers["content-type"]?.startsWith("application/x-www-form-urlencoded")) {
        return HttpClientResponse.fromWeb(
          request,
          new Response(
            "<ListReceiptRuleSetsResponse><ListReceiptRuleSetsResult>" +
              "<RuleSets><member><Name>inbound</Name></member></RuleSets>" +
              "</ListReceiptRuleSetsResult></ListReceiptRuleSetsResponse>",
          ),
        );
      }
      throw new Error(`Unexpected AWS request: ${request.method} ${url.href}`);
    }),
  );

const stackServices = (dev: boolean, requests: string[] = []) =>
  Layer.mergeAll(
    Layer.succeed(AuthProviders, {}),
    Layer.sync(ArtifactStore, createArtifactStore),
    Layer.succeed(Stage, "test"),
    Layer.succeed(Stack, {
      name: "test",
      stage: "test",
      resources: {},
      bindings: {},
      actions: {},
    }),
    Layer.succeed(AlchemyContext, {
      dev,
      adopt: false,
      dotAlchemy: ".alchemy",
    }),
    Layer.succeed(
      AWSEnvironment,
      Effect.succeed({
        accountId: "123456789012",
        region: "us-east-1",
        credentials: Effect.succeed({
          accessKeyId: Redacted.make("offline"),
          secretAccessKey: Redacted.make("offline"),
          sessionToken: undefined,
          region: "us-east-1",
        }),
      }),
    ),
    Layer.succeed(HttpClient.HttpClient, offlineClient(requests)),
    ConfigProvider.layer(ConfigProvider.fromUnknown({ ALCHEMY_DEV: "1" })),
    ProfileStoreLive,
  ).pipe(Layer.provideMerge(Layer.mergeAll(NodeServices.layer, layerWebCrypto)));

const runtimeEnv = (env: Record<string, string>) =>
  Effect.provideService(ConfigProvider.ConfigProvider, ConfigProvider.fromEnv({ env }));

describe("AWS service endpoints", { tags: ["unit", "provider:aws"] }, () => {
  it.effect("scopes both SES APIs to the local mail endpoint and defaults to the gateway", () =>
    Effect.gen(function* () {
      for (const [profile, mail] of [
        [{ ...local, sesEndpoint }, sesEndpoint],
        [local, local.endpoint],
      ] as const) {
        const requests: string[] = [];
        yield* Effect.gen(function* () {
          expect(yield* AWSEnvironment.current).toMatchObject({ ...local, emulator: true });
          const rules = yield* findProvider(AWS.SES.ReceiptRuleSet);
          const account = yield* findProvider(AWS.SES.AccountSettings);
          const queues = yield* findProvider(AWS.SQS.Queue);
          expect(yield* rules.list()).toEqual([{ ruleSetName: "inbound" }]);
          expect(yield* account.list()).toMatchObject([{ sendingEnabled: true }]);
          yield* queues.list();

          // A remote resource in the same dev stack still uses the live AWS environment.
          const remote = yield* findProvider(AWS.SES.AccountSettings, "live");
          yield* remote.list();
        }).pipe(
          Effect.provide(AWS.providers({ local: profile })),
          Effect.provide(stackServices(true, requests)),
        );
        expect(requests).toEqual([
          `POST ${mail}/`,
          `GET ${mail}/v2/email/account`,
          `POST ${local.endpoint}/`,
          "GET https://email.us-east-1.amazonaws.com/v2/email/account",
        ]);
      }
    }),
  );

  it.effect("ignores local endpoints on deploy even when ALCHEMY_DEV is set", () =>
    Effect.gen(function* () {
      const requests: string[] = [];
      yield* Effect.gen(function* () {
        expect((yield* AWSEnvironment.current).accountId).toBe("123456789012");
        const account = yield* findProvider(AWS.SES.AccountSettings);
        yield* account.list();
      }).pipe(
        Effect.provide(AWS.providers({ local: { ...local, sesEndpoint } })),
        Effect.provide(stackServices(false, requests)),
      );
      expect(requests).toEqual(["GET https://email.us-east-1.amazonaws.com/v2/email/account"]);
    }),
  );

  it.effect("memoizes a configured production provider layer within the same scope", () =>
    Effect.gen(function* () {
      const providers = AWS.providers({ local: { ...local, sesEndpoint } });
      const memoMap = Layer.makeMemoMapUnsafe();
      const scope = yield* Effect.scope;
      const first = yield* Layer.buildWithMemoMap(providers, memoMap, scope);
      const second = yield* Layer.buildWithMemoMap(providers, memoMap, scope);
      expect(Context.get(first, AWS.Providers)).toBe(Context.get(second, AWS.Providers));
    }).pipe(Effect.provide(stackServices(false))),
  );
});

describe("AWS runtime endpoint config", { tags: ["unit", "provider:aws"] }, () => {
  it.effect("decodes the global and per-service runtime endpoints", () =>
    Effect.gen(function* () {
      expect(yield* AWS_ENDPOINT_URL).toBe("http://gateway.local");
      expect(yield* AWS_SERVICE_ENDPOINTS).toEqual({
        ses: "http://ses.local",
        sesv2: "http://ses.local",
      });
    }).pipe(
      runtimeEnv({
        AWS_ENDPOINT_URL: "http://gateway.local",
        [AWS_SERVICE_ENDPOINTS_ENV_VAR]: JSON.stringify({
          ses: "http://ses.local",
          sesv2: "http://ses.local",
        }),
      }),
    ),
  );

  it.effect("resolves undefined when unset", () =>
    Effect.gen(function* () {
      expect(yield* AWS_ENDPOINT_URL).toBeUndefined();
      expect(yield* AWS_SERVICE_ENDPOINTS).toBeUndefined();
    }).pipe(runtimeEnv({})),
  );

  it.effect("keeps application service endpoints separate from the runtime SDK gateway", () =>
    Effect.gen(function* () {
      expect(yield* yield* Endpoint.Endpoint).toBe("http://gateway.local");
    }).pipe(
      Effect.provide(Endpoint.fromEnv()),
      runtimeEnv({
        AWS_ENDPOINT_URL: "http://gateway.local",
        [AWS_SERVICE_ENDPOINTS_ENV_VAR]: '{"sesv2":"http://ses.local"}',
      }),
    ),
  );

  for (const malformed of ["not json", "[]", '{"ses":""}', '{"ses":1}']) {
    it.effect(`rejects malformed service endpoints: ${malformed}`, () =>
      Effect.gen(function* () {
        const result = yield* Effect.result(AWS_SERVICE_ENDPOINTS);
        expect(Result.isFailure(result)).toBe(true);
      }).pipe(runtimeEnv({ [AWS_SERVICE_ENDPOINTS_ENV_VAR]: malformed })),
    );
  }
});
