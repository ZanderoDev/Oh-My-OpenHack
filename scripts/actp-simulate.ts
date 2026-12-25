/**
 * ACTP × Oh My OpenHack simulation.
 *
 * Exercises the ACTP integration end to end against the real local ACTP
 * gateway (`actp serve --stdio --mode native`):
 *
 *   1. Creates a throwaway ACTP home, binds a tiny demo MCP server
 *      (logs.query, files.search, summary.get) and discovers its tools through
 *      the real gateway with `callActpGateway`.
 *   2. Measures what a direct MCP tool call would put in the conversation (the
 *      raw upstream result) against what ACTP puts there instead.
 *   3. Drives the real `OpenAIClient` (Responses API) against a local fake
 *      model server whose turns call `actp.find` and `actp.run` plans:
 *        - the model sees actp.find / actp.run alongside the source tools;
 *        - `q_extract` hands back only the small extracted value;
 *        - a large raw result stays in the broker's Capability CAS
 *          (`mode: ref`, `content_withheld: true`), so the conversation only
 *          carries the small ref (the token saving).
 *   4. Checks fail-closed behaviour when the gateway binary is missing.
 *   5. Checks the workspace settings path: `actp.enabled` reaches a scan's
 *      agents with actp.find / actp.run in their tools.
 *
 * Run with: bun scripts/actp-simulate.ts
 */
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import { OpenAIClient } from "../src/harnesses/code-scanning/openai";
import { callActpGateway, summarizeActpResult } from "../src/harnesses/code-scanning/actp";

const DEMO_MCP = String.raw`#!/usr/bin/env python3
import json, sys
LOGS = [{"id": i, "level": "ERROR" if i % 5 == 0 else "INFO", "latency_ms": 100 + (i * 7) % 900, "msg": f"log line {i}"} for i in range(1, 41)]
FILES = [f"src/module_{i}/file_{i}.ts" for i in range(1, 31)]
def call(name, arguments):
    arguments = arguments or {}
    if name == "logs.query":
        level = arguments.get("level")
        rows = LOGS if not level else [row for row in LOGS if row["level"] == level]
        return {"content": [{"type": "text", "text": json.dumps(rows)}], "isError": False}
    if name == "files.search":
        query = str(arguments.get("query", ""))
        return {"content": [{"type": "text", "text": json.dumps([p for p in FILES if query in p])}], "isError": False}
    if name == "summary.get":
        body = {"total": len(LOGS), "errors": sum(1 for row in LOGS if row["level"] == "ERROR"), "status": "ok" if LOGS else "empty", "files": len(FILES)}
        return {"content": [{"type": "text", "text": json.dumps(body)}], "isError": False}
    return {"content": [{"type": "text", "text": json.dumps({"error": "unknown tool"})}], "isError": True}
TOOLS = [
    {"name": "logs.query", "description": "Query application log rows.", "inputSchema": {"type": "object", "properties": {"level": {"type": "string"}}, "additionalProperties": False}},
    {"name": "files.search", "description": "Search project file paths.", "inputSchema": {"type": "object", "properties": {"query": {"type": "string"}}, "additionalProperties": False}},
    {"name": "summary.get", "description": "Get a small summary of logs and files.", "inputSchema": {"type": "object", "properties": {}, "additionalProperties": False}},
]
for line in sys.stdin:
    line = line.strip()
    if not line:
        continue
    request = json.loads(line)
    if "id" not in request:
        continue
    method = request.get("method")
    if method == "initialize":
        result = {"protocolVersion": "2025-06-18", "capabilities": {"tools": {}}, "serverInfo": {"name": "actp-sim", "version": "1.0"}}
    elif method == "tools/list":
        result = {"tools": TOOLS}
    elif method == "tools/call":
        params = request.get("params") or {}
        result = call(params.get("name", ""), params.get("arguments"))
    else:
        result = {}
    sys.stdout.write(json.dumps({"jsonrpc": "2.0", "id": request["id"], "result": result}) + "\n")
    sys.stdout.flush()
`;

