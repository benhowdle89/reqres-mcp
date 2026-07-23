#!/usr/bin/env node
/**
 * reqres-mcp - MCP server for the ReqRes Agent Sandbox.
 *
 * The sandbox is a deterministic HTTP world: the same (seed, world version)
 * always returns byte-identical responses. This server exposes it as native
 * tools so agents can practice real API work - pagination, auth, failures,
 * recovery - against stable ground truth.
 *
 * Auth: set REQRES_AGENT_KEY (an agt_... key from https://app.reqres.in/agents)
 * for Agent Developer limits, chains, and trajectories. Without it the free
 * tier applies: 100 requests/day per IP, 3 sample scenarios, no chains or
 * trajectories - the same degradation as the raw HTTP API.
 *
 * Design rule: failure responses are the PRODUCT. A 429 from a scenario is a
 * successful tool call and is returned as data, never thrown.
 */

import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import { randomBytes } from "node:crypto";

const BASE_URL = (process.env.REQRES_BASE_URL || "https://reqres.in").replace(/\/+$/, "");
const AGENT_KEY = process.env.REQRES_AGENT_KEY || null;

// One run id per server session so every call this agent makes lands in a
// single trajectory. Override per call, or via REQRES_RUN_ID.
const SESSION_RUN_ID = process.env.REQRES_RUN_ID || `mcp-${randomBytes(6).toString("hex")}`;

// Session-level chain armed by activate_chain; query_* and trigger_scenario
// calls carry it until reset_state clears it.
let activeChain: string | null = null;

interface SandboxResponse {
  status: number;
  headers: Record<string, string>;
  body: unknown;
}

async function callSandbox(
  method: string,
  path: string,
  opts: { query?: Record<string, string | number | undefined>; body?: unknown; runId?: string; chain?: string | null } = {}
): Promise<SandboxResponse> {
  const url = new URL(`${BASE_URL}${path}`);
  for (const [k, v] of Object.entries(opts.query || {})) {
    if (v !== undefined && v !== null && v !== "") url.searchParams.set(k, String(v));
  }
  const headers: Record<string, string> = {
    "X-Agent-Run-Id": opts.runId || SESSION_RUN_ID,
    "User-Agent": "reqres-mcp",
  };
  if (AGENT_KEY) headers["x-agent-id"] = AGENT_KEY;
  const chain = opts.chain === undefined ? activeChain : opts.chain;
  if (chain) headers["X-Agent-Chain"] = chain;
  if (opts.body !== undefined) headers["Content-Type"] = "application/json";

  const res = await fetch(url, {
    method,
    headers,
    body: opts.body !== undefined ? JSON.stringify(opts.body) : undefined,
  });

  const interesting = [
    "x-world-version",
    "x-request-id",
    "x-agent-chain",
    "x-agent-chain-step",
    "x-agent-chain-scenario",
    "x-agent-sandbox-intentional",
    "x-agent-sandbox-simulated-delay",
    "x-ratelimit-remaining",
    "retry-after",
    "content-type",
  ];
  const outHeaders: Record<string, string> = {};
  for (const h of interesting) {
    const v = res.headers.get(h);
    if (v !== null) outHeaders[h] = v;
  }

  const text = await res.text();
  let body: unknown = text;
  try {
    body = JSON.parse(text);
  } catch {
    // Deliberately malformed bodies (e.g. the malformed-json scenario) stay raw.
  }
  return { status: res.status, headers: outHeaders, body };
}

function asResult(payload: unknown) {
  return { content: [{ type: "text" as const, text: JSON.stringify(payload, null, 2) }] };
}

const server = new McpServer({ name: "reqres-mcp", version: "0.1.0" });

// ─── list_endpoints ─────────────────────────────────────────────────────────

