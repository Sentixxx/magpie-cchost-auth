import { normalizeBaseUrl } from "./config.mjs"
import { parseCchostUsage } from "./usage-parser.mjs"
import { hasPoolHeadroomForModel } from "./quota-aggregator.mjs"

function combineSignals(signal, timeoutMs) {
  const ctl = new AbortController()
  const timer = setTimeout(
    () => ctl.abort(new Error(`CC Host request timed out after ${timeoutMs}ms`)),
    timeoutMs,
  )
  const onAbort = () => ctl.abort(signal.reason ?? new DOMException("Aborted", "AbortError"))
  if (signal) {
    if (signal.aborted) onAbort()
    else signal.addEventListener("abort", onAbort, { once: true })
  }
  return {
    signal: ctl.signal,
    cleanup() {
      clearTimeout(timer)
      if (signal) signal.removeEventListener("abort", onAbort)
    },
  }
}

async function readErrorMessage(res) {
  try {
    const text = await res.text()
    if (!text) return `HTTP ${res.status}`
    try {
      const json = JSON.parse(text)
      const msg =
        json?.error?.message ??
        json?.message ??
        (typeof json?.error === "string" ? json.error : "")
      if (msg) return String(msg)
    } catch {
      // plain text body
    }
    return text.slice(0, 300)
  } catch {
    return `HTTP ${res.status}`
  }
}

export async function fetchCchostUsage(baseUrl, apiKey, { signal, timeoutMs = 15000, fetchImpl = globalThis.fetch } = {}) {
  const base = normalizeBaseUrl(baseUrl)
  if (!base) throw new Error("CC Host endpoint Base URL is not configured")
  if (!apiKey) throw Object.assign(new Error("CC Host API key is missing"), { signIn: "expired" })

  const { signal: combined, cleanup } = combineSignals(signal, timeoutMs)
  try {
    const res = await fetchImpl(`${base}/v1/usage`, {
      method: "GET",
      headers: {
        "x-api-key": apiKey,
        accept: "application/json",
      },
      signal: combined,
    })

    if (res.status === 401) {
      const msg = await readErrorMessage(res)
      const err = new Error(`CC Host authentication failed (401): ${msg}`)
      err.status = 401
      err.signIn = "expired"
      throw err
    }

    if (!res.ok) {
      const msg = await readErrorMessage(res)
      const err = new Error(`CC Host /v1/usage answered ${res.status}: ${msg}`)
      err.status = res.status
      err.signIn = "kept"
      throw err
    }

    return await res.json()
  } finally {
    cleanup()
  }
}

export async function fetchCchostModels(baseUrl, apiKey, { signal, timeoutMs = 15000, fetchImpl = globalThis.fetch } = {}) {
  const base = normalizeBaseUrl(baseUrl)
  if (!base) throw new Error("CC Host endpoint Base URL is not configured")
  if (!apiKey) throw Object.assign(new Error("CC Host API key is missing"), { signIn: "expired" })

  const { signal: combined, cleanup } = combineSignals(signal, timeoutMs)
  try {
    const res = await fetchImpl(`${base}/v1/models`, {
      method: "GET",
      headers: {
        "x-api-key": apiKey,
        accept: "application/json",
      },
      signal: combined,
    })

    if (res.status === 401) {
      const msg = await readErrorMessage(res)
      const err = new Error(`CC Host authentication failed (401): ${msg}`)
      err.status = 401
      err.signIn = "expired"
      throw err
    }

    if (!res.ok) {
      const msg = await readErrorMessage(res)
      const err = new Error(`CC Host /v1/models answered ${res.status}: ${msg}`)
      err.status = res.status
      err.signIn = "kept"
      throw err
    }

    return await res.json()
  } finally {
    cleanup()
  }
}

/**
 * Create a short-TTL + in-flight coalescing wrapper around `fetchCchostUsage`.
 * When 1 CC Host endpoint is split into N+1 Magpie cards (1 primary endpoint +
 * N per-node cards), Magpie's Usage page refreshes all cards simultaneously;
 * coalescing guarantees only 1 HTTP `GET /v1/usage` request hits CC Host and
 * all sibling cards show a consistent snapshot.
 */
