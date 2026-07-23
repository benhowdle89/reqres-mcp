// Smoke test: spawns the built server over stdio as a real MCP client and
// exercises the free-tier tools against production. Run: npm run smoke
// (Set REQRES_AGENT_KEY to also smoke chains/trajectories.)
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

const transport = new StdioClientTransport({
  command: process.execPath,
  args: ["dist/index.js"],
  env: { ...process.env },
});
const client = new Client({ name: "smoke", version: "0.0.0" });
await client.connect(transport);

let failures = 0;
function check(label, cond) {
  console.log(`${cond ? "ok" : "FAIL"} - ${label}`);
  if (!cond) failures++;
}
function parse(result) {
  return JSON.parse(result.content[0].text);
}

const tools = await client.listTools();
check(
  "exposes the 7 spec tools",
  ["list_endpoints", "query_users", "query_orders", "trigger_scenario", "activate_chain", "get_trajectory", "reset_state"]
    .every((t) => tools.tools.some((x) => x.name === t))
);

const users = parse(await client.callTool({ name: "query_users", arguments: { seed: 42, limit: 2 } }));
check("query_users returns 200", users.status === 200);
check("seed 42 user 0 is Marcus Khan (deterministic)", users.body.data[0].full_name === "Marcus Khan");
check("world version header present", users.headers["x-world-version"] === "v1.1.0");

const usersAgain = parse(await client.callTool({ name: "query_users", arguments: { seed: 42, limit: 2 } }));
check("identical call => identical body (X1)", JSON.stringify(users.body) === JSON.stringify(usersAgain.body));

const orders = parse(await client.callTool({ name: "query_orders", arguments: { seed: 42, limit: 1 } }));
check("query_orders returns 200 with money object", orders.status === 200 && Number.isInteger(orders.body.data[0].totals.total.amount));

const scenario = parse(await client.callTool({ name: "trigger_scenario", arguments: { name: "rate-limited" } }));
check("trigger_scenario rate-limited returns the 429 as data", scenario.status === 429 && scenario.headers["retry-after"] === "30");

const endpoints = parse(await client.callTool({ name: "list_endpoints", arguments: {} }));
check("list_endpoints reports 15 scenarios", Array.isArray(endpoints.scenarios.data) && endpoints.scenarios.data.length === 15);

const reset = parse(await client.callTool({ name: "reset_state", arguments: {} }));
check("reset_state with nothing armed is a clean no-op", reset.reset === null);

if (process.env.REQRES_AGENT_KEY) {
  const chain = parse(await client.callTool({ name: "activate_chain", arguments: { chain: "flaky-then-recover" } }));
  check("activate_chain arms a preset", chain.activated === true);
  const s1 = parse(await client.callTool({ name: "query_users", arguments: { limit: 1 } }));
  const s2 = parse(await client.callTool({ name: "query_users", arguments: { limit: 1 } }));
  const s3 = parse(await client.callTool({ name: "query_users", arguments: { limit: 1 } }));
  check("chain walks ok, ok, 429", s1.status === 200 && s2.status === 200 && s3.status === 429);
  const traj = parse(await client.callTool({ name: "get_trajectory", arguments: {} }));
  check("get_trajectory lists runs", traj.status === 200 || Array.isArray(traj.runs?.data));
  await client.callTool({ name: "reset_state", arguments: { chain: "flaky-then-recover" } });
} else {
  console.log("(skip) keyed tools - set REQRES_AGENT_KEY to smoke chains/trajectories");
}

await client.close();
console.log(failures === 0 ? "\nSMOKE PASS" : `\nSMOKE FAIL (${failures})`);
process.exit(failures === 0 ? 0 : 1);
