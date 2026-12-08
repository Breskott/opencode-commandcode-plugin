import { describe, expect, test } from "bun:test"
import type { Model, Provider } from "@opencode/plugin"
import type { ProviderDomain, ProviderEditor } from "@opencode/plugin/promise/provider"

import { applyProviderCatalog, fetchModels, setupCommandCode } from "./commandcode-v2.ts"
import type { RefreshScheduler } from "./commandcode-v2.ts"

// Editor de provider fake (API OpenCode 2.0.5): captura cada `add({ info, models })`.
type Added = { info: Provider.Info; models: readonly Model.Info[] }
function capture() {
  const added: Added[] = []
  const editor = { add: (input: Added) => added.push(input) } as unknown as ProviderEditor
  const modelsOf = () => new Map((added[0]?.models ?? []).map((m) => [String(m.id), m as unknown as Record<string, any>]))
  return { editor, added, modelsOf }
}

// Validacao estrutural do contrato 2.0.5. Nao usamos Schema.is porque o
// @opencode/schema traz a sua propria copia de `effect`: um Schema.is importado
// do `effect` da raiz valida contra outra instancia e da falso-negativo.
const ACTIVATIONS = ["auto", "enabled", "disabled"]
const STATUSES = ["alpha", "beta", "deprecated", "active"]
function isValidProviderInfo(info: any): boolean {
  return (
    typeof info?.id === "string" &&
    typeof info?.name === "string" &&
    ACTIVATIONS.includes(info?.activation) &&
    typeof info?.package === "string"
  )
}
function isValidModelInfo(m: any): boolean {
  return (
    typeof m?.id === "string" &&
    typeof m?.modelID === "string" &&
    typeof m?.providerID === "string" &&
    typeof m?.name === "string" &&
    typeof m?.capabilities?.tools === "boolean" &&
    Array.isArray(m?.capabilities?.input) &&
    Array.isArray(m?.capabilities?.output) &&
    Array.isArray(m?.variants) &&
    typeof m?.time?.released === "number" &&
    Array.isArray(m?.cost) &&
    m.cost.every(
      (c: any) =>
        typeof c?.input === "number" &&
        typeof c?.output === "number" &&
        typeof c?.cache?.read === "number" &&
        typeof c?.cache?.write === "number",
    ) &&
    STATUSES.includes(m?.status) &&
    typeof m?.enabled === "boolean" &&
    typeof m?.limit?.context === "number" &&
    typeof m?.limit?.output === "number"
  )
}

describe("fetchModels", () => {
  test("returns models from an authenticated Command Code response", async () => {
    const fetcher = async (_input: string | URL | Request, init?: RequestInit) => {
      expect(new Headers(init?.headers).get("Authorization")).toBe("Bearer test-key")
      return Response.json({
        data: [{ id: "gpt-5.4", name: "GPT 5.4", context_length: 200_000 }],
      })
    }

    await expect(fetchModels("test-key", fetcher)).resolves.toEqual([
      { id: "gpt-5.4", name: "GPT 5.4", context_length: 200_000 },
    ])
  })

  test("rejects an unsuccessful response", async () => {
    const fetcher = async () => new Response("unauthorized", { status: 401 })

    await expect(fetchModels("bad-key", fetcher)).rejects.toThrow("HTTP 401")
  })

  test("rejects a malformed model payload", async () => {
    const fetcher = async () => Response.json({ data: [{ name: "missing id" }] })

    await expect(fetchModels("test-key", fetcher)).rejects.toThrow(
      "resposta de modelos invalida",
    )
  })
})

