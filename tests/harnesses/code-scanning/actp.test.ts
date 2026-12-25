import { afterEach, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import {
  actpToolArgumentSchemas, actpToolSet, callActpGateway, gatewayArguments,
  parseActpToolArguments, parseGatewayOutput, summarizeActpResult,
} from "../../../src/harnesses/code-scanning/actp";
import {
  actpToolSetFor, isActpTool, runActpTool, OpenAIClient,
} from "../../../src/harnesses/code-scanning/openai";
import { actpGuide, systemPrompt, systemPromptFor } from "../../../src/harnesses/code-scanning/prompts";
import { scanToolSet } from "../../../src/harnesses/code-scanning/tools";
import { ChatCompletionsClient } from "../../../src/providers/chat-completions";
import { AnthropicClient } from "../../../src/providers/anthropic";
import { CodexClient } from "../../../src/providers/subscription";

const directories: string[] = [];
afterEach(async () => {
  await Promise.all(directories.splice(0).map(dir => rm(dir, { recursive: true, force: true })));
});

const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));

/** A tiny OpenAI Responses API double: records the request bodies and can call tools. */
function responsesServer(turns: ((body: any) => any)[]) {
  const bodies: any[] = [];
  let index = 0;
  const request = async (_url: string, init: RequestInit): Promise<Response> => {
    const body = JSON.parse(String(init.body));
    bodies.push(body);
    const turn = turns[Math.min(index++, turns.length - 1)]!;
    return new Response(JSON.stringify(turn(body)), { status: 200, headers: { "Content-Type": "application/json" } });
  };
  return { request, bodies };
}
const responseJSON = (output: unknown[], usage = { input_tokens: 10, output_tokens: 5 }) => ({
  id: "resp_1", status: "completed", output, usage,
});
const finalText = (text: string) => responseJSON([{ type: "message", content: [{ type: "output_text", text }] }]);