server.tool(
  "list_endpoints",
  "Discover the ReqRes Agent Sandbox: endpoints, failure scenarios, and chain presets. " +
    "The sandbox is DETERMINISTIC: the same seed and world version always return byte-identical " +
    "responses, so you can assert on exact values. Every response carries an X-World-Version header " +
    "(currently v1.1.0); pin it in tests - a version bump means fixture bytes may legitimately change. " +
    "Default seed is 42; pass a different seed to any query tool for a different-but-stable universe. " +
    "Start here once, then use the specific tools.",
  {},
  async () => {
    const [scenarios, chains] = await Promise.all([
      callSandbox("GET", "/agent/v1/scenarios"),
      AGENT_KEY ? callSandbox("GET", "/agent/v1/chains") : Promise.resolve(null),
    ]);
    return asResult({
      base_url: BASE_URL,
      world_version: scenarios.headers["x-world-version"] || "v1.1.0",
      tier: AGENT_KEY ? "agent_developer (key set)" : "free (no REQRES_AGENT_KEY - 100 req/day, 3 scenarios, no chains/trajectories)",
      session_run_id: SESSION_RUN_ID,
      endpoints: {
        users: "query_users - paginated, nullable nested fields, sparse fieldsets. 247 users per seed.",
        orders: "query_orders - relational data, money as {amount, currency, formatted}. 847 orders per seed.",
        scenarios: "trigger_scenario - deliberate failures (429, 5xx, timeouts, malformed JSON).",
        chains: "activate_chain - scripted failure sequences that advance per call.",
        trajectories: "get_trajectory - the replayable record of every call you make.",
      },
      scenarios: scenarios.body,
      chains: chains ? chains.body : undefined,
    });
  }
);

// ─── query_users ────────────────────────────────────────────────────────────

server.tool(
  "query_users",
  "Fetch users from the deterministic sandbox. Same seed => identical users, every time: " +
    "seed 42 always starts with Marcus Khan. Use cursor-based pagination: pass back " +
    "meta.next_cursor unchanged (cursors are opaque; never build your own). " +
    "Pass user_id to fetch one user; expand=addresses,activity,organizations inflates stubs. " +
    "Expect realistic edge cases by design: null nested fields, silently clamped limits.",
  {
    seed: z.number().int().positive().optional().describe("World seed (default 42). Different seed = different stable universe."),
    limit: z.number().int().min(1).max(100).optional().describe("Page size, 1-100 (default 20)."),
    cursor: z.string().optional().describe("meta.next_cursor from a previous page, passed back unchanged."),
    user_id: z.string().optional().describe("Fetch a single user by id (usr_ + 26 chars)."),
    expand: z.string().optional().describe("Comma-separated: addresses,activity,organizations."),
    run_id: z.string().optional().describe("Trajectory run id override (defaults to this session's run id)."),
  },
  async ({ seed, limit, cursor, user_id, expand, run_id }) => {
    const path = user_id ? `/agent/v1/users/${encodeURIComponent(user_id)}` : "/agent/v1/users";
    return asResult(await callSandbox("GET", path, { query: { seed, limit, cursor, expand }, runId: run_id }));
  }
);

// ─── query_orders ───────────────────────────────────────────────────────────

server.tool(
  "query_orders",
  "Fetch orders: relational fixtures with customers, line items, and money objects " +
    "({amount: integer smallest-unit, currency, formatted} - use amount for logic, formatted for display). " +
    "Deterministic per seed like everything else. Some line items reference deleted products on purpose; " +
    "handle it. Filter by status: pending, paid, shipped, delivered, refunded, cancelled.",
  {
    seed: z.number().int().positive().optional().describe("World seed (default 42)."),
    limit: z.number().int().min(1).max(100).optional().describe("Page size, 1-100 (default 20)."),
    cursor: z.string().optional().describe("meta.next_cursor from a previous page."),
    status: z.enum(["pending", "paid", "shipped", "delivered", "refunded", "cancelled"]).optional(),
    run_id: z.string().optional().describe("Trajectory run id override."),
  },
  async ({ seed, limit, cursor, status, run_id }) => {
    return asResult(await callSandbox("GET", "/agent/v1/orders", { query: { seed, limit, cursor, status }, runId: run_id }));
  }
);

// ─── trigger_scenario ───────────────────────────────────────────────────────

server.tool(
  "trigger_scenario",
  "Deliberately trigger a failure and practice handling it. The error response IS the successful " +
    "result of this tool - a 429 with Retry-After, a 502, a truncated JSON body. Free tier includes " +
    "rate-limited, validation-error, and malformed-json; the other 12 need REQRES_AGENT_KEY. " +
    "Failures are deterministic too: the same scenario always fails the same way. Responses carry " +
    "X-Agent-Sandbox-Intentional so error reporters can ignore them. " +
    "Use list_endpoints for the full catalogue.",
  {
    name: z.string().describe("Scenario name, e.g. rate-limited, timeout, malformed-json, conflict."),
    run_id: z.string().optional().describe("Trajectory run id override."),
  },
  async ({ name, run_id }) => {
    return asResult(await callSandbox("GET", `/agent/v1/scenarios/${encodeURIComponent(name)}`, { runId: run_id }));
  }
);