describe("applyProviderCatalog", () => {
  test("registers the native provider and model metadata", () => {
    const { editor, added, modelsOf } = capture()

    applyProviderCatalog(editor, "test-key", [
      { id: "gpt-5.4", name: "GPT 5.4", context_length: 200_000 },
      { id: "moonshotai/Kimi-K3" },
      { id: "plain-model" },
      { id: "z-ai/glm-5.3-flash", context_length: 1_048_576 },
      { id: "claude-fable-5-1", context_length: 1_000_000 },
      { id: "Qwen/Qwen3.8-Flash", context_length: 1_000_000 },
    ])

    // Um unico provider "commandcode" com todos os modelos, no contrato 2.0.5.
    expect(added).toHaveLength(1)
    expect(isValidProviderInfo(added[0].info)).toBe(true)
    expect(added[0].models.every(isValidModelInfo)).toBe(true)

    const settings = {
      baseURL: "https://api.commandcode.ai/provider/v1",
      apiKey: "test-key",
    }
    expect(added[0].info).toMatchObject({
      id: "commandcode",
      name: "Command Code",
      activation: "auto",
      package: "@opencode/ai/providers/openai-compatible",
      settings,
      headers: {},
      body: {},
    })

    const models = modelsOf()
    expect(models.get("z-ai/glm-5.3-flash")).toMatchObject({
      capabilities: { tools: true, input: ["text", "image"], output: ["text"] },
      limit: { context: 1_048_576 },
      cost: [{ input: 0.15, output: 0.5, cache: { read: 0.03, write: 0 } }],
    })
    expect(models.get("claude-fable-5-1")).toMatchObject({
      cost: [{ input: 10, output: 50, cache: { read: 0.25, write: 12.5 } }],
    })
    expect(models.get("Qwen/Qwen3.8-Flash")).toMatchObject({
      capabilities: { tools: true, input: ["text", "image"], output: ["text"] },
      cost: [{ input: 0.16, output: 0.47, cache: { read: 0.016, write: 0 } }],
    })
    expect(models.get("gpt-5.4")).toMatchObject({
      name: "GPT 5.4",
      package: "@opencode/ai/providers/openai-compatible",
      settings,
      limit: { context: 200_000, output: 32_000 },
      // "aceite de arquivos" + "imagens": gpt-5.4 tem visao no snapshot.
      capabilities: { tools: true, input: ["text", "image"], output: ["text"] },
      // "valor do uso": cost do snapshot no shape v2 (array), cache_write ausente -> 0.
      cost: [{ input: 2.5, output: 15, cache: { read: 0.25, write: 0 } }],
      variants: [
        { id: "low", headers: {}, body: { reasoning_effort: "low" } },
        { id: "medium", headers: {}, body: { reasoning_effort: "medium" } },
        { id: "high", headers: {}, body: { reasoning_effort: "high" } },
        { id: "xhigh", headers: {}, body: { reasoning_effort: "xhigh" } },
      ],
    })
    // Kimi K3 agora expoe niveis no CLI oficial. Sem context_length na resposta,
    // o contexto ainda usa o fallback local.
    expect(models.get("moonshotai/Kimi-K3")).toMatchObject({
      capabilities: { tools: true, input: ["text", "image"], output: ["text"] },
      cost: [{ input: 3, output: 15, cache: { read: 0.3, write: 0 } }],
      limit: { context: 200_000, output: 32_000 },
      variants: [
        { id: "low", headers: {}, body: { reasoning_effort: "low" } },
        { id: "high", headers: {}, body: { reasoning_effort: "high" } },
        { id: "max", headers: {}, body: { reasoning_effort: "max" } },
      ],
    })
    // modelo fora do mapa curado -> sem visao (nao bate em VISION_PREFIXES),
    // custo 0, e conjunto padrao de efforts.
    expect(models.get("plain-model")).toMatchObject({
      name: "plain-model",
      capabilities: { tools: true, input: ["text"], output: ["text"] },
      cost: [{ input: 0, output: 0, cache: { read: 0, write: 0 } }],
      variants: [
        { id: "low", headers: {}, body: { reasoning_effort: "low" } },
        { id: "medium", headers: {}, body: { reasoning_effort: "medium" } },
        { id: "high", headers: {}, body: { reasoning_effort: "high" } },
      ],
    })
  })
})