describe("ACTP gateway toolset", () => {
  test("defines only the two kernel primitives and validates strict arguments", () => {
    expect(actpToolSet.definitions.map(tool => tool.name)).toEqual(["actp.find", "actp.run"]);
    expect(isActpTool("actp.find")).toBe(true);
    expect(isActpTool("actp.run")).toBe(true);
    expect(isActpTool("read_file")).toBe(false);
    expect(parseActpToolArguments("actp.find", { query: "*", detail: "catalog", k: 5 })).toEqual({ query: "*", detail: "catalog", k: 5 });
    expect(parseActpToolArguments("actp.run", { plan: "return 1", session_handle: "", approval_id: "" })).toEqual({ plan: "return 1", session_handle: "", approval_id: "" });
    // Every argument is required so the schema is strict-compatible for API providers.
    for (const definition of actpToolSet.definitions) {
      expect(definition.parameters.required).toEqual(Object.keys(definition.parameters.properties));
      expect(definition.parameters.additionalProperties).toBe(false);
    }
    expect(() => actpToolSet.parse("actp.find", { query: "*" })).toThrow("Invalid ACTP tool arguments.");
    expect(() => actpToolSet.parse("actp.run", { plan: "return 1" })).toThrow("Invalid ACTP tool arguments.");
    expect(() => actpToolSet.parse("read_file", { path: "a.ts", start: 1 })).toThrow("Invalid ACTP tool request.");
    expect(() => actpToolSet.parse("actp.find", { query: "*", detail: "bogus", k: 5 })).toThrow();
  });

  test("combines with another toolset without duplicating ACTP definitions", () => {
    const combined = actpToolSetFor(scanToolSet);
    const names = combined.definitions.map(tool => tool.name);
    expect(names.filter(name => name === "actp.find")).toHaveLength(1);
    expect(names.filter(name => name === "actp.run")).toHaveLength(1);
    expect(names).toContain("read_file");
    expect(names).toContain("search");
    expect(names).toContain("list_files");
    expect(names).toContain("graph_neighbors");
    expect(combined.parse("actp.find", { query: "x", detail: "compact", k: 1 })).toEqual({ query: "x", detail: "compact", k: 1 });
    expect(combined.parse("read_file", { path: "a.ts", start: 1 })).toEqual({ path: "a.ts", start: 1 });
  });

  test("omits empty optional arguments so the gateway does not treat them as an approval id", () => {
    expect(gatewayArguments("actp.run", { plan: "return 1", session_handle: "", approval_id: "" })).toEqual({ plan: "return 1" });
    expect(gatewayArguments("actp.run", { plan: "return 1", session_handle: "s1", approval_id: "apr_123" })).toEqual({ plan: "return 1", session_handle: "s1", approval_id: "apr_123" });
    expect(gatewayArguments("actp.find", { query: "logs", detail: "compact", k: 3 })).toEqual({ query: "logs", detail: "compact", k: 3 });
  });

  test("parses JSON-RPC results and errors without throwing", () => {
    const ok = parseGatewayOutput('{"jsonrpc":"2.0","id":1,"result":{"structuredContent":{"ok":true,"val":2},"isError":false}}');
    expect(ok).toEqual({ ok: true, result: { ok: true, val: 2 } });
    const toolError = parseGatewayOutput('{"jsonrpc":"2.0","id":1,"result":{"structuredContent":{"ok":false,"code":"COMPILE_ERROR","error":"boom"},"isError":true}}');
    expect(toolError.ok).toBe(false);
    expect(toolError.code).toBe("COMPILE_ERROR");
    expect(toolError.error).toBe("boom");
    const rpcError = parseGatewayOutput('{"jsonrpc":"2.0","id":1,"error":{"code":-32600,"message":"Parse error."}}');
    expect(rpcError).toEqual({ ok: false, code: "ACTP_ERROR", error: "Parse error.", result: { rpcCode: -32600 } });
    const empty = parseGatewayOutput("not json at all");
    expect(empty.ok).toBe(false);
    expect(empty.code).toBe("ACTP_BAD_RESPONSE");
    const noisy = parseGatewayOutput('log line\n{"jsonrpc":"2.0","id":1,"result":{"structuredContent":{"ok":true},"isError":false}}\nmore');
    expect(noisy).toEqual({ ok: true, result: { ok: true } });
  });

  test("preserves native content-only errors and rejects invalid response envelopes", () => {
    const reply = (result: unknown, id = 1) => JSON.stringify({ jsonrpc: "2.0", id, result });
    const body = { ok: false, code: "INVALID_PARAMS", error: "Invalid discovery parameters." };
    expect(parseGatewayOutput(reply({ content: [{ type: "text", text: JSON.stringify(body) }], isError: true })))
      .toEqual({ ok: false, code: body.code, error: body.error, result: body });
    expect(parseGatewayOutput(reply({ structuredContent: body, isError: false })).ok).toBe(false);
    const valid = reply({ structuredContent: { ok: true, val: 2 }, isError: false });
    expect(parseGatewayOutput(reply({ structuredContent: { ok: true }, isError: false }, 2)).code).toBe("ACTP_BAD_RESPONSE");
    expect(parseGatewayOutput(valid + "\n" + valid).code).toBe("ACTP_BAD_RESPONSE");
    expect(parseGatewayOutput(reply({ structuredContent: { ok: true } })).code).toBe("ACTP_BAD_RESPONSE");
    expect(parseGatewayOutput(reply({ isError: false })).code).toBe("ACTP_BAD_RESPONSE");
  });

  test("gateway arguments reject coercion and identity rewriting", () => {
    expect(() => gatewayArguments("actp.find", { query: "*", k: "5" })).toThrow();
    expect(() => gatewayArguments("actp.find", { query: null })).toThrow();
    expect(() => gatewayArguments("actp.run", { plan: " " })).toThrow();
    expect(() => gatewayArguments("actp.run", { plan: "return 1", session_handle: " session " })).toThrow();
    expect(() => gatewayArguments("actp.run", { plan: "return 1", session_handle: "x".repeat(65) })).toThrow();
    expect(() => gatewayArguments("actp.run", { plan: "return 1", approval_id: " apr_123 " })).toThrow();
    expect(gatewayArguments("actp.find", {})).toEqual({ query: "*", detail: "compact", k: 10 });
  });

  test("summarizes find and run results", () => {
    expect(summarizeActpResult("actp.find", { ok: false, error: "x" })).toContain("failed");
    expect(summarizeActpResult("actp.find", { ok: true, result: { m: "c", t: ["a", "b"] } })).toBe("2 tool(s) found.");
    expect(summarizeActpResult("actp.find", { ok: true, result: { m: "cat", ns: { a: {}, b: {} } } })).toBe("2 namespace(s) found.");
    expect(summarizeActpResult("actp.run", { ok: true, result: { ok: false, code: "IFC_INTEGRITY_BLOCK", error: "blocked" } })).toBe("actp.run failed (IFC_INTEGRITY_BLOCK): blocked");
    expect(summarizeActpResult("actp.run", { ok: true, result: { ok: true, val: 1 } })).toBe("actp.run finished.");
  });

  test("runActpTool returns the result or a fail-closed error object for a missing gateway", async () => {
    const missing = await runActpTool({ command: "/nonexistent/actp-binary" }, "actp.find", { query: "*", detail: "compact", k: 1 });
    expect(missing).toMatchObject({ error: expect.stringContaining("ACTP gateway could not run"), code: "ACTP_UNAVAILABLE" });
  });

  test("a cancelled request does not launch a gateway", async () => {
    const controller = new AbortController();
    controller.abort();
    const result = await runActpTool({ command: "/nonexistent/actp-binary" }, "actp.find",
      { query: "*", detail: "compact", k: 1 }, controller.signal);
    expect(result).toMatchObject({ ok: false, code: "ACTP_CANCELLED", recoverable: false });
  });

  test("Chat Completions rejects tool requests during tool-free passes", async () => {
    const bodies: any[] = [];
    let dispatched = false;
    const client = new ChatCompletionsClient("k", "m", "http://127.0.0.1:1", "Test", async (_url, init) => {
      bodies.push(JSON.parse(String(init.body)));
      return new Response(JSON.stringify({ choices: [{ finish_reason: "tool_calls", message: {
        content: null, tool_calls: [{ id: "t1", type: "function", function: {
          name: "read_file", arguments: JSON.stringify({ path: "a.ts", start: 1 }),
        } }],
      } }], usage: { prompt_tokens: 1, completion_tokens: 1 } }), { status: 200, headers: { "Content-Type": "application/json" } });
    });
    await expect(client.run({ name: "Sim", prompt: "p", schema: z.object({ done: z.boolean() }),
      signal: new AbortController().signal, steps: 1, allowTools: false, actp: {},
      onTool: () => { dispatched = true; return {}; }, onUsage() {}, onEvent() {},
    })).rejects.toThrow("unavailable tool call");
    expect(bodies[0].tools).toBeUndefined();
    expect(dispatched).toBe(false);
  });

  test("calls the real local ACTP gateway over stdio when it is installed", async () => {
    const probe = Bun.spawnSync(["actp", "--version"], { stdout: "pipe", stderr: "pipe" });
    if (probe.exitCode !== 0) return; // the gateway is an optional local add-on
    const found = await callActpGateway({}, "actp.find", { query: "web_search", detail: "compact", k: 3 });
    expect(found.ok).toBe(true);
    expect((found.result as any).m).toBe("c");
    expect(Array.isArray((found.result as any).t)).toBe(true);
    expect(summarizeActpResult("actp.find", found)).toMatch(/tool\(s\) found|namespace/);
    const ran = await callActpGateway({}, "actp.run", { plan: 'return [{"a":1},{"a":2},{"a":3}] | filter(a > 1) | count()', session_handle: "omoph-sim", approval_id: "" });
    expect(ran.ok).toBe(true);
    expect((ran.result as any).val).toBe(2);
    expect((ran.result as any).session_handle).toBe("omoph-sim");
    const bad = await callActpGateway({}, "actp.run", { plan: "return nope()", session_handle: "", approval_id: "" });
    expect(bad.ok).toBe(false);
    expect(bad.code).toBe("COMPILE_ERROR");
  });
});

