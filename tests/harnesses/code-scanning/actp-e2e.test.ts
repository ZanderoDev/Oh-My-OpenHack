import { afterEach, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import { LocalWorkspace } from "../../../src/core/workspace";
import { scan, newReport } from "../../../src/harnesses/code-scanning/scanner";
import { Store } from "../../../src/harnesses/code-scanning/store";
import type { AgentClient, AgentOptions } from "../../../src/harnesses/code-scanning/openai";
import type { Chat } from "../../../src/shared/chat";
import { withReviews } from "./review-fixture";

const directories: string[] = [];
const workspaces: LocalWorkspace[] = [];
afterEach(async () => {
  await Promise.all(workspaces.splice(0).map(workspace => workspace.shutdown()));
  await Promise.all(directories.splice(0).map(dir => rm(dir, { recursive: true, force: true })));
});

async function fixture(client: AgentClient) {
  const root = await realpath(await mkdtemp(join(tmpdir(), "openhack-actp-e2e-")));
  directories.push(root);
  const home = join(root, "home"), project = join(root, "project");
  await mkdir(project);
  await writeFile(join(project, "app.ts"), "export const secret = process.env.KEY;\n");
  const workspace = new LocalWorkspace({ home, clientFactory: () => client });
  workspaces.push(workspace);
  return { root, home, project, workspace };
}

async function settled(workspace: LocalWorkspace, id: string): Promise<Chat> {
  for (let attempt = 0; attempt < 400; attempt++) {
    const chat = await workspace.getChat(id);
    if (!chat.messages.some(message => message.state === "pending")) return chat;
    await Bun.sleep(10);
  }
  throw new Error("Chat did not settle.");
}

describe("ACTP in the dashboard chat", () => {
  test("with ACTP enabled the chat exposes actp.find/actp.run and runs them on the real gateway", async () => {
    const probe = Bun.spawnSync(["actp", "--version"], { stdout: "pipe", stderr: "pipe" });
    if (probe.exitCode !== 0) return; // optional local add-on
    const seen: { tools?: string[]; actp?: unknown; results: unknown[] } = { results: [] };
    const client: AgentClient = { async run<T>(options: AgentOptions<T>) {
      seen.tools = options.tools?.definitions.map(tool => tool.name);
      seen.actp = options.actp;
      const find = await options.onTool("actp.find", options.tools!.parse("actp.find", { query: "web_search", detail: "compact", k: 3 }));
      const run = await options.onTool("actp.run", options.tools!.parse("actp.run", { plan: 'return [1,2,3] | filter(x > 1) | count()', session_handle: "", approval_id: "" }));
      seen.results.push(find, run);
      return options.schema.parse({ answer: "Done." });
    } };
    const app = await fixture(client);
    await app.workspace.updateSettings({ actp: { enabled: true } });
    const chat = await app.workspace.createChat({ message: "List tools", provider: "codex", root: null });
    const answered = await settled(app.workspace, chat.id);
    expect(answered.messages[1]!.state).toBe("complete");
    expect(seen.tools).toContain("actp.find");
    expect(seen.tools).toContain("actp.run");
    expect(seen.actp).toBeDefined();
    const [find, run] = seen.results as any[];
    expect(find.m).toBe("c");
    expect(Array.isArray(find.t)).toBe(true);
    expect(run.ok).toBe(true);
    expect(run.val).toBe(2);
  });

  test("with ACTP off the chat keeps its original tools and never exposes actp.*", async () => {
    const seen: { tools?: string[]; actp?: unknown; system?: string } = {};
    const client: AgentClient = { async run<T>(options: AgentOptions<T>) {
      seen.tools = options.tools?.definitions.map(tool => tool.name);
      seen.actp = options.actp;
      seen.system = options.system;
      return options.schema.parse({ answer: "Done." });
    } };
    const app = await fixture(client);
    const chat = await app.workspace.createChat({ message: "Hello", provider: "codex", root: null });
    await settled(app.workspace, chat.id);
    expect(seen.tools).not.toContain("actp.find");
    expect(seen.actp).toBeUndefined();
    expect(seen.tools).toContain("get_overview");
    expect(seen.system).toContain("You are the OpenHack Assistant");
    expect(seen.system).not.toContain("ACTP gateway tools are enabled.");
  });

  test("with ACTP enabled the chat system prompt explains actp.find and actp.run", async () => {
    const seen: { system?: string } = {};
    const client: AgentClient = { async run<T>(options: AgentOptions<T>) {
      seen.system = options.system;
      return options.schema.parse({ answer: "Done." });
    } };
    const app = await fixture(client);
    await app.workspace.updateSettings({ actp: { enabled: true } });
    const chat = await app.workspace.createChat({ message: "List tools", provider: "codex", root: null });
    await settled(app.workspace, chat.id);
    expect(seen.system).toContain("You are the OpenHack Assistant");
    expect(seen.system).toContain("ACTP gateway tools are enabled.");
    expect(seen.system).toContain("actp.find");
    expect(seen.system).toContain("actp.run");
    expect(seen.system).toContain("q_extract");
  });

  test("a missing ACTP gateway fails closed and the chat still answers", async () => {
    const client: AgentClient = { async run<T>(options: AgentOptions<T>) {
      const result = await options.onTool("actp.find", options.tools!.parse("actp.find", { query: "*", detail: "catalog", k: 1 }));
      expect(result).toMatchObject({ code: "ACTP_UNAVAILABLE" });
      return options.schema.parse({ answer: "Gateway missing." });
    } };
    const app = await fixture(client);
    await app.workspace.updateSettings({ actp: { enabled: true, command: "/nonexistent/actp-binary" } });
    const chat = await app.workspace.createChat({ message: "List tools", provider: "codex", root: null });
    const answered = await settled(app.workspace, chat.id);
    expect(answered.messages[1]).toMatchObject({ state: "complete", content: "Gateway missing." });
  });
});

describe("ACTP settings and workspace wiring", () => {
  test("actp settings persist through save and load, and reject unknown fields", async () => {
    const app = await fixture({ async run<T>(options: AgentOptions<T>) { return options.schema.parse({ answer: "ok" }); } });
    expect((await app.workspace.getSettings()).actp).toBeUndefined();
    await app.workspace.updateSettings({ actp: { enabled: true, command: "/usr/local/bin/actp", home: "/tmp/actp-home" } });
    const loaded = await app.workspace.getSettings();
    expect(loaded.actp).toEqual({ enabled: true, command: "/usr/local/bin/actp", home: "/tmp/actp-home" });
    const fresh = new LocalWorkspace({ home: app.home, clientFactory: () => ({ async run<T>(options: AgentOptions<T>) { return options.schema.parse({ answer: "ok" }); } }) });
    workspaces.push(fresh);
    expect((await fresh.getSettings()).actp).toEqual({ enabled: true, command: "/usr/local/bin/actp", home: "/tmp/actp-home" });
    await expect(app.workspace.updateSettings({ actp: { enabled: true, extra: 1 } } as never)).rejects.toThrow();
    await app.workspace.updateSettings({ actp: { enabled: false } });
    expect((await app.workspace.getSettings()).actp?.enabled).toBe(false);
  });

  test("startScan from the workspace passes ACTP settings to the scan's agents", async () => {
    const seen: { tools?: string[]; actp?: unknown }[] = [];
    const app = await fixture({ async run<T>(options: AgentOptions<T>) {
      seen.push({ tools: options.tools?.definitions.map(tool => tool.name), actp: options.actp });
      return options.schema.parse(withReviews(options.name === "Recon" ? { overview: "Fixture", stack: [], entryPoints: [], trustBoundaries: [], risks: [] } : { findings: [] }, options.prompt));
    } });
    await app.workspace.updateSettings({ actp: { enabled: true, command: "actp", home: app.home } });
    const started = await app.workspace.startScan({ path: app.project, workers: 1, steps: 4 });
    const finished = await app.workspace.waitForScan(started.id);
    expect(finished.state).toBe("complete");
    expect(seen.length).toBeGreaterThan(0);
    for (const call of seen) {
      expect(call.actp).toEqual({ command: "actp", home: app.home });
      expect(call.tools).toContain("actp.find");
      expect(call.tools).toContain("actp.run");
      expect(call.tools).toContain("read_file");
    }
  }, 20000);

  test("a disabled ACTP setting keeps the scan's original toolset", async () => {
    const seen: { tools?: string[]; actp?: unknown }[] = [];
    const app = await fixture({ async run<T>(options: AgentOptions<T>) {
      seen.push({ tools: options.tools?.definitions.map(tool => tool.name), actp: options.actp });
      return options.schema.parse(withReviews(options.name === "Recon" ? { overview: "Fixture", stack: [], entryPoints: [], trustBoundaries: [], risks: [] } : { findings: [] }, options.prompt));
    } });
    await app.workspace.updateSettings({ actp: { enabled: false } });
    const started = await app.workspace.startScan({ path: app.project, workers: 1, steps: 4 });
    const finished = await app.workspace.waitForScan(started.id);
    expect(finished.state).toBe("complete");
    for (const call of seen) {
      expect(call.actp).toBeUndefined();
      expect(call.tools ?? []).not.toContain("actp.find");
    }
  }, 20000);
});

describe("ACTP in the code-scanning harness", () => {
  test("a scan passes the ACTP gateway options to every agent and adds the ACTP tools", async () => {
    const root = await realpath(await mkdtemp(join(tmpdir(), "openhack-actp-scan-")));
    directories.push(root);
    await writeFile(join(root, "app.ts"), "export function query(id) {\n  return db.find(id);\n}\n");
    const seen: { tools?: string[]; actp?: unknown }[] = [];
    const client: AgentClient = { async run<T>(options: AgentOptions<T>) {
      seen.push({ tools: options.tools?.definitions.map(tool => tool.name), actp: options.actp });
      return options.schema.parse(withReviews(options.name === "Recon" ? { overview: "Fixture", stack: [], entryPoints: [], trustBoundaries: [], risks: [] } : { findings: [] }, options.prompt));
    } };
    const report = newReport(root, "test");
    await scan({ report, store: new Store(root, join(root, ".openhack")), client, steps: 4, workers: 2, actp: {}, signal: AbortSignal.timeout(15000), onChange() {} });
    expect(report.state).toBe("complete");
    expect(seen.length).toBeGreaterThan(0);
    for (const call of seen) {
      expect(call.actp).toEqual({});
      expect(call.tools).toContain("actp.find");
      expect(call.tools).toContain("actp.run");
      expect(call.tools).toContain("read_file");
    }
  }, 20000);

  test("a scan without ACTP leaves the source tools untouched", async () => {
    const root = await realpath(await mkdtemp(join(tmpdir(), "openhack-actp-scan-off-")));
    directories.push(root);
    await writeFile(join(root, "app.ts"), "export const a = 1;\n");
    const seen: { tools?: string[]; actp?: unknown }[] = [];
    const client: AgentClient = { async run<T>(options: AgentOptions<T>) {
      seen.push({ tools: options.tools?.definitions.map(tool => tool.name), actp: options.actp });
      return options.schema.parse(withReviews(options.name === "Recon" ? { overview: "Fixture", stack: [], entryPoints: [], trustBoundaries: [], risks: [] } : { findings: [] }, options.prompt));
    } };
    const report = newReport(root, "test");
    await scan({ report, store: new Store(root, join(root, ".openhack")), client, steps: 4, workers: 1, signal: AbortSignal.timeout(15000), onChange() {} });
    expect(report.state).toBe("complete");
    expect(seen.length).toBeGreaterThan(0);
    for (const call of seen) {
      expect(call.actp).toBeUndefined();
      if (call.tools) expect(call.tools).not.toContain("actp.find");
    }
  }, 20000);
});