function run(command: string[], options: { cwd?: string } = {}): { code: number; stdout: string; stderr: string } {
  const proc = Bun.spawnSync(command, { cwd: options.cwd, stdout: "pipe", stderr: "pipe" });
  return { code: proc.exitCode, stdout: proc.stdout.toString(), stderr: proc.stderr.toString() };
}

function check(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(`SIMULATION CHECK FAILED: ${message}`);
}

/** The bytes/tokens a JSON value costs in a conversation (4 chars per token, the engine's own rough ratio). */
function size(value: unknown): { bytes: number; tokens: number } {
  const text = JSON.stringify(value ?? null);
  return { bytes: Buffer.byteLength(text), tokens: Math.ceil(text.length / 4) };
}

type Turn = { calls?: { name: string; args: Record<string, unknown> }[]; text?: string };

function responsesClient(turns: Turn[], seen: { bodies: any[]; outputs: Record<string, unknown>[] }) {
  return async (_url: string, init: RequestInit): Promise<Response> => {
    const body = JSON.parse(String(init.body));
    seen.bodies.push(body);
    const turn = turns[Math.min(seen.bodies.length - 1, turns.length - 1)]!;
    for (const item of body.input ?? []) {
      if (item?.type === "function_call_output") seen.outputs.push(JSON.parse(item.output));
    }
    const output = turn.text !== undefined
      ? [{ type: "message", content: [{ type: "output_text", text: turn.text }] }]
      : (turn.calls ?? []).map((call, index) => ({ type: "function_call", call_id: `call_${seen.bodies.length}_${index}`, name: call.name, arguments: JSON.stringify(call.args) }));
    return new Response(JSON.stringify({ id: `resp_${seen.bodies.length}`, status: "completed", output, usage: { input_tokens: 10, output_tokens: 5 } }), {
      status: 200, headers: { "Content-Type": "application/json" },
    });
  };
}

/** Calls the demo MCP server directly (no ACTP), to measure the raw tool result. */
async function directMcpCall(mcpFile: string, name: string, args: Record<string, unknown>): Promise<unknown> {
  const proc = Bun.spawn(["python3", mcpFile], { stdin: "pipe", stdout: "pipe", stderr: "pipe" });
  proc.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: {} }) + "\n");
  proc.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name, arguments: args } }) + "\n");
  proc.stdin.end();
  const stdout = await new Response(proc.stdout).text();
  await proc.exited;
  const answers = stdout.split(/\r?\n/).filter(Boolean).map(line => JSON.parse(line));
  const reply = answers.find(answer => answer.id === 2);
  return reply?.result;
}

