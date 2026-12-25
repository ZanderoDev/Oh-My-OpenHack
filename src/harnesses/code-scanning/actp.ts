import { z } from "zod";
import { createToolSet, type ToolCall, type ToolSet } from "./tools";

/**
 * ACTP toolset: the kernel primitives of the ACTP Gateway
 * (Algebraic Capability Transport Protocol, `actp.find` + `actp.run`).
 *
 * Instead of one definition per tool, a model sees two stable tools and keeps
 * intermediate results inside the broker's Capability CAS by composing ACTP-IR
 * plans. Only the plan and the final value travel through the conversation,
 * so fewer tokens are spent.
 *
 * The gateway itself (`actp`) is an optional local add-on: when it is not
 * installed or reachable the calls fail closed with a readable error and the
 * rest of OpenHack keeps working.
 */

export const actpToolArgumentSchemas = {
  "actp.find": z.object({
    query: z.string().describe("Keyword search or * for the namespace catalog"),
    detail: z.enum(["compact", "full", "catalog"]).describe("compact, full or catalog"),
    k: z.number().int().min(1).max(100).describe("Maximum results (1-100)"),
  }).strict(),
  "actp.run": z.object({
    plan: z.string().describe("ACTP-IR plan: t = ns.tool(); return t | filter(...) | count()"),
    session_handle: z.string().describe("Optional principal-scoped session handle; empty for the default"),
    approval_id: z.string().describe("Optional apr_* approval ID for a HIGH_SINK retry; empty for none"),
  }).strict(),
} as const;

export type ActpToolName = keyof typeof actpToolArgumentSchemas;

const definitions = [
  {
    name: "actp.find",
    description: "Discover ACTP gateway tools. Search by keyword, or use query * for the namespace catalog.",
    parameters: {
      type: "object" as const,
      properties: {
        query: { type: "string", description: "Keyword search or * for the namespace catalog" },
        detail: { type: "string", enum: ["compact", "full", "catalog"], description: "compact, full or catalog" },
        k: { type: "integer", description: "Maximum results (1-100)" },
      },
      required: ["query", "detail", "k"],
      additionalProperties: false as const,
    },
  },
  {
    name: "actp.run",
    description: "Run an ACTP-IR plan inside the gateway broker with capability handles and approval enforcement.",
    parameters: {
      type: "object" as const,
      properties: {
        plan: { type: "string", description: "ACTP-IR plan: t = ns.tool(); return t | filter(...) | count()" },
        session_handle: { type: "string", description: "Optional principal-scoped session handle; empty for the default" },
        approval_id: { type: "string", description: "Optional apr_* approval ID for a HIGH_SINK retry; empty for none" },
      },
      required: ["plan", "session_handle", "approval_id"],
      additionalProperties: false as const,
    },
  },
];

export function parseActpToolArguments(name: string, input: unknown): Record<string, unknown> {
  if (!Object.hasOwn(actpToolArgumentSchemas, name)) throw new Error("Invalid ACTP tool request.");
  const result = actpToolArgumentSchemas[name as ActpToolName].safeParse(input);
  if (!result.success) throw new Error("Invalid ACTP tool arguments.");
  return result.data;
}

export const actpToolSet: ToolSet = {
  definitions,
  callSchema: z.union([
    z.object({ name: z.literal("actp.find"), args: actpToolArgumentSchemas["actp.find"] }).strict(),
    z.object({ name: z.literal("actp.run"), args: actpToolArgumentSchemas["actp.run"] }).strict(),
  ]) as unknown as z.ZodType<ToolCall>,
  argumentSchema: name => Object.hasOwn(actpToolArgumentSchemas, name) ? actpToolArgumentSchemas[name as ActpToolName] as never : undefined,
  parse: parseActpToolArguments,
};

/** The gateway's response envelope for a native call. */
export interface ActpCallResponse {
  ok: boolean;
  result?: unknown;
  error?: string;
  code?: string;
}

export interface ActpGatewayOptions {
  /** Default `actp`; a full command path when it is not on PATH. */
  command?: string;
  /** Directory holding `.actp` state; defaults to the user's home directory. */
  home?: string;
  timeoutMs?: number;
}

// Do not expose the scanner's provider credentials to the gateway or its children.
// Other environment settings remain available for existing, explicitly configured MCP tools.
const SCANNER_CREDENTIALS = new Set(["OPENAI_API_KEY", "ANTHROPIC_API_KEY", "MORPH_API_KEY"]);
function actpEnvironment(): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (value !== undefined && !SCANNER_CREDENTIALS.has(key.toUpperCase())) env[key] = value;
  }
  return { ...env, PYTHONIOENCODING: "utf-8", PYTHONDONTWRITEBYTECODE: "1" };
}