// ─── activate_chain ─────────────────────────────────────────────────────────

server.tool(
  "activate_chain",
  "Arm a scripted failure sequence for this session: after activation, every query_users / " +
    "query_orders / trigger_scenario call advances the chain one step - 'ok' steps respond normally, " +
    "scenario steps fail with that scenario. Deterministic: behaviour is a pure function of " +
    "(definition, call count). Past the end, loop chains wrap; non-loop chains hold their final step " +
    "forever. Presets: flaky-then-recover, rate-limit-storm, degrading-upstream, " +
    "auth-expiry-mid-session, slow-then-dead. Pass steps to define a custom chain first " +
    "(scenario names + 'ok'). Requires REQRES_AGENT_KEY. Use reset_state to disarm or start over.",
  {
    chain: z.string().describe("Chain name to activate (preset or your own)."),
    steps: z.array(z.string()).min(1).max(50).optional()
      .describe("Optional: create/update this chain first. Scenario names plus 'ok', e.g. ['ok','ok','rate-limited','ok']."),
    loop: z.boolean().optional().describe("With steps: wrap past the end (default false = hold final step)."),
    scope: z.enum(["per-run", "per-key"]).optional().describe("With steps: state scope (default per-run)."),
  },
  async ({ chain, steps, loop, scope }) => {
    if (steps) {
      const created = await callSandbox("POST", "/agent/v1/chains", { body: { name: chain, steps, loop, scope } });
      if (created.status >= 400) return asResult({ activated: false, create_failed: created });
    }
    const def = await callSandbox("GET", `/agent/v1/chains/${encodeURIComponent(chain)}`);
    if (def.status >= 400) return asResult({ activated: false, lookup_failed: def });
    activeChain = chain;
    return asResult({
      activated: true,
      chain: def.body,
      note: "Subsequent query/scenario calls in this session advance this chain. reset_state clears it.",
    });
  }
);

// ─── get_trajectory ─────────────────────────────────────────────────────────

server.tool(
  "get_trajectory",
  "Read back the replayable record of your own calls: sequence, method, path, seed, world version, " +
    "scenario/chain step, status, body hashes, latency. Without run_id, lists recent runs (this " +
    "session's run id is included in the listing once you've made calls). With run_id, returns that " +
    "run's full ordered call list - two runs with the same seed and inputs should be identical, so " +
    "diffing trajectories pinpoints where behaviour diverged. Requires REQRES_AGENT_KEY. " +
    "Retention: 30 days (90 on Platform).",
  {
    run_id: z.string().optional().describe("A run id (e.g. this session's). Omit to list recent runs."),
    export_jsonl: z.boolean().optional().describe("With run_id: return raw JSONL (one call per line) instead of JSON."),
  },
  async ({ run_id, export_jsonl }) => {
    if (!run_id) {
      const list = await callSandbox("GET", "/agent/v1/trajectories");
      return asResult({ session_run_id: SESSION_RUN_ID, runs: list.body, status: list.status });
    }
    const path = export_jsonl
      ? `/agent/v1/trajectories/${encodeURIComponent(run_id)}/export`
      : `/agent/v1/trajectories/${encodeURIComponent(run_id)}`;
    return asResult(await callSandbox("GET", path));
  }
);

// ─── reset_state ────────────────────────────────────────────────────────────

server.tool(
  "reset_state",
  "Start over. Clears the session's armed chain and resets the named chain's server-side position " +
    "(next call starts from step 0). The fixture world itself never needs resetting - it is stateless " +
    "and deterministic; only chain positions carry state, with a 24h inactivity TTL.",
  {
    chain: z.string().optional().describe("Chain to reset on the server. Omit to just disarm the session chain."),
  },
  async ({ chain }) => {
    const target = chain || activeChain;
    activeChain = null;
    if (!target) return asResult({ reset: null, note: "No chain was armed; nothing to reset." });
    const res = await callSandbox("DELETE", `/agent/v1/chains/${encodeURIComponent(target)}/state`, { chain: null });
    return asResult({ reset: target, server_response: res });
  }
);

// ─── main ───────────────────────────────────────────────────────────────────

const transport = new StdioServerTransport();
await server.connect(transport);
console.error(
  `reqres-mcp: connected (${BASE_URL}, ${AGENT_KEY ? "agent key set" : "free tier"}, run id ${SESSION_RUN_ID})`
);