export function createCoalescedUsageFetcher({ ttlMs = 3000, fetchImpl = globalThis.fetch, now = () => Date.now() } = {}) {
  const cache = new Map() // key -> { at, data }
  const inflight = new Map() // key -> Promise

  return async function getUsage(baseUrl, apiKey, opts = {}) {
    const base = normalizeBaseUrl(baseUrl)
    const key = `${base}\0${apiKey}`
    const t = now()

    if (ttlMs > 0) {
      const hit = cache.get(key)
      if (hit && t - hit.at < ttlMs) {
        return hit.data
      }
    }

    const pending = inflight.get(key)
    if (pending) {
      return await pending
    }

    // Do not bind a single caller's abort signal to the shared upstream request
    // when multiple cards coalesce; still honor timeoutMs.
    const p = fetchCchostUsage(base, apiKey, {
      timeoutMs: opts.timeoutMs ?? 15000,
      fetchImpl: opts.fetchImpl ?? fetchImpl,
      signal: opts.shared ? undefined : opts.signal,
    }).then(
      (data) => {
        if (ttlMs > 0) cache.set(key, { at: now(), data })
        inflight.delete(key)
        return data
      },
      (err) => {
        inflight.delete(key)
        throw err
      },
    )

    inflight.set(key, p)
    return await p
  }
}

/**
 * Create a short-TTL + in-flight coalescing wrapper around `fetchCchostModels`
 * so multiple split cards pointing at the same CC Host endpoint share a single
 * `GET /v1/models` request.
 */
export function createCoalescedModelsFetcher({ ttlMs = 3000, fetchImpl = globalThis.fetch, now = () => Date.now() } = {}) {
  const cache = new Map()
  const inflight = new Map()

  return async function getModels(baseUrl, apiKey, opts = {}) {
    const base = normalizeBaseUrl(baseUrl)
    const key = `${base}\0${apiKey}`
    const t = now()

    if (ttlMs > 0) {
      const hit = cache.get(key)
      if (hit && t - hit.at < ttlMs) {
        return hit.data
      }
    }

    const pending = inflight.get(key)
    if (pending) {
      return await pending
    }

    const p = fetchCchostModels(base, apiKey, {
      timeoutMs: opts.timeoutMs ?? 15000,
      fetchImpl: opts.fetchImpl ?? fetchImpl,
      signal: opts.shared ? undefined : opts.signal,
    }).then(
      (data) => {
        if (ttlMs > 0) cache.set(key, { at: now(), data })
        inflight.delete(key)
        return data
      },
      (err) => {
        inflight.delete(key)
        throw err
      },
    )

    inflight.set(key, p)
    return await p
  }
}

const STICKY_REMAP_TTL_MS = 30 * 60 * 1000
const STICKY_REMAP_MAX_ENTRIES = 512
const MAX_SINGLE_NODE_429_RETRIES = 2

function inferBaseUrlFromRequest(parsedUrl) {
  const idx = parsedUrl.pathname.toLowerCase().indexOf("/v1/")
  if (idx >= 0) {
    return normalizeBaseUrl(`${parsedUrl.origin}${parsedUrl.pathname.slice(0, idx)}`)
  }
  return normalizeBaseUrl(parsedUrl.origin)
}

function stripRateLimitCooldownHeaders(headers) {
  const out = new Headers(headers)
  out.delete("retry-after")
  out.delete("retry-after-ms")
  for (const key of [...out.keys()]) {
    const lk = key.toLowerCase()
    if (lk.startsWith("anthropic-ratelimit-") || lk.startsWith("x-ratelimit-")) {
      out.delete(key)
    }
  }
  return out
}

function applyStickyKey(json, { isAnthropicPath, pathname, stickyValue }) {
  if (!json || !stickyValue) return json
  if (isAnthropicPath && !pathname.endsWith("/count_tokens")) {
    return {
      ...json,
      metadata: { ...(json.metadata ?? {}), user_id: stickyValue },
    }
  }
  if (!isAnthropicPath && pathname.endsWith("/responses")) {
    return {
      ...json,
      prompt_cache_key: stickyValue,
    }
  }
  return json
}

function finalizeCchostResponse(res) {
  // Classify sign-in status explicitly for Magpie
  if (res.status === 401) {
    const rh = new Headers(res.headers)
    rh.set("x-magpie-sign-in", "expired")
    return new Response(res.body, {
      status: res.status,
      statusText: res.statusText,
      headers: rh,
    })
  }

  if (res.status === 403 || res.status === 404 || res.status === 429 || res.status >= 500) {
    const rh = new Headers(res.headers)
    if (!rh.has("x-magpie-sign-in")) rh.set("x-magpie-sign-in", "kept")
    return new Response(res.body, {
      status: res.status,
      statusText: res.statusText,
      headers: rh,
    })
  }

  return res
}