const MAX_ACTP_STDOUT_BYTES = 8 * 1024 * 1024;
const MAX_ACTP_STDERR_BYTES = 256 * 1024;
class ActpOutputLimitError extends Error {}

async function readActpOutput(stream: ReadableStream<Uint8Array>, limit: number, signal: AbortSignal): Promise<string> {
  const reader = stream.getReader();
  const stop = () => { void reader.cancel().catch(() => {}); };
  if (signal.aborted) stop();
  else signal.addEventListener("abort", stop, { once: true });
  const decoder = new TextDecoder();
  const chunks: string[] = [];
  let bytes = 0;
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      bytes += value.byteLength;
      if (bytes > limit) {
        void reader.cancel().catch(() => {});
        throw new ActpOutputLimitError("ACTP gateway output exceeded its limit.");
      }
      chunks.push(decoder.decode(value, { stream: true }));
    }
    chunks.push(decoder.decode());
    return chunks.join("");
  } finally {
    signal.removeEventListener("abort", stop);
    reader.releaseLock();
  }
}

/**
 * Calls the local ACTP gateway over its stdio MCP server.
 * The same shape as the engine's stdio invocation: one JSON-RPC request per
 * call, answered with a JSON-RPC envelope on stdout.
 */
export async function callActpGateway(options: ActpGatewayOptions, tool: ActpToolName, args: Record<string, unknown>, signal?: AbortSignal): Promise<ActpCallResponse> {
  const command = options.command?.trim() || "actp";
  const home = options.home?.trim();
  const argv = [...(home ? ["--home", home] : []), "serve", "--stdio", "--mode", "native"];
  const cancelled = (): ActpCallResponse => ({ ok: false, code: "ACTP_CANCELLED", error: "ACTP gateway call cancelled; external effects may be unknown." });
  const timedOut = (): ActpCallResponse => ({ ok: false, code: "ACTP_TIMEOUT", error: "ACTP gateway timed out; external effects may be unknown." });
  if (signal?.aborted) return cancelled();
  const controller = new AbortController();
  let timeout = false;
  const cancel = () => controller.abort();
  signal?.addEventListener("abort", cancel, { once: true });
  const timer = setTimeout(() => { timeout = true; controller.abort(); }, options.timeoutMs ?? 60_000);
  let terminate: (() => void) | undefined;
  let completedNormally = false;
  try {
    let requestArgs: Record<string, unknown>;
    try { requestArgs = gatewayArguments(tool, args); }
    catch { return { ok: false, code: "INVALID_PARAMS", error: "Invalid ACTP tool arguments." }; }
    if (signal?.aborted) return cancelled();
    const proc = Bun.spawn([command, ...argv], { stdin: "pipe", stdout: "pipe", stderr: "pipe", env: actpEnvironment() });
    terminate = () => { try { proc.kill("SIGKILL"); } catch { /* already exited */ } };
    const stopped = new Promise<never>((_resolve, reject) => {
      const stop = () => { terminate?.(); reject(new Error("ACTP gateway interrupted.")); };
      if (controller.signal.aborted) stop();
      else controller.signal.addEventListener("abort", stop, { once: true });
    });
    // Begin draining both pipes before writing; cap each independently.
    const completed = Promise.all([
      readActpOutput(proc.stdout, MAX_ACTP_STDOUT_BYTES, controller.signal),
      readActpOutput(proc.stderr, MAX_ACTP_STDERR_BYTES, controller.signal),
      proc.exited,
      (async () => {
        proc.stdin.write(JSON.stringify({
          jsonrpc: "2.0", id: 1, method: "tools/call",
          params: { name: tool, arguments: requestArgs },
        }) + "\n");
        await proc.stdin.end();
      })(),
    ] as const);
    const [out, , code] = await Promise.race([completed, stopped]);
    completedNormally = true;
    if (signal?.aborted) return cancelled();
    if (timeout) return timedOut();
    if (code !== 0 || !out.trim()) return { ok: false, code: "ACTP_UNAVAILABLE", error: "ACTP gateway exited without a successful response; external effects may be unknown." };
    return parseGatewayOutput(out);
  } catch (error) {
    if (signal?.aborted) return cancelled();
    if (timeout) return timedOut();
    if (error instanceof ActpOutputLimitError) return { ok: false, code: "ACTP_OUTPUT_LIMIT", error: "ACTP gateway output exceeded its limit; external effects may be unknown." };
    // Child-process diagnostics can contain credentials or arbitrary upstream text.
    return { ok: false, code: "ACTP_UNAVAILABLE", error: "ACTP gateway could not run or complete; external effects may be unknown." };
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener("abort", cancel);
    if (!completedNormally) { controller.abort(); terminate?.(); }
  }
}

/**
 * The arguments sent to the gateway: empty optional strings are omitted, never
 * sent as "". ACTP treats `approval_id: ""` as an approval id to look up and
 * rejects the call with INVALID_APPROVAL; a missing key means "no approval".
 */
