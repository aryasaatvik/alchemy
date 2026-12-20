# Samva’s Alchemy integration

`samva/integration` supplies Samva’s pinned Alchemy distribution. Samva installs core, provider,
runtime, AI and Pi, and SDK archives as one dependency closure. The Distilled gitlink matches upstream Alchemy. The SDKs come from alchemy-run/distilled.

| Surface | Integration behavior |
| --- | --- |
| Distribution | The packer builds publishable archives and records their SHA-256 digests, Alchemy commit, Distilled gitlink and input fingerprints. |
| AWS durable execution | Workflow start receipts, execution references, callback and result encodings, and durable handles preserve existing executions. Lambda pins each numbered runtime before promoting its alias. |
| Lambda and local AWS | The fork carries IAM policy compaction, environment-size validation and exact, revision-aware Lambda URL grant reconciliation. Upstream owns layer deferral and failed-create cleanup. Provider sessions carry the local gateway and Lambda placement. Only the local SES and SESv2 providers use `local.sesEndpoint`. Lambda clients scope their own endpoints from `AWS_SERVICE_ENDPOINTS` using Distilled’s `Endpoint.of`. Scoped Cloudflare bindings carry their account into Lambda. |
| Core and CLI | The CLI supports a configurable data directory, immutable compilation and watch control. Apply revisits planned noops after dependency outputs change and checks ownership before promotion. Bundling preserves runtime references and captured config. |
| Artifacts | Local bindings share a disk-backed namespace host and loopback Git listener across Worker reloads. When set, `ALCHEMY_ARTIFACTS_GIT_PORT` must be available. `Alchemy.remote()` selects a preview bridge that preserves typed errors and uses one RPC session per operation. Local storage is keyed by namespace. Samva owns its stage and repository cleanup. |
| Vite and Workers | A Vite config loaded again during a build inherits that build’s Cloudflare options. A build-only prerender Worker serves the preview and stays outside deploy output. Local dev supports synthetic asset URLs and retries timed-out preview prefetches on demand. Upstream owns named WorkerEntrypoint classes, cached import lifetimes, ports, Worker lifecycle and WebSocket handling. `Website.Vite` accepts an Effect implementation for Worker bindings, queue consumers, cron, Durable Objects and native Workflows alongside framework SSR. The Workers Vitest plugin serves Alchemy’s generated Effect bundle with hosted classes and SQL migrations. Container runtimes resolve their platform modules on read, so a Vite module runner under Bun can evaluate them. |
| Cloudflare configuration | AI Gateway exposes `byokOnly`. Flagship preserves live rules when `rules` is omitted and clears them when passed an empty array. Zone lookup follows upstream. DNS name and type edit in place, and moving a record to a new zone replaces it. A modular Durable Object's `make` accepts methods that require the runtime context, state and scope the host gives every call, while callers keep the declared shape. |
| Pi and AI | Pi answers keep the provider's response id and model, uncached input, OpenRouter's billed cost, thinking signatures and Effect AI error details, and an `error` finish stays an error, as does a stream that ends without a finish part. Upstream replays redeclared tools and provider metadata. The adapter still reads signatures saved by earlier versions. A model whose options set `reasoning` receives the conversation's level as `AI.ThinkingLevel`. Tools can end the run (`AI.endRun`), attach details (`AI.toolDetails`), limit their output and read Pi's task id. `Pi.Harness` passes `prepare` and `onReport` to Pi, takes an `alarmSlice` that bounds how long one alarm of an evictable instance works before it re-arms, arms an evictable instance's wake before each write to Pi and fails the write or the wake when the wake cannot be stored, and extensions may add untagged sections and a `beforeCompact` hook. `replaceExtensionTools` swaps an extension's discovered tools between turns, and `ModelRequest` gives the model call Pi's source messages, session id and abort signal. Acorn loads only when a code mode layer builds, so a Worker importing AI or Pi does not evaluate it at startup; `programBody` moved from the package root to `@alchemy.run/ai/CodeModeProgram`. A `beforeRequest` hook may return `Pi.stop(reason)` to end the run before its request is sent, as `Conversation.abort()` would; the reason is logged, not stored. A conversation's `contextWindow` (in `createConversation`, `root`, `fork` and `configure`) replaces its model's window for compaction; Pi keeps it in the conversation's model reference, so it survives an eviction. `beforeRequest`, `afterResponse` and `onYield` hooks and `ModelRequest.conversation` name the conversation they run for: its name, or its id as a string for one without (the root is `"1"`); the harness keeps names in memory, so no model call reads them. For a model that takes images, a tool result's images follow the run's tool results as a user message, which Anthropic Messages, OpenAI Responses and OpenRouter chat completions all accept. |
| Cloudflare Queues | Effect consumers preserve individual acknowledgements and delayed retries, and can retry untouched messages even when the handler succeeds. |

## Refresh the distribution

1. Select an upstream commit and preserve the current producer commit. Compare the carried
   behavior against upstream. Port it in dependency order, record each old commit’s disposition in
   the delivery ledger, and review the range diff. Verify retrieval of the pinned Distilled gitlink.
2. Run workspace typecheck, owning provider and runtime suites, and compatibility fixtures for
   stored state and in-flight executions.
3. Pack with the Bun, Node and pnpm versions in the producer manifest. Consumer verification
   installs the archives in fresh directories and exercises declarations and runtime imports.
   Both probes share a temporary Bun install cache that is removed on success or failure.

   ```sh
   mise x bun@1.4.4 node@24 pnpm@12.15.0 -- bun run pack:integration -- --verify consumer
   ```

4. Install the receipt’s complete set as `file:` catalog entries and overrides in a disposable
   Samva copy. Run the affected builds, tests and typechecks. Verify deploy output for builds with
   extra Worker environments.
5. With publication approval, inspect the collection with `checkpoint:integration -- --dry-run`,
   then run `checkpoint:integration` from the reviewed producer commit. Verify immutable filenames,
   digests and downloadable bytes against the receipt.
6. Repin Samva’s catalog and overrides together to the verified URLs and regenerate `bun.lock`.
   Verify state conversion, resource identity and version promotion in the Samva deployment plan
   before applying the repin.