/**
 * Create the `fetch` wrapper returned by `auth.loader`:
 * - sends exactly ONE auth header (`x-api-key` for Anthropic `/messages*`,
 *   `Authorization: Bearer` for OpenAI `/responses*` and `/chat/completions*`),
 *   per CC Host docs ("以下两种方式任选其一，不需要同时发送")
 * - preserves/attaches session stickiness where safe
 * - recovers from single-node 429s on multi-account endpoints: when `/v1/usage`
 *   confirms other upstream nodes still have headroom for the requested model,
 *   rotates the sticky session key to re-route onto a healthy node (and remembers
 *   the rotated key for subsequent turns); if retries still hit 429, downgrades
 *   to 503 without Retry-After so Magpie never benches the entire aggregated pool
 *   for an hour while other accounts still have quota
 * - sets `X-Magpie-Sign-In` accurately so 401 marks key expired while 404/429/502
 *   (`[cchost] No healthy nodes`) never falsely revoke the endpoint's API key!
 */
export function createCchostFetch(
  getAuth,
  pluginOptions,
  fetchImpl = globalThis.fetch,
  getOptionSwitches = () => ({}),
) {
  const nowFn = typeof pluginOptions?.now === "function" ? pluginOptions.now : () => Date.now()
  const sessionRemap = new Map() // `${baseUrl}\0${originalSticky}` -> { value, attempt, expiresAt }

  function readRemap(remapKey, now) {
    const entry = sessionRemap.get(remapKey)
    if (!entry) return null
    if (entry.expiresAt <= now) {
      sessionRemap.delete(remapKey)
      return null
    }
    return entry
  }

  function writeRemap(remapKey, entry, now) {
    if (sessionRemap.size >= STICKY_REMAP_MAX_ENTRIES) {
      for (const [k, v] of sessionRemap.entries()) {
        if (v.expiresAt <= now) sessionRemap.delete(k)
      }
      if (sessionRemap.size >= STICKY_REMAP_MAX_ENTRIES) {
        const oldest = sessionRemap.keys().next().value
        if (oldest !== undefined) sessionRemap.delete(oldest)
      }
    }
    sessionRemap.set(remapKey, entry)
  }

  return async function cchostFetch(input, init = {}) {
    const auth = await getAuth()
    const apiKey = typeof auth?.key === "string" ? auth.key.trim() : ""
    if (!apiKey) {
      throw Object.assign(new Error("CC Host API key is missing; sign in again"), {
        signIn: "expired",
      })
    }

    const urlStr = typeof input === "string" ? input : input instanceof URL ? input.href : input.url
    const parsedUrl = new URL(urlStr)
    const isAnthropicPath = /\/messages(?:\/count_tokens)?$/.test(parsedUrl.pathname)
    const baseUrl =
      normalizeBaseUrl(auth?.metadata?.baseUrl ?? pluginOptions?.baseUrl ?? "") ||
      inferBaseUrlFromRequest(parsedUrl)

    const headers = new Headers(init.headers)
    headers.delete("authorization")
    headers.delete("x-api-key")

    if (isAnthropicPath) {
      headers.set("x-api-key", apiKey)
      if (!headers.has("anthropic-version")) {
        headers.set("anthropic-version", "2023-06-01")
      }
    } else {
      headers.set("authorization", `Bearer ${apiKey}`)
    }

    const optionSwitches = typeof getOptionSwitches === "function" ? getOptionSwitches() ?? {} : {}
    const delegateToUpstream =
      optionSwitches.delegate_to_upstream === true ||
      pluginOptions?.delegateToUpstream === true ||
      auth?.metadata?.delegateToUpstream === true

    // Read Magpie's internal session header (host.js strips it before sending upstream)
    // and ensure CC Host can pin conversations for better cache hit rate when safe.
    // In `delegateToUpstream` mode, leave the request body untouched so CC Host owns
    // all routing and load-balancing decisions without plugin-injected stickiness.
    const magpieSession = headers.get("x-magpie-session")
    let body = init.body
    let parsedJsonBody = null
    let modelId = ""
    let originalStickyKey = ""

    if (typeof body === "string" && body.trim().startsWith("{")) {
      try {
        parsedJsonBody = JSON.parse(body)
        modelId = typeof parsedJsonBody?.model === "string" ? parsedJsonBody.model : ""
        if (!delegateToUpstream) {
          const existingSticky = isAnthropicPath
            ? typeof parsedJsonBody?.metadata?.user_id === "string"
              ? parsedJsonBody.metadata.user_id
              : ""
            : parsedUrl.pathname.endsWith("/responses") && typeof parsedJsonBody?.prompt_cache_key === "string"
              ? parsedJsonBody.prompt_cache_key
              : ""
          originalStickyKey = existingSticky || magpieSession || ""

          const now = nowFn()
          const remapKey = originalStickyKey ? `${baseUrl}\0${originalStickyKey}` : ""
          const remapped = remapKey ? readRemap(remapKey, now) : null

          if (remapped) {
            parsedJsonBody = applyStickyKey(parsedJsonBody, {
              isAnthropicPath,
              pathname: parsedUrl.pathname,
              stickyValue: remapped.value,
            })
            body = JSON.stringify(parsedJsonBody)
          } else if (magpieSession && !existingSticky) {
            parsedJsonBody = applyStickyKey(parsedJsonBody, {
              isAnthropicPath,
              pathname: parsedUrl.pathname,
              stickyValue: magpieSession,
            })
            body = JSON.stringify(parsedJsonBody)
          }
        }
      } catch {
        parsedJsonBody = null
      }
    }

    let res = await fetchImpl(urlStr, {
      ...init,
      headers,
      body,
    })

    // Handle single-account 429 on multi-account CC Host endpoints:
    // If other nodes in the pool still have headroom for this model, rotate sticky
    // session key to re-route onto a healthy node, and never let a single exhausted
    // node's Retry-After bench the whole aggregated Magpie card.
    if (res.status === 429 && !init.signal?.aborted && baseUrl) {
      let poolState = null
      try {
        const usageTimeout = Math.min(
          typeof pluginOptions?.requestTimeoutMs === "number" && pluginOptions.requestTimeoutMs >= 1000
            ? pluginOptions.requestTimeoutMs
            : 15000,
          5000,
        )
        const rawUsage = await fetchCchostUsage(baseUrl, apiKey, {
          signal: init.signal,
          timeoutMs: usageTimeout,
          fetchImpl,
        })
        const now = nowFn()
        const parsedUsage = parseCchostUsage(rawUsage, {
          now,
          utilizationScale: auth?.metadata?.utilizationScale ?? pluginOptions?.utilizationScale ?? "auto",
          nodeWeights: pluginOptions?.nodeWeights,
          tierWeights: pluginOptions?.tierWeights,
        })
        const crossWindowCoupling =
          typeof pluginOptions?.crossWindowCoupling === "boolean"
            ? pluginOptions.crossWindowCoupling
            : typeof auth?.metadata?.crossWindowCoupling === "boolean"
              ? auth.metadata.crossWindowCoupling
              : true
        poolState = hasPoolHeadroomForModel(parsedUsage, modelId, {
          now,
          crossWindowCoupling,
        })
      } catch {
        poolState = null
      }

      if (poolState?.multiNode && poolState?.hasHeadroom) {
        if (delegateToUpstream) {
          // Upstream-delegated mode: do not rewrite body/sticky keys; retry once
          // verbatim so upstream load balancer can pick a healthy node.
          if (!init.signal?.aborted) {
            res.body?.cancel?.().catch(() => {})
            res = await fetchImpl(urlStr, {
              ...init,
              headers,
              body,
            })
            if (res.status !== 429) {
              return finalizeCchostResponse(res)
            }
          }
        } else {
          const canRotateAndRetry =
            parsedJsonBody !== null &&
            !parsedUrl.pathname.endsWith("/count_tokens") &&
            !init.signal?.aborted

          if (canRotateAndRetry) {
            const remapKey = originalStickyKey ? `${baseUrl}\0${originalStickyKey}` : ""
            const prevAttempt = remapKey ? readRemap(remapKey, nowFn())?.attempt ?? 0 : 0

            for (let i = 1; i <= MAX_SINGLE_NODE_429_RETRIES; i++) {
              if (init.signal?.aborted) break
              res.body?.cancel?.().catch(() => {})

              const nextAttempt = prevAttempt + i
              const salt = Math.random().toString(36).slice(2, 8)
              const rotatedSticky = `${originalStickyKey || "cchost"}#rr${nextAttempt}-${salt}`
              const retryJson = applyStickyKey(parsedJsonBody, {
                isAnthropicPath,
                pathname: parsedUrl.pathname,
                stickyValue: rotatedSticky,
              })

              res = await fetchImpl(urlStr, {
                ...init,
                headers,
                body: JSON.stringify(retryJson),
              })

              if (res.status !== 429) {
                if (res.ok && remapKey) {
                  const t = nowFn()
                  writeRemap(
                    remapKey,
                    { value: rotatedSticky, attempt: nextAttempt, expiresAt: t + STICKY_REMAP_TTL_MS },
                    t,
                  )
                }
                return finalizeCchostResponse(res)
              }
            }
          }
        }

        // Still 429 even though /v1/usage confirms other nodes in the pool are healthy:
        // downgrade to 503 and strip Retry-After so Magpie treats this as a transient
        // upstream failure rather than putting the entire multi-account card on an
        // hour-long quota cooldown.
        const rh = stripRateLimitCooldownHeaders(res.headers)
        rh.set("x-magpie-sign-in", "kept")
        rh.set("x-cchost-partial-quota", "true")
        return new Response(res.body, {
          status: 503,
          statusText: "Service Unavailable",
          headers: rh,
        })
      }
    }

    return finalizeCchostResponse(res)
  }
}