test("fetches before registering Command Code in every provider context", async () => {
  const events: string[] = []
  const context = () => ({
    provider: {
      transform: async () => {
        events.push("transform")
        return { dispose: async () => { } }
      },
      reload: async () => { },
    },
  }) as unknown as { readonly provider: Pick<ProviderDomain, "transform" | "reload"> }
  const fetcher = async () => {
    events.push("fetch")
    return Response.json({ data: [{ id: "gpt-5.4", context_length: 200_000 }] })
  }
  const schedule = (() => { }) as RefreshScheduler

  await setupCommandCode(context(), "test-key", fetcher, schedule)
  await setupCommandCode(context(), "test-key", fetcher, schedule)

  expect(events).toEqual(["fetch", "transform", "fetch", "transform"])
})

test("registers Command Code with an OpenCode 2.0.5 provider context", async () => {
  const { editor, added } = capture()
  const context = {
    provider: {
      transform: async (callback: (editor: ProviderEditor) => void) => {
        callback(editor)
        return { dispose: async () => { } }
      },
      reload: async () => { },
    },
  } as unknown as { readonly provider: Pick<ProviderDomain, "transform" | "reload"> }
  const fetcher = async () =>
    Response.json({ data: [{ id: "gpt-5.4", context_length: 200_000 }] })
  const schedule = (() => { }) as RefreshScheduler

  await setupCommandCode(context, "test-key", fetcher, schedule)

  expect(added).toHaveLength(1)
  expect(isValidProviderInfo(added[0].info)).toBe(true)
  expect(added[0].models.every(isValidModelInfo)).toBe(true)
})

// Fonte: catalogo xL do CLI oficial command-code@1.49.1 (05/09/2026).
test.each([
  ["meta/muse-spark-1.1", ["low", "medium", "high", "xhigh"]],
  ["meta/muse-spark-1.2", ["low", "medium", "high", "xhigh"]],
  ["meta/muse-spark-1.2-contributor", ["low", "medium", "high", "xhigh", "max"]],
  ["meta/muse-spark-1.3", ["low", "medium", "high", "xhigh", "max"]],
  ["meta/muse-spark-1.3-contributor", ["low", "medium", "high", "xhigh", "max"]],
  ["claude-fable-5-1", ["low", "medium", "high", "xhigh", "max"]],
  ["gpt-6-astra", ["low", "medium", "high", "xhigh", "max"]],
  ["Qwen/Qwen3.8-Max-0902", ["low", "medium", "xhigh"]],
  ["Qwen/Qwen3.8-Flash", ["low", "medium", "xhigh"]],
  ["deepseek/deepseek-v4-flash-fast", ["low", "high", "max"]],
  ["deepseek/deepseek-v4-flash-vision-exp", ["high", "max"]],
  ["z-ai/glm-5.3-flash", ["low", "high", "max"]],
  ["moonshotai/Kimi-K3", ["low", "high", "max"]],
  ["google/gemini-3.8-flash", ["low", "medium", "high"]],
  ["tencent/hy4-preview", ["low", "medium", "high"]],
  ["meituan/LongCat-2.0:free", []],
  ["claude-haiku-4-5-20251001", []],
] as Array<[string, string[]]>)("publishes official reasoning variants for %s", (id, efforts) => {
  const { editor, modelsOf } = capture()
  applyProviderCatalog(editor, "test-key", [{ id }])
  const model = modelsOf().get(id)!
  expect(model.variants).toEqual(efforts.map((effort) => ({
    id: effort,
    headers: {},
    body: id.startsWith("claude-") ? { output_config: { effort } } : { reasoning_effort: effort },
  })))
})

test("routes claude-* to the native Anthropic Messages provider and the rest to chat completions", () => {
  const { editor, modelsOf } = capture()
  applyProviderCatalog(editor, "test-key", [{ id: "claude-haiku-5-5" }, { id: "gpt-6-astra" }])
  expect(modelsOf().get("claude-haiku-5-5")!.package).toBe("@opencode/ai/providers/anthropic")
  expect(modelsOf().get("gpt-6-astra")!.package).toBe("@opencode/ai/providers/openai-compatible")
})
