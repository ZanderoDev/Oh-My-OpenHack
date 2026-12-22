import { dashboardLaunchUrl } from "../src/server/dashboard-launch";
import { LocalWorkspace } from "../src/core/workspace";
import { startDashboard } from "../src/server/index";
import { createServer } from "vite";
const workspace = new LocalWorkspace();
const port = Number(process.env.OPENHACK_DEV_API_PORT ?? 6969);
const token = crypto.randomUUID();
const api = startDashboard({
  workspace,
  port,
  lifecycle: {
    home: workspace.home, token, instanceId: crypto.randomUUID(),
    activeScans: () => workspace.activeScanCount, shutdown: () => stop(),
  },
  devOrigins: ["http://127.0.0.1:5173", "http://localhost:5173"],
});
const web = await createServer();
await web.listen();
console.log("OpenHack development:", dashboardLaunchUrl("http://127.0.0.1:5173", token));
const stop = async () => {
  try { await workspace.shutdown(); }
  finally { await Promise.all([web.close(), api.stop(true)]); }
};
process.once("SIGINT", stop);
process.once("SIGTERM", stop);