async function main(): Promise<void> {
  const version = run(["actp", "--version"]);
  if (version.code !== 0) throw new Error("The ACTP CLI (`actp`) is not installed. Install it from https://github.com/ZanderoDev/ACTP and run this again.");
  console.log(`ACTP × Oh My OpenHack simulation (${version.stdout.trim()})`);
  const root = await mkdtemp(join(tmpdir(), "actp-omoph-sim-"));
  const home = join(root, "actp-home");
  const mcpFile = join(root, "demo-mcp.py");
  try {
    await mkdir(home, { recursive: true });
    await writeFile(mcpFile, DEMO_MCP);
    const init = run(["actp", "--home", home, "doctor", "--init"]);
    check(init.code === 0, `doctor --init failed: ${init.stderr || init.stdout}`);
    const bound = run(["actp", "--home", home, "bind", "--name", "demo", "--", "python3", mcpFile]);
    check(bound.code === 0, `bind failed: ${bound.stderr || bound.stdout}`);
    console.log(`1. ACTP gateway initialised at ${home}`);

    // Real discovery through the gateway.
    const catalog = await callActpGateway({ home }, "actp.find", { query: "*", detail: "catalog", k: 10 });
    check(catalog.ok, `actp.find catalog failed: ${JSON.stringify(catalog)}`);
    const namespaces = Object.keys((catalog.result as { ns?: Record<string, unknown> }).ns ?? {});
    check(namespaces.includes("demo"), "the demo namespace is missing from actp.find");
    const discovered = await callActpGateway({ home }, "actp.find", { query: "summary", detail: "full", k: 10 });
    check(discovered.ok, "actp.find full failed");
    const summaryTool = (discovered.result as { t?: { name: string }[] }).t?.find(tool => tool.name.includes("summary_get"))?.name;
    const logsFound = await callActpGateway({ home }, "actp.find", { query: "logs", detail: "full", k: 10 });
    check(logsFound.ok, "actp.find full (logs) failed");
    const logsTool = (logsFound.result as { t?: { name: string }[] }).t?.find(tool => tool.name.includes("logs_query"))?.name;
    check(summaryTool && logsTool, "the demo tools were not discovered through the gateway");
    console.log(`2. actp.find → ${summarizeActpResult("actp.find", catalog)}; demo tools: ${summaryTool}, ${logsTool}`);

    // What a direct MCP call would put in the conversation (no ACTP).
    const rawLogs = await directMcpCall(mcpFile, "logs.query", {});
    check(rawLogs, "the direct demo MCP call returned nothing");
    const rawSize = size(rawLogs);
    console.log(`3. direct MCP call (no ACTP): logs.query result is ${rawSize.bytes} bytes (~${rawSize.tokens} tokens) in the conversation`);

    // The real model client against a fake Responses endpoint, with ACTP on.
    const seen = { bodies: [] as any[], outputs: [] as Record<string, unknown>[] };
    const turns: Turn[] = [
      { calls: [{ name: "actp.find", args: { query: "summary", detail: "full", k: 10 } }] },
      { calls: [{ name: "actp.run", args: { plan: `t = ${summaryTool}(); return q_extract(t, schema={"total": "int", "status": ["ok", "empty"]})`, session_handle: "omoph-sim", approval_id: "" } }] },
      { calls: [{ name: "actp.run", args: { plan: `return ${logsTool}()`, session_handle: "omoph-sim", approval_id: "" } }] },
      { text: '{"done":true}' },
    ];
    const client = new OpenAIClient("test-key", "sim-model", "http://127.0.0.1:1", responsesClient(turns, seen) as never);
    const result = await client.run({
      name: "ACTP simulation", prompt: "Use ACTP to summarize the demo project.", schema: z.object({ done: z.boolean() }),
      signal: AbortSignal.timeout(60_000), steps: 5, actp: { home },
      onTool: (name) => { throw new Error(`onTool must not be called for ACTP primitive ${name}`); },
      onUsage() {}, onEvent() {},
    });
    check(result.done === true, "the agent loop did not finish");
    const sentTools = (seen.bodies[0]?.tools as { name: string }[] | undefined)?.map(tool => tool.name) ?? [];
    check(sentTools.includes("actp.find") && sentTools.includes("actp.run"), "ACTP tools were not offered to the model");
    check(sentTools.includes("read_file"), "the scan's source tools were not kept alongside ACTP");
    console.log(`4. tools offered to the model: ${sentTools.join(", ")}`);

    const sentInstructions = String(seen.bodies[0]?.instructions ?? "");
    check(sentInstructions.includes("ACTP gateway tools are enabled."), "the system prompt did not explain the ACTP tools");
    check(sentInstructions.includes("actp.find") && sentInstructions.includes("actp.run"), "the system prompt did not name actp.find and actp.run");
    check(sentInstructions.includes("q_extract"), "the system prompt did not explain q_extract");
    console.log("4b. system prompt includes the ACTP usage guide (actp.find, actp.run, q_extract, approvals)");

    const findOutput = seen.outputs.find(output => Array.isArray((output as { t?: unknown }).t));
    check(findOutput, "actp.find output was not returned to the model");
    check(((findOutput as { t: { name: string }[] }).t ?? []).some(tool => tool.name.includes("summary_get")), "actp.find did not return the demo summary tool");
    console.log(`5. actp.find returned ${(findOutput as { t: unknown[] }).t.length} tool(s) to the model`);

    const runOutputs = seen.outputs.filter(output => "ok" in output);
    check(runOutputs.length >= 2, "actp.run outputs were not returned to the model");
    const extracted = runOutputs.find(output => (output as { val?: unknown }).val !== undefined) as { val: { total: number; status: string } };
    check(extracted, "q_extract did not return an inline value");
    check(extracted.val.total === 40 && extracted.val.status === "ok", `unexpected extracted value: ${JSON.stringify(extracted.val)}`);
    console.log(`6. actp.run q_extract → ${JSON.stringify(extracted.val)} (${size(extracted).bytes} bytes sent to the model)`);

    const rawRef = runOutputs.find(output => (output as { mode?: string }).mode === "ref") as { mode: string; fp: { content_withheld?: boolean; bytes?: number } };
    check(rawRef, "the large raw result was not kept as a CAS ref");
    check(rawRef.fp.content_withheld === true, "the large raw result was not withheld from the conversation");
    const refSize = size(rawRef);
    check(rawSize.bytes > refSize.bytes * 2, `expected the CAS ref (${refSize.bytes} bytes) to be much smaller than the raw payload (${rawSize.bytes} bytes)`);
    console.log(`7. large raw result: ${rawSize.bytes} bytes (~${rawSize.tokens} tokens) stayed in the broker CAS; the model saw ${refSize.bytes} bytes (~${refSize.tokens} tokens), ${Math.round((1 - refSize.bytes / rawSize.bytes) * 100)}% smaller`);

    // Fail-closed: a missing gateway never crashes the run.
    const missing = await callActpGateway({ command: "/nonexistent/actp-binary" }, "actp.find", { query: "*", detail: "compact", k: 1 });
    check(!missing.ok && missing.code === "ACTP_UNAVAILABLE", `expected ACTP_UNAVAILABLE, got ${JSON.stringify(missing)}`);
    console.log(`8. missing gateway fails closed: ${missing.code} — ${missing.error}`);

    // Workspace settings: actp.enabled reaches the scan's agents.
    const workspaceHome = join(root, "workspace-home");
    const project = join(root, "project");
    await mkdir(project, { recursive: true });
    await writeFile(join(project, "app.ts"), "export const a = 1;\n");
    const { LocalWorkspace } = await import("../src/core/workspace");
    const { withReviews } = await import("../tests/harnesses/code-scanning/review-fixture");
    const agentSeen: { tools?: string[]; actp?: unknown }[] = [];
    const scanClient = {
      async run<T>(options: { tools?: { definitions: { name: string }[] }; actp?: unknown; name: string; prompt: string; schema: z.ZodType<T> }) {
        agentSeen.push({ tools: options.tools?.definitions.map(tool => tool.name), actp: options.actp });
        return options.schema.parse(withReviews(options.name === "Recon" ? { overview: "Fixture", stack: [], entryPoints: [], trustBoundaries: [], risks: [] } : { findings: [] }, options.prompt));
      },
    };
    const workspace = new LocalWorkspace({ home: workspaceHome, clientFactory: () => scanClient as never });
    try {
      const saved = await workspace.updateSettings({ actp: { enabled: true, home } });
      check(saved.actp?.enabled === true && saved.actp.home === home, "actp settings were not saved");
      const started = await workspace.startScan({ path: project, workers: 1, steps: 4 });
      const finished = await workspace.waitForScan(started.id);
      check(finished.state === "complete", `scan did not complete: ${finished.state}`);
      check(agentSeen.length > 0, "no scan agent ran");
      check(agentSeen.every(item => item.tools?.includes("actp.find") && item.tools?.includes("read_file")), "scan agents did not receive ACTP + source tools");
      check(agentSeen.every(item => JSON.stringify(item.actp) === JSON.stringify({ home })), "scan agents did not receive the ACTP options");
      console.log(`9. workspace settings: actp.enabled reached ${agentSeen.length} scan agent(s) with tools ${agentSeen[0]!.tools!.join(", ")}`);
    } finally {
      await workspace.shutdown();
    }
    console.log("\nALL SIMULATION CHECKS PASSED");
  } finally {
    if (process.env.ACTP_SIM_KEEP === "1") console.log(`Kept simulation files at ${root}`);
    else await rm(root, { recursive: true, force: true });
  }
}

await main();
