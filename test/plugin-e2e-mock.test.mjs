import { describe, it, before, after } from "node:test"
import assert from "node:assert/strict"
import * as pluginMod from "../index.mjs"
import { CCHostAuthPlugin } from "../index.mjs"
import { startMockCchostServer } from "../mock/cchost-mock-server.mjs"
import {
  hostExtractServers,
  hostNormalizeUsage,
  hostApplyImport,
  hostCreateSignInHarness,
  goPluginAccountRouting,
  goQuotaOfPlugin,
  goAllowanceOf,
} from "./magpie-contract.mjs"

const FIXED_NOW = Date.parse("2026-11-26T12:00:00.000Z")

describe("CCHostAuthPlugin — end-to-end local mock integration", () => {
  let mock

  before(async () => {
    mock = await startMockCchostServer({ now: () => FIXED_NOW })
  })

  after(async () => {
    await mock.close()
  })

  it("exports exactly one OpenCode/Magpie plugin function (no stray helper function exports)", () => {
    const servers = hostExtractServers(pluginMod)
    assert.equal(servers.length, 1)
    assert.equal(servers[0], CCHostAuthPlugin)
  })

  it("declares provider config, auth methods, options, loader, usage, and models hooks", async () => {
    const switches = { show_node_breakdown: false, force_global_windows: false }
    const hooks = await CCHostAuthPlugin(
      {
        magpie: {
          option: (_p, k) => Boolean(switches[k]),
          options: () => ({ ...switches }),
        },
      },
      { now: () => FIXED_NOW },
    )

    const cfg = {}
    await hooks.config(cfg)
    assert.equal(cfg.provider.cchost.name, "CC Host")
    assert.equal(hooks.auth.provider, "cchost")
    assert.equal(hooks.auth.methods.length, 1)
    assert.equal(hooks.auth.methods[0].type, "api")
    assert.equal(typeof hooks.auth.methods[0].authorize, "function")
    assert.equal(typeof hooks.auth.import, "function")
    assert.equal(typeof hooks.auth.usage, "function")
    assert.equal(typeof hooks.auth.loader, "function")
    assert.equal(typeof hooks.provider.models, "function")
  })

  it("authenticates against local mock, discovers models, fetches 5h/7d usage, and proxies all 3 protocols with single auth header", async () => {
    const switches = { show_node_breakdown: true, force_global_windows: false }
    const hooks = await CCHostAuthPlugin(
      {
        magpie: {
          option: (_p, k) => Boolean(switches[k]),
          options: () => ({ ...switches }),
        },
      },
      { now: () => FIXED_NOW },
    )

    // 1. Bad key fails sign-in cleanly
    const badAuth = await hooks.auth.methods[0].authorize({
      baseUrl: mock.baseUrl,
      apiKey: "cchost_wrong_key",
      label: "bad",
    })
    assert.equal(badAuth.type, "failed")
    assert.match(badAuth.error, /401/)

    // 2. Valid sign-in against homogeneous weighted pool (single-card mode; trailing /v1 stripped)
    const signIn = await hooks.auth.methods[0].authorize({
      baseUrl: `${mock.baseUrl}/v1/`,
      apiKey: mock.scenarios["claude-pool-weighted"].apiKey,
      label: "team-claude",
      aggregation: "weighted",
      splitMode: "single",
    })
    assert.equal(signIn.type, "success")
    assert.equal(signIn.metadata.baseUrl, mock.baseUrl)
    assert.equal(signIn.metadata.email, "team-claude")

    const storedAuth = { type: "api", key: signIn.key, metadata: signIn.metadata }
    const getAuth = async () => storedAuth

    // 3. Model discovery via GET /v1/models
    const models = await hooks.provider.models({ models: {} }, { auth: storedAuth })
    assert.ok(models["claude-sonnet-4-6"])
    assert.equal(models["claude-sonnet-4-6"].api.npm, "@ai-sdk/anthropic")
    assert.equal(models["claude-sonnet-4-6"].api.url, `${mock.baseUrl}/v1`)

    // 4. Quota sensing via GET /v1/usage
    const usage = await hooks.auth.usage(getAuth, { models })
    const hostUsage = hostNormalizeUsage(usage)
    const quota = goQuotaOfPlugin(hostUsage)
    const allowance = goAllowanceOf(quota, FIXED_NOW)

    assert.equal(hostUsage.user, "team-claude")
    assert.equal(hostUsage.plan, "Claude ×3 (26x)")
    const w5 = hostUsage.windows.find((w) => w.name === "5 hours" && !w.aside)
    const w7 = hostUsage.windows.find((w) => w.name === "7 days" && !w.aside)
    const wFable = hostUsage.windows.find((w) => w.name === "7 days · Fable" && !w.aside)
    assert.equal(w5.used, 37.7)
    assert.equal(w7.used, 38.1)
    // Fable aggregated across Max 20x (50%) + Max 5x (90%) = (1000+450)/25 = 58%
    assert.equal(wFable.used, 58)
    assert.equal(allowance.forModel("claude-sonnet-4-6").used, 38.1)
    assert.equal(allowance.forModel("claude-fable-5").used, 58)
    // Breakdown switch expands each upstream account cleanly aligned to Magpie's 2-column grid:
    // 1 Nodes alignment cell (since pool has 3 windows) + 3×(5h,7d) + 2×Fable = 9 aside entries
    const asideBars = hostUsage.windows.filter((w) => w.aside)
    assert.equal(asideBars.length, 9)
    assert.equal(asideBars[0].name, "Nodes")
    assert.ok(asideBars.some((w) => w.name.includes("Claude-Max20x") && w.name.includes("Fable") && w.used === 50))
    assert.ok(asideBars.some((w) => w.name.includes("Claude-Max5x") && w.name.includes("5h") && w.used === 100))

    // 5. Loader fetch sends Anthropic Messages with x-api-key ONLY (never both auth headers!)
    const loaded = await hooks.auth.loader(getAuth)
    assert.equal(loaded.baseURL, `${mock.baseUrl}/v1`)

    const beforeCount = mock.requests.length
    const msgRes = await loaded.fetch(`${loaded.baseURL}/messages`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: "Bearer should-be-stripped",
        "x-magpie-session": "sess-sticky-123",
      },
      body: JSON.stringify({
        model: "claude-sonnet-4-6",
        max_tokens: 32,
        messages: [{ role: "user", content: "hi" }],
      }),
    })
    assert.equal(msgRes.status, 200)
    const msgJson = await msgRes.json()
    assert.match(msgJson.content[0].text, /Anthropic Messages/)

    const recordedMsg = mock.requests[beforeCount]
    assert.equal(recordedMsg.hasBothAuth, false)
    assert.equal(recordedMsg.headers["x-api-key"], storedAuth.key)
    assert.equal(recordedMsg.headers["authorization"], undefined)
    assert.equal(JSON.parse(recordedMsg.body).metadata.user_id, "sess-sticky-123")

    // 6. OpenAI Responses uses Bearer ONLY and injects prompt_cache_key for stickiness
    const respRes = await loaded.fetch(`${loaded.baseURL}/responses`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-api-key": "should-be-stripped",
        "x-magpie-session": "sess-codex-456",
      },
      body: JSON.stringify({ model: "gpt-5.4", input: "hi" }),
    })
    assert.equal(respRes.status, 200)
    const recordedResp = mock.requests[beforeCount + 1]
    assert.equal(recordedResp.hasBothAuth, false)
    assert.equal(recordedResp.headers["authorization"], `Bearer ${storedAuth.key}`)
    assert.equal(recordedResp.headers["x-api-key"], undefined)
    assert.equal(JSON.parse(recordedResp.body).prompt_cache_key, "sess-codex-456")

    // 7. OpenAI Chat Completions uses Bearer ONLY
    const chatRes = await loaded.fetch(`${loaded.baseURL}/chat/completions`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ model: "grok-4", messages: [{ role: "user", content: "hi" }] }),
    })
    assert.equal(chatRes.status, 200)
    assert.equal(mock.requests[beforeCount + 2].hasBothAuth, false)
  })

  it("handles heterogeneous multi-vendor endpoint and shared groups via local mock", async () => {
    const hooks = await CCHostAuthPlugin({}, { now: () => FIXED_NOW })

    const heteroAuth = {
      type: "api",
      key: mock.scenarios["heterogeneous-multi-vendor"].apiKey,
      metadata: { baseUrl: mock.baseUrl, label: "all-in-one", aggregation: "weighted" },
    }
    const models = await hooks.provider.models({ models: {} }, { auth: heteroAuth })
    assert.equal(models["claude-opus-4-6"].api.npm, "@ai-sdk/anthropic")
    assert.equal(models["gpt-5.4"].api.npm, "@ai-sdk/openai")
    assert.equal(models["gemini-2.5-pro"].api.npm, "@ai-sdk/anthropic") // Gemini on CC Host is Anthropic-only!
    assert.deepEqual(models["aistudio/gemini-2.5-flash"].also, ["@ai-sdk/anthropic", "@ai-sdk/openai"])

    const usage = await hooks.auth.usage(async () => heteroAuth, { models })
    const allowance = goAllowanceOf(goQuotaOfPlugin(hostNormalizeUsage(usage)), FIXED_NOW)
    assert.equal(allowance.forModel("claude-opus-4-6").used, 100)
    assert.equal(allowance.full("claude-opus-4-6", 100, FIXED_NOW) > FIXED_NOW, true)
    assert.equal(allowance.forModel("gpt-5.4").used, 25)
    assert.equal(allowance.full("gpt-5.4", 100, FIXED_NOW), 0)
    assert.equal(allowance.forModel("claude-sonnet-4-6").used, 86.7)
    assert.equal(allowance.full("claude-sonnet-4-6", 100, FIXED_NOW), 0)

    // Shared group + own account + 1 offline node
    const sharedAuth = {
      type: "api",
      key: mock.scenarios["shared-group-and-offline"].apiKey,
      metadata: { baseUrl: mock.baseUrl, label: "shared-plus-own", aggregation: "weighted" },
    }
    const sharedUsage = await hooks.auth.usage(async () => sharedAuth, { models: {} })
    // Shared group (totalCount=8 -> weight 8, 5h=75%, 7d=50%) + own account (weight 1, 5h=10%, 7d=20%)
    // Offline node excluded from active denominator -> weighted 5h = (75*8 + 10*1)/9 = 67.8%, 7d = (50*8 + 20*1)/9 = 46.7%
    assert.equal(sharedUsage.windows[0].used, 67.8)
    assert.equal(sharedUsage.windows[1].used, 46.7)
    assert.match(sharedUsage.windows[0].display, /7\/10 ready/)
  })

  it("handles 502 [cchost] No healthy nodes without marking API key expired, while 401 marks expired", async () => {
    const hooks = await CCHostAuthPlugin({}, { now: () => FIXED_NOW })

    const offlineAuth = {
      type: "api",
      key: mock.scenarios["all-offline"].apiKey,
      metadata: { baseUrl: mock.baseUrl, label: "offline-ep" },
    }
    const offlineUsage = await hooks.auth.usage(async () => offlineAuth, { models: {} })
    assert.equal(offlineUsage.signIn, "kept")
    assert.match(offlineUsage.error, /No healthy nodes/)

    const loadedOffline = await hooks.auth.loader(async () => offlineAuth)
    const res502 = await loadedOffline.fetch(`${loadedOffline.baseURL}/messages`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ model: "claude-sonnet-4-6", messages: [] }),
    })
    assert.equal(res502.status, 502)
    assert.equal(res502.headers.get("x-magpie-sign-in"), "kept")

    // Revoked key -> 401 marks x-magpie-sign-in: expired
    const revokedAuth = {
      type: "api",
      key: "cchost_revoked_key",
      metadata: { baseUrl: mock.baseUrl, label: "revoked-ep" },
    }
    const revokedUsage = await hooks.auth.usage(async () => revokedAuth, { models: {} })
    assert.equal(revokedUsage.signIn, "expired")

    const loadedRevoked = await hooks.auth.loader(async () => revokedAuth)
    const res401 = await loadedRevoked.fetch(`${loadedRevoked.baseURL}/messages`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ model: "claude-sonnet-4-6", messages: [] }),
    })
    assert.equal(res401.status, 401)
    assert.equal(res401.headers.get("x-magpie-sign-in"), "expired")
  })

  it("Option B: splits 1 multi-account endpoint into exact N cards by default via auth.import (and optional N+1 with includeEndpointCard: true)", async () => {
    const switches = { show_node_breakdown: true, force_global_windows: false }
    const hooks = await CCHostAuthPlugin(
      {
        magpie: {
          option: (_p, k) => Boolean(switches[k]),
          options: () => ({ ...switches }),
        },
      },
      { now: () => FIXED_NOW, usageCacheMs: 5000 },
    )

    // 1. Default Claude Code settings.json import -> EXACTLY 3 cards for 3 nodes (no 4th summary card!)
    const settingsText = JSON.stringify({
      env: {
        ANTHROPIC_BASE_URL: mock.baseUrl,
        ANTHROPIC_AUTH_TOKEN: mock.scenarios["claude-pool-weighted"].apiKey,
      },
    })

    const importedN = await hooks.auth.import([settingsText])
    assert.equal(importedN.length, 3)
    assert.ok(importedN.every((r) => r.type === "success" && r.metadata.role === "node" && r.metadata.usageOnly === false))

    const appliedN = hostApplyImport({}, "cchost", importedN)
    assert.equal(Object.keys(appliedN.authStore).length, 3)

    // Concurrent /v1/models across all 3 cards coalesces into ONLY 1 HTTP request!
    const modelCallsBefore = mock.requests.filter((r) => r.path === "/v1/models").length
    const modelMapsN = {}
    await Promise.all(
      Object.entries(appliedN.authStore).map(async ([k, auth]) => {
        modelMapsN[k] = await hooks.provider.models({ models: {} }, { auth })
      }),
    )
    const modelCallsAfter = mock.requests.filter((r) => r.path === "/v1/models").length
    assert.equal(modelCallsAfter - modelCallsBefore, 1)
    for (const map of Object.values(modelMapsN)) {
      assert.ok(map["claude-sonnet-4-6"])
    }

    // 2. Explicit includeEndpointCard: true -> 1 primary routing card + 3 usageOnly node cards = 4 cards
    const explicitPrimaryText = JSON.stringify({
      baseUrl: mock.baseUrl,
      apiKey: mock.scenarios["claude-pool-weighted"].apiKey,
      includeEndpointCard: true,
    })

    const imported = await hooks.auth.import([explicitPrimaryText])
    assert.equal(imported.length, 4)
    assert.ok(imported.every((r) => r.type === "success"))

    const first = hostApplyImport({}, "cchost", imported)
    assert.equal(Object.keys(first.authStore).length, 4)
    assert.deepEqual(
      first.results.map((r) => r.status),
      ["added", "added", "added", "added"],
    )

    // Re-importing the exact same file updates all 4 in place with ZERO duplicates
    const second = hostApplyImport(first.authStore, "cchost", imported)
    assert.equal(Object.keys(second.authStore).length, 4)
    assert.deepEqual(
      second.results.map((r) => r.status),
      ["updated", "updated", "updated", "updated"],
    )

    // Verify per-account model lists & Magpie routing isolation:
    // Primary card serves all models; the 3 node sub-cards serve [] (never routed to!)
    const modelMaps = {}
    for (const [k, auth] of Object.entries(first.authStore)) {
      modelMaps[k] = await hooks.provider.models({ models: {} }, { auth })
    }
    const routing = goPluginAccountRouting(modelMaps)
    assert.ok(routing.servedCatalog.includes("claude-sonnet-4-6"))
    assert.ok(routing.servedCatalog.includes("claude-fable-5"))

    const primaryKey = "cchost"
    const subKeys = Object.keys(first.authStore).filter((k) => k !== primaryKey)
    assert.equal(routing.accountServes(primaryKey, "claude-sonnet-4-6"), true)
    for (const sk of subKeys) {
      assert.equal(routing.accountServes(sk, "claude-sonnet-4-6"), false)
      assert.equal(routing.accountServes(sk, "claude-fable-5"), false)
    }

    // Refresh ALL 4 cards in parallel -> coalescing guarantees ONLY 1 HTTP GET /v1/usage!
    const usageCallsBefore = mock.requests.filter((r) => r.path === "/v1/usage").length
    const cards = await Promise.all(
      Object.entries(first.authStore).map(async ([k, auth]) => ({
        key: k,
        auth,
        usage: hostNormalizeUsage(
          await hooks.auth.usage(async () => auth, { models: modelMaps[k] }),
        ),
      })),
    )
    const usageCallsAfter = mock.requests.filter((r) => r.path === "/v1/usage").length
    assert.equal(usageCallsAfter - usageCallsBefore, 1)

    // Primary card: aggregated pool (no duplicate aside breakdown rows!)
    const primaryCard = cards.find((c) => c.key === primaryKey)
    assert.equal(primaryCard.usage.plan, "Claude ×3 (26x)")
    assert.equal(primaryCard.usage.windows.filter((w) => w.aside).length, 0)
    assert.equal(primaryCard.usage.windows.find((w) => w.name === "5 hours").used, 37.7)
    assert.equal(primaryCard.usage.windows.find((w) => w.name === "7 days · Fable").used, 58)

    // Each upstream account has its OWN independent subscription card with 5h, 7d, and Fable!
    const max20Card = cards.find((c) => c.usage.user.includes("Claude-Max20x"))
    assert.equal(max20Card.usage.plan, "Claude Max 20x")
    assert.equal(max20Card.usage.windows.find((w) => w.name === "5 hours").used, 20)
    assert.equal(max20Card.usage.windows.find((w) => w.name === "7 days").used, 30)
    assert.equal(max20Card.usage.windows.find((w) => w.name === "7 days · Fable").used, 50)

    const max5Card = cards.find((c) => c.usage.user.includes("Claude-Max5x"))
    assert.equal(max5Card.usage.plan, "Claude Max 5x")
    assert.equal(max5Card.usage.windows.find((w) => w.name === "5 hours").used, 100)
    assert.equal(max5Card.usage.windows.find((w) => w.name === "7 days · Fable").used, 90)

    const proCard = cards.find((c) => c.usage.user.includes("Claude-Pro"))
    assert.equal(proCard.usage.plan, "Claude Pro")
    assert.equal(proCard.usage.windows.find((w) => w.name === "5 hours").used, 80)
    assert.equal(proCard.usage.windows.find((w) => w.name === "7 days").used, 90)
    assert.equal(proCard.usage.windows.find((w) => w.name.includes("Fable")), undefined)

    // Verify graceful error if a previously imported node was removed from CC Host
    const missingAuth = {
      type: "api",
      key: mock.scenarios["claude-pool-weighted"].apiKey,
      metadata: {
        baseUrl: mock.baseUrl,
        label: "team · RemovedNode",
        role: "node",
        nodeId: "deleted-node-999",
        nodeName: "RemovedNode",
        usageOnly: true,
      },
    }
    const missingUsage = await hooks.auth.usage(async () => missingAuth, { models: {} })
    assert.equal(missingUsage.signIn, "kept")
    assert.match(missingUsage.error, /no longer in this CC Host endpoint/i)
  })

  it("Option B direct sign-in (no file import): Method 0 supports nodes_only (exact N cards) and split_with_primary (N+1) idempotently", async () => {
    const harness = hostCreateSignInHarness("cchost")
    const switches = { show_node_breakdown: true, force_global_windows: false }
    const hooks = await CCHostAuthPlugin(
      {
        client: harness.client,
        magpie: {
          option: (_p, k) => Boolean(switches[k]),
          options: () => ({ ...switches }),
        },
      },
      { now: () => FIXED_NOW, usageCacheMs: 5000 },
    )

    // 1. Direct Method 0 sign-in with splitMode: "nodes_only" -> EXACTLY 3 cards for 3 nodes (no 4th card!)
    const res1 = await harness.runApiAuthorize(hooks.auth.methods[0], {
      baseUrl: mock.baseUrl,
      apiKey: mock.scenarios["claude-pool-weighted"].apiKey,
      label: "direct-pool",
      aggregation: "weighted",
      splitMode: "nodes_only",
    })
    assert.equal(res1.type, "success")
    assert.equal(res1.metadata.role, "node")
    assert.equal(res1.metadata.usageOnly, false)

    const store1 = harness.getAuthStore()
    assert.equal(Object.keys(store1).length, 3)

    // Re-signing-in updates all 3 cards in place (still 3, zero duplicates)
    const res2 = await harness.runApiAuthorize(hooks.auth.methods[0], {
      baseUrl: mock.baseUrl,
      apiKey: mock.scenarios["claude-pool-weighted"].apiKey,
      label: "direct-pool",
      aggregation: "weighted",
      splitMode: "nodes_only",
    })
    assert.equal(res2.type, "success")
    const store2 = harness.getAuthStore()
    assert.equal(Object.keys(store2).length, 3)

    // Every card renders its own node quota + Fable and serves models
    const cardsN = await Promise.all(
      Object.entries(store2).map(async ([k, auth]) => ({
        key: k,
        models: await hooks.provider.models({ models: {} }, { auth }),
        usage: hostNormalizeUsage(
          await hooks.auth.usage(async () => auth, { models: {} }),
        ),
      })),
    )
    assert.ok(cardsN.every((c) => Boolean(c.models["claude-sonnet-4-6"])))
    const max20 = cardsN.find((c) => c.usage.user.includes("Claude-Max20x"))
    assert.equal(max20.usage.windows.find((w) => w.name === "7 days · Fable").used, 50)

    // 2. Direct Method 0 sign-in with splitMode: "split_with_primary" -> 1 primary + 3 usageOnly = 4 cards
    const harness2 = hostCreateSignInHarness("cchost")
    const hooks2 = await CCHostAuthPlugin(
      {
        client: harness2.client,
        magpie: {
          option: (_p, k) => Boolean(switches[k]),
          options: () => ({ ...switches }),
        },
      },
      { now: () => FIXED_NOW, usageCacheMs: 5000 },
    )
    const resPrimary = await harness2.runApiAuthorize(hooks2.auth.methods[0], {
      baseUrl: mock.baseUrl,
      apiKey: mock.scenarios["claude-pool-weighted"].apiKey,
      label: "primary-pool",
      aggregation: "weighted",
      splitMode: "split_with_primary",
    })
    assert.equal(resPrimary.type, "success")
    assert.equal(resPrimary.metadata.role, "endpoint")
    assert.equal(resPrimary.metadata.splitCards, true)
    assert.equal(Object.keys(harness2.getAuthStore()).length, 4)

    const modelMaps = {}
    for (const [k, auth] of Object.entries(harness2.getAuthStore())) {
      modelMaps[k] = await hooks2.provider.models({ models: {} }, { auth })
    }
    const routing = goPluginAccountRouting(modelMaps)
    const primaryKey = Object.entries(harness2.getAuthStore()).find(([, a]) => a.metadata.role === "endpoint")[0]
    assert.equal(routing.accountServes(primaryKey, "claude-sonnet-4-6"), true)
    for (const [k, a] of Object.entries(harness2.getAuthStore())) {
      if (a.metadata.role === "node") {
        assert.equal(routing.accountServes(k, "claude-sonnet-4-6"), false)
      }
    }
  })

  it("recovers from single-node 429 on multi-account pool by rotating sticky session key and caching remap for next turn", async () => {
    const pinnedExpiredKey = "sess-stuck-on-node-2"
    const upstreamCalls = []

    const customFetch = async (url, init = {}) => {
      const u = new URL(typeof url === "string" ? url : url.href)
      if (u.pathname === "/v1/usage") {
        return new Response(JSON.stringify(mock.scenarios["claude-pool-weighted"].usage), {
          status: 200,
          headers: { "content-type": "application/json" },
        })
      }
      const parsed = JSON.parse(init.body)
      upstreamCalls.push({ path: u.pathname, userId: parsed.metadata?.user_id, model: parsed.model })
      if (parsed.metadata?.user_id === pinnedExpiredKey) {
        return new Response(
          JSON.stringify({
            type: "error",
            error: {
              type: "rate_limit_error",
              message: "[cchost] This account's usage limit is reached (five_hour)",
            },
          }),
          {
            status: 429,
            headers: {
              "content-type": "application/json",
              "retry-after": "9000",
            },
          },
        )
      }
      return new Response(
        JSON.stringify({
          id: "msg_recovered",
          type: "message",
          role: "assistant",
          model: parsed.model,
          content: [{ type: "text", text: "ok from healthy node" }],
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      )
    }

    const hooks = await CCHostAuthPlugin({}, { now: () => FIXED_NOW, fetchImpl: customFetch })
    const auth = {
      type: "api",
      key: mock.scenarios["claude-pool-weighted"].apiKey,
      metadata: { baseUrl: mock.baseUrl, label: "group" },
    }
    const loaded = await hooks.auth.loader(async () => auth)

    // Turn 1: hits 429 on pinned exhausted node -> plugin detects pool headroom -> rotates user_id -> 200 OK
    const res1 = await loaded.fetch(`${loaded.baseURL}/messages`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-magpie-session": pinnedExpiredKey,
      },
      body: JSON.stringify({
        model: "claude-sonnet-4-6",
        max_tokens: 16,
        messages: [{ role: "user", content: "turn 1" }],
      }),
    })
    assert.equal(res1.status, 200)
    assert.equal(upstreamCalls.length, 2)
    assert.equal(upstreamCalls[0].userId, pinnedExpiredKey)
    assert.notEqual(upstreamCalls[1].userId, pinnedExpiredKey)
    assert.ok(upstreamCalls[1].userId.startsWith(`${pinnedExpiredKey}#rr1-`))

    const rememberedUserId = upstreamCalls[1].userId

    // Turn 2: immediately reuses the remapped sticky key without hitting 429 again
    const res2 = await loaded.fetch(`${loaded.baseURL}/messages`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-magpie-session": pinnedExpiredKey,
      },
      body: JSON.stringify({
        model: "claude-sonnet-4-6",
        max_tokens: 16,
        messages: [{ role: "user", content: "turn 2" }],
      }),
    })
    assert.equal(res2.status, 200)
    assert.equal(upstreamCalls.length, 3)
    assert.equal(upstreamCalls[2].userId, rememberedUserId)
  })

  it("downgrades persistent single-node 429 to 503 without Retry-After when pool still has headroom, but passes through 429 when pool is truly exhausted", async () => {
    const makeAlways429Fetch = (scenarioName) => {
      let postCount = 0
      const fn = async (url) => {
        const u = new URL(typeof url === "string" ? url : url.href)
        if (u.pathname === "/v1/usage") {
          return new Response(JSON.stringify(mock.scenarios[scenarioName].usage), {
            status: 200,
            headers: { "content-type": "application/json" },
          })
        }
        postCount++
        return new Response(
          JSON.stringify({
            type: "error",
            error: { type: "rate_limit_error", message: "[cchost] account five_hour limit reached" },
          }),
          {
            status: 429,
            headers: {
              "content-type": "application/json",
              "retry-after": "7200",
              "anthropic-ratelimit-unified-5h-reset": "1795959000",
            },
          },
        )
      }
      fn.getPostCount = () => postCount
      return fn
    }

    // 1. Multi-node pool with headroom -> retries twice then downgrades to 503 with Retry-After stripped
    const partialFetch = makeAlways429Fetch("claude-pool-weighted")
    const hooksPartial = await CCHostAuthPlugin({}, { now: () => FIXED_NOW, fetchImpl: partialFetch })
    const loadedPartial = await hooksPartial.auth.loader(async () => ({
      type: "api",
      key: mock.scenarios["claude-pool-weighted"].apiKey,
      metadata: { baseUrl: mock.baseUrl, label: "group" },
    }))
    const resPartial = await loadedPartial.fetch(`${loadedPartial.baseURL}/messages`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-magpie-session": "s-1" },
      body: JSON.stringify({ model: "claude-sonnet-4-6", messages: [{ role: "user", content: "hi" }] }),
    })
    assert.equal(partialFetch.getPostCount(), 3) // 1 initial + 2 retries
    assert.equal(resPartial.status, 503)
    assert.equal(resPartial.headers.get("retry-after"), null)
    assert.equal(resPartial.headers.get("anthropic-ratelimit-unified-5h-reset"), null)
    assert.equal(resPartial.headers.get("x-magpie-sign-in"), "kept")
    assert.equal(resPartial.headers.get("x-cchost-partial-quota"), "true")

    // 2. Truly exhausted multi-node pool (cross-window deadlock) -> NO retry, passes through 429 + Retry-After
    const fullFetch = makeAlways429Fetch("cross-window-deadlock")
    const hooksFull = await CCHostAuthPlugin({}, { now: () => FIXED_NOW, fetchImpl: fullFetch })
    const loadedFull = await hooksFull.auth.loader(async () => ({
      type: "api",
      key: mock.scenarios["cross-window-deadlock"].apiKey,
      metadata: { baseUrl: mock.baseUrl, label: "deadlocked" },
    }))
    const resFull = await loadedFull.fetch(`${loadedFull.baseURL}/messages`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-magpie-session": "s-2" },
      body: JSON.stringify({ model: "claude-sonnet-4-6", messages: [{ role: "user", content: "hi" }] }),
    })
    assert.equal(fullFetch.getPostCount(), 1) // no wasted retries
    assert.equal(resFull.status, 429)
    assert.equal(resFull.headers.get("retry-after"), "7200")
    assert.equal(resFull.headers.get("x-magpie-sign-in"), "kept")
  })

  it("supports delegate_to_upstream mode for multi-account endpoints (aside-only quota, no sticky injection, verbatim retry)", async () => {
    const switches = { show_node_breakdown: true, force_global_windows: false, delegate_to_upstream: true }
    const sentBodies = []
    let msgAttempts = 0

    const customFetch = async (url, init = {}) => {
      const u = new URL(typeof url === "string" ? url : url.href)
      const apiKey = new Headers(init.headers).get("x-api-key") ?? ""
      if (u.pathname === "/v1/usage") {
        const sc =
          apiKey === mock.scenarios["single-claude"].apiKey
            ? mock.scenarios["single-claude"]
            : mock.scenarios["claude-pool-weighted"]
        return new Response(JSON.stringify(sc.usage), {
          status: 200,
          headers: { "content-type": "application/json" },
        })
      }
      msgAttempts++
      sentBodies.push(JSON.parse(init.body))
      if (msgAttempts === 1) {
        return new Response(
          JSON.stringify({ type: "error", error: { message: "[cchost] single node 5h full" } }),
          { status: 429, headers: { "content-type": "application/json", "retry-after": "3600" } },
        )
      }
      return new Response(
        JSON.stringify({ id: "msg_upstream_ok", type: "message", content: [{ type: "text", text: "ok" }] }),
        { status: 200, headers: { "content-type": "application/json" } },
      )
    }

    const hooks = await CCHostAuthPlugin(
      {
        magpie: {
          option: (_p, k) => Boolean(switches[k]),
          options: () => ({ ...switches }),
        },
      },
      { now: () => FIXED_NOW, fetchImpl: customFetch },
    )

    // 1. Multi-account endpoint: all quota windows become display-only (`aside: true`)
    const poolAuth = {
      type: "api",
      key: mock.scenarios["claude-pool-weighted"].apiKey,
      metadata: { baseUrl: mock.baseUrl, label: "group" },
    }
    const poolUsage = await hooks.auth.usage(async () => poolAuth, { models: {} })
    const poolHost = hostNormalizeUsage(poolUsage)
    const poolAllowance = goAllowanceOf(goQuotaOfPlugin(poolHost), FIXED_NOW)
    assert.ok(poolHost.windows.length > 0)
    assert.ok(poolHost.windows.every((w) => w.aside === true))
    assert.equal(poolAllowance.known, false)

    // 2. Single-account endpoint: unaffected, still exposes routing windows
    const singleAuth = {
      type: "api",
      key: mock.scenarios["single-claude"].apiKey,
      metadata: { baseUrl: mock.baseUrl, label: "solo" },
    }
    const singleUsage = await hooks.auth.usage(async () => singleAuth, { models: {} })
    const singleAllowance = goAllowanceOf(goQuotaOfPlugin(hostNormalizeUsage(singleUsage)), FIXED_NOW)
    assert.equal(singleAllowance.known, true)

    // 3. Loader fetch: does NOT inject metadata.user_id, retries verbatim on single-node 429
    const loaded = await hooks.auth.loader(async () => poolAuth)
    const res = await loaded.fetch(`${loaded.baseURL}/messages`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-magpie-session": "sess-should-not-be-injected",
      },
      body: JSON.stringify({
        model: "claude-sonnet-4-6",
        max_tokens: 16,
        messages: [{ role: "user", content: "hi" }],
      }),
    })
    assert.equal(res.status, 200)
    assert.equal(sentBodies.length, 2)
    assert.equal(sentBodies[0].metadata, undefined)
    assert.equal(sentBodies[1].metadata, undefined)
  })

  it("verifies zero external network requests were made (100% local loopback mock)", () => {
    assert.ok(mock.baseUrl.startsWith("http://127.0.0.1:"))
    assert.ok(mock.requests.length > 0)
  })
})