describe("OpenAI Responses client with ACTP", () => {
  test("sends ACTP definitions, executes actp.find via the gateway, and returns the result to the model", async () => {
    const approved = new Map<string, unknown>();
    const server = responsesServer([
      () => responseJSON([{ type: "function_call", call_id: "call_1", name: "actp.find", arguments: JSON.stringify({ query: "*", detail: "catalog", k: 5 }) }]),
      () => finalText('{"done":true}'),
    ]);
    const client = new OpenAIClient("test-key", "test-model", "http://127.0.0.1:1", server.request as never);
    const result = await client.run({
      name: "Sim", prompt: "Find tools", schema: z.object({ done: z.boolean() }), signal: new AbortController().signal, steps: 3,
      actp: {}, onTool: () => { throw new Error("onTool must not run for ACTP primitives"); },
      onUsage() {}, onEvent() {},
    });
    expect(result).toEqual({ done: true });
    const defs = server.bodies[0].tools as { name: string }[];
    expect(defs.map(tool => tool.name).slice(0, 2)).toEqual(["actp.find", "actp.run"]);
    expect(defs.map(tool => tool.name)).toContain("read_file");
    const callOutput = server.bodies[1].input.find((item: any) => item.type === "function_call_output");
    expect(callOutput.call_id).toBe("call_1");
    const payload = JSON.parse(callOutput.output);
    expect(payload.m).toBe("cat");
    expect(payload.n).toBeGreaterThan(0);
  });

  test("exposes ACTP plus source tools and routes each call to the right place", async () => {
    const server = responsesServer([
      () => responseJSON([
        { type: "function_call", call_id: "call_1", name: "read_file", arguments: JSON.stringify({ path: "a.ts", start: 1 }) },
        { type: "function_call", call_id: "call_2", name: "actp.run", arguments: JSON.stringify({ plan: 'return [1,2,3] | count()', session_handle: "", approval_id: "" }) },
      ]),
      () => finalText('{"done":true}'),
    ]);
    const client = new OpenAIClient("test-key", "test-model", "http://127.0.0.1:1", server.request as never);
    const seen: string[] = [];
    const result = await client.run({
      name: "Sim", prompt: "Find tools", schema: z.object({ done: z.boolean() }), signal: new AbortController().signal, steps: 3,
      actp: {}, onTool: (name) => { seen.push(name); return { source: "1: x" }; },
      onUsage() {}, onEvent() {},
    });
    expect(result).toEqual({ done: true });
    expect(seen).toEqual(["read_file"]);
    const names = (server.bodies[0].tools as { name: string }[]).map(tool => tool.name);
    expect(names).toContain("actp.find");
    expect(names).toContain("read_file");
    const outputs = server.bodies[1].input.filter((item: any) => item.type === "function_call_output");
    expect(JSON.parse(outputs[0].output)).toEqual({ source: "1: x" });
    expect(JSON.parse(outputs[1].output).val).toBe(3);
  });

  test("a missing gateway fails closed without crashing the run", async () => {
    const server = responsesServer([
      () => responseJSON([{ type: "function_call", call_id: "call_1", name: "actp.find", arguments: JSON.stringify({ query: "*", detail: "catalog", k: 1 }) }]),
      () => finalText('{"done":true}'),
    ]);
    const client = new OpenAIClient("test-key", "test-model", "http://127.0.0.1:1", server.request as never);
    const result = await client.run({
      name: "Sim", prompt: "Find tools", schema: z.object({ done: z.boolean() }), signal: new AbortController().signal, steps: 3,
      actp: { command: "/nonexistent/actp-binary" }, onTool: () => ({ never: true }),
      onUsage() {}, onEvent() {},
    });
    expect(result).toEqual({ done: true });
    const output = JSON.parse(server.bodies[1].input.find((item: any) => item.type === "function_call_output").output);
    expect(output.code).toBe("ACTP_UNAVAILABLE");
  });

  test("without ACTP the definitions stay the original source tools only", async () => {
    const server = responsesServer([() => finalText('{"done":true}')]);
    const client = new OpenAIClient("test-key", "test-model", "http://127.0.0.1:1", server.request as never);
    await client.run({
      name: "Sim", prompt: "Find tools", schema: z.object({ done: z.boolean() }), signal: new AbortController().signal, steps: 1,
      onTool: () => ({}), onUsage() {}, onEvent() {},
    });
    const names = (server.bodies[0].tools as { name: string }[]).map(tool => tool.name);
    expect(names).toEqual(["graph_neighbors", "list_files", "read_file", "search"]);
  });
});