export function gatewayArguments(tool: ActpToolName, args: Record<string, unknown>): Record<string, unknown> {
  if (tool === "actp.find") {
    const query = args.query === undefined ? "*" : args.query;
    const detail = args.detail === undefined ? "compact" : args.detail;
    const k = args.k === undefined ? 10 : args.k;
    return parseActpToolArguments(tool, { query, detail, k });
  }
  if (tool !== "actp.run") throw new Error("Invalid ACTP tool request.");
  const parsed = parseActpToolArguments(tool, {
    plan: args.plan,
    session_handle: args.session_handle ?? "",
    approval_id: args.approval_id ?? "",
  });
  const plan = parsed.plan as string;
  const session = parsed.session_handle as string;
  const approval = parsed.approval_id as string;
  if (!plan.trim()) throw new Error("ACTP plan must be non-empty.");
  // Empty strings are the provider-schema sentinel. Do not silently rewrite
  // a nonempty session or approval identifier into a different identifier.
  if (session && (session !== session.trim() || Array.from(session).length > 64)) {
    throw new Error("Invalid ACTP session handle.");
  }
  if (approval && approval !== approval.trim()) throw new Error("Invalid ACTP approval identifier.");
  return { plan, ...(session ? { session_handle: session } : {}), ...(approval ? { approval_id: approval } : {}) };
}

/** Reads one correlated native ACTP JSON-RPC response. Never throws. */
export function parseGatewayOutput(stdout: string, _stderr = ""): ActpCallResponse {
  const bad = (error: string): ActpCallResponse => ({ ok: false, code: "ACTP_BAD_RESPONSE", error });
  const object = (value: unknown): value is Record<string, unknown> =>
    value !== null && typeof value === "object" && !Array.isArray(value);
  let message: Record<string, unknown> | undefined;
  for (const line of stdout.split(/\r?\n/)) {
    let value: unknown;
    try { value = JSON.parse(line.trim()); } catch { continue; }
    // callActpGateway sends exactly one request, with JSON-RPC id 1.
    if (!object(value) || value.jsonrpc !== "2.0" || value.id !== 1) continue;
    if (message) return bad("ACTP gateway returned duplicate JSON-RPC responses.");
    message = value;
  }
  if (!message) return bad("ACTP gateway returned no matching JSON-RPC answer.");
  const hasResult = Object.hasOwn(message, "result"), hasError = Object.hasOwn(message, "error");
  if (hasResult === hasError) return bad("ACTP gateway returned an invalid JSON-RPC envelope.");
  if (hasError) {
    const err = message.error;
    if (!object(err) || !Number.isInteger(err.code) || typeof err.message !== "string") {
      return bad("ACTP gateway returned an invalid JSON-RPC error.");
    }
    return { ok: false, code: "ACTP_ERROR", error: err.message, result: { rpcCode: err.code } };
  }
  const record = message.result;
  if (!object(record) || typeof record.isError !== "boolean") return bad("ACTP gateway returned an invalid tool result.");
  let body = object(record.structuredContent) ? record.structuredContent : undefined;
  // ACTPError and an empty plan may return only content[].text, without structuredContent.
  if (record.isError && !body && Array.isArray(record.content)) {
    for (const item of record.content) {
      if (!object(item) || item.type !== "text" || typeof item.text !== "string") continue;
      try {
        const decoded: unknown = JSON.parse(item.text);
        if (object(decoded) && decoded.ok === false) { body = decoded; break; }
      } catch { /* not a native ACTP error object */ }
    }
  }
  if (record.isError || body?.ok === false) {
    const code = typeof body?.code === "string" ? body.code : "ACTP_TOOL_ERROR";
    const error = typeof body?.error === "string" ? body.error : code;
    return { ok: false, code, error, ...(body ? { result: body } : {}) };
  }
  if (!body) return bad("ACTP gateway returned no structured native result.");
  return { ok: true, result: body };
}

/** A readable one-line summary of a gateway result for the model. */
export function summarizeActpResult(name: string, response: ActpCallResponse): string {
  if (!response.ok) return `${name} failed${response.code ? ` (${response.code})` : ""}: ${response.error ?? "unknown error"}`;
  const result = response.result as Record<string, unknown> | undefined;
  if (name === "actp.find") {
    if (Array.isArray(result?.t)) return `${result.t.length} tool(s) found.`;
    const ns = result?.ns && typeof result.ns === "object" ? Object.keys(result.ns as Record<string, unknown>) : [];
    if (ns.length) return `${ns.length} namespace(s) found.`;
    return "Discovery finished.";
  }
  if (result && result.ok === false) return `actp.run failed (${String(result.code ?? "ACTP_ERROR")}): ${String(result.error ?? "no detail")}`;
  return "actp.run finished.";
}

export { createToolSet };