describe("ACTP system prompt guidance", () => {
  test("the ACTP guide is added only when ACTP is enabled", () => {
    expect(systemPromptFor({})).toBe(systemPrompt);
    expect(systemPromptFor({ actp: undefined })).toBe(systemPrompt);
    expect(systemPromptFor({ actp: {} })).toBe(`${systemPrompt}\n${actpGuide}`);
    expect(systemPrompt).not.toContain("actp.find");
    expect(actpGuide).toContain("actp.find");
    expect(actpGuide).toContain("actp.run");
  });

  test("the guide explains the gateway's real shapes and safe error handling", () => {
    for (const phrase of [
      "actp.find",
      "actp.run",
      "detail",
      "catalog",
      "q_extract",
      "0..4095",
      '"mode":"ref"',
      "content_withheld",
      "APPROVAL_REQUIRED",
      "approval_id",
      "actp approvals show <approval_id>",
      "actp approve <approval_id>",
      "EXECUTION_OUTCOME_UNKNOWN",
      "APPROVAL_IN_PROGRESS",
      "Q_EXTRACT_VIOLATION",
      "COMPILE_ERROR",
      "UNKNOWN_TOOL",
      "cap(\"$0\")",
      "untrusted data",
    ]) expect(actpGuide).toContain(phrase);
  });

  test("all four clients put the ACTP guide in the system prompt only when ACTP is on", async () => {
    // Responses
    const responsesBodies: any[] = [];
    const responses = new OpenAIClient("k", "m", "http://127.0.0.1:1", async (_url, init) => {
      responsesBodies.push(JSON.parse(String(init.body)));
      return new Response(JSON.stringify(responseJSON([{ type: "message", content: [{ type: "output_text", text: '{"done":true}' }] }])), { status: 200, headers: { "Content-Type": "application/json" } });
    });
    for (const actp of [undefined, {}]) {
      await responses.run({ name: "Sim", prompt: "p", schema: z.object({ done: z.boolean() }), signal: new AbortController().signal, steps: 1, ...(actp ? { actp } : {}), onTool: () => ({}), onUsage() {}, onEvent() {} });
    }
    expect(responsesBodies[0].instructions).toBe(systemPrompt);
    expect(responsesBodies[1].instructions).toBe(systemPromptFor({ actp: {} }));
    expect(responsesBodies[1].instructions).not.toBe(responsesBodies[0].instructions);

    // Chat Completions
    const chatBodies: any[] = [];
    const chat = new ChatCompletionsClient("k", "m", "http://127.0.0.1:1", "Test", async (_url, init) => {
      chatBodies.push(JSON.parse(String(init.body)));
      return new Response(JSON.stringify({ choices: [{ finish_reason: "stop", message: { content: '{"done":true}' } }], usage: { prompt_tokens: 1, completion_tokens: 1 } }), { status: 200, headers: { "Content-Type": "application/json" } });
    });
    for (const actp of [undefined, {}]) {
      await chat.run({ name: "Sim", prompt: "p", schema: z.object({ done: z.boolean() }), signal: new AbortController().signal, steps: 1, ...(actp ? { actp } : {}), onTool: () => ({}), onUsage() {}, onEvent() {} });
    }
    expect(chatBodies[0].messages[0]).toEqual({ role: "system", content: systemPrompt });
    expect(chatBodies[1].messages[0]).toEqual({ role: "system", content: systemPromptFor({ actp: {} }) });

    // Anthropic
    const anthropicBodies: any[] = [];
    const anthropic = new AnthropicClient("k", "m", async (_url, init) => {
      anthropicBodies.push(JSON.parse(String(init.body)));
      return new Response(JSON.stringify({ content: [{ type: "text", text: '{"done":true}' }], stop_reason: "end_turn", usage: { input_tokens: 1, output_tokens: 1 } }), { status: 200, headers: { "Content-Type": "application/json" } });
    });
    for (const actp of [undefined, {}]) {
      await anthropic.run({ name: "Sim", prompt: "p", schema: z.object({ done: z.boolean() }), signal: new AbortController().signal, steps: 1, ...(actp ? { actp } : {}), onTool: () => ({}), onUsage() {}, onEvent() {} });
    }
    expect(anthropicBodies[0].system).toBe(systemPrompt);
    expect(anthropicBodies[1].system).toBe(systemPromptFor({ actp: {} }));

    // Subscription (Codex) — the system prompt is part of the stdin prompt sent to the CLI
    const inputs: string[] = [];
    const codex = new CodexClient("test", undefined, { runner: async request => {
      if (request.args.includes("status")) return { stdout: "Logged in using ChatGPT", stderr: "", exitCode: 0 };
      inputs.push(request.input ?? "");
      return { stdout: [JSON.stringify({ type: "thread.started", thread_id: "t" }), JSON.stringify({ type: "item.completed", item: { type: "agent_message", text: JSON.stringify({ response: { kind: "result", result: { done: true } } }) } }), JSON.stringify({ type: "turn.completed", usage: { input_tokens: 1, output_tokens: 1 } })].join("\n"), stderr: "", exitCode: 0 };
    } });
    for (const actp of [undefined, {}]) {
      await codex.run({ name: "Sim", prompt: "p", schema: z.object({ done: z.boolean() }), signal: new AbortController().signal, steps: 1, ...(actp ? { actp } : {}), onTool: () => ({}), onUsage() {}, onEvent() {} });
    }
    expect(inputs[0]).toContain(systemPrompt);
    expect(inputs[0]).not.toContain("ACTP gateway tools are enabled.");
    expect(inputs[1]).toContain(actpGuide);
  });
});

describe("Chat Completions and Anthropic clients with ACTP", () => {
  test("ChatCompletions sends ACTP definitions and routes actp.run through the gateway", async () => {
    const bodies: any[] = [];
    const turns = [
      { choices: [{ finish_reason: "tool_calls", message: { content: null, tool_calls: [{ id: "t1", type: "function", function: { name: "actp.run", arguments: JSON.stringify({ plan: "return [1,2,3] | filter(x > 1) | count()", session_handle: "", approval_id: "" }) } }] } }], usage: { prompt_tokens: 5, completion_tokens: 2 } },
      { choices: [{ finish_reason: "stop", message: { content: '{"done":true}' } }], usage: { prompt_tokens: 6, completion_tokens: 3 } },
    ];
    let index = 0;
    const client = new ChatCompletionsClient("k", "m", "http://127.0.0.1:1", "Test", async (_url, init) => {
      bodies.push(JSON.parse(String(init.body)));
      return new Response(JSON.stringify(turns[Math.min(index++, 1)]), { status: 200, headers: { "Content-Type": "application/json" } });
    });
    const result = await client.run({
      name: "Sim", prompt: "p", schema: z.object({ done: z.boolean() }), signal: new AbortController().signal, steps: 3,
      actp: {}, onTool: () => { throw new Error("onTool must not run for ACTP"); }, onUsage() {}, onEvent() {},
    });
    expect(result).toEqual({ done: true });
    const toolNames = (bodies[0].tools as any[]).map((tool: any) => tool.function.name);
    expect(toolNames.slice(0, 2)).toEqual(["actp.find", "actp.run"]);
    expect(toolNames).toContain("read_file");
    const toolMessage = bodies[1].messages.find((message: any) => message.role === "tool");
    expect(JSON.parse(toolMessage.content).val).toBe(2);
  });

  test("Anthropic sends ACTP definitions and routes actp.find through the gateway", async () => {
    const bodies: any[] = [];
    const turns = [
      { content: [{ type: "tool_use", id: "tu1", name: "actp.find", input: { query: "*", detail: "catalog", k: 1 } }], stop_reason: "tool_use", usage: { input_tokens: 5, output_tokens: 2 } },
      { content: [{ type: "text", text: '{"done":true}' }], stop_reason: "end_turn", usage: { input_tokens: 6, output_tokens: 3 } },
    ];
    let index = 0;
    const client = new AnthropicClient("k", "m", async (_url, init) => {
      bodies.push(JSON.parse(String(init.body)));
      return new Response(JSON.stringify(turns[Math.min(index++, 1)]), { status: 200, headers: { "Content-Type": "application/json" } });
    });
    const result = await client.run({
      name: "Sim", prompt: "p", schema: z.object({ done: z.boolean() }), signal: new AbortController().signal, steps: 3,
      actp: {}, onTool: () => { throw new Error("onTool must not run for ACTP"); }, onUsage() {}, onEvent() {},
    });
    expect(result).toEqual({ done: true });
    const names = (bodies[0].tools as any[]).map((tool: any) => tool.name);
    expect(names.slice(0, 2)).toEqual(["actp.find", "actp.run"]);
    expect(names).toContain("read_file");
    const toolResult = bodies[1].messages[2].content.find((block: any) => block.type === "tool_result");
    expect(JSON.parse(toolResult.content).m).toBe("cat");
  });
});
