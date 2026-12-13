import { createServer } from "node:http";
import { mkdir, readFile, readdir, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import net from "node:net";
import { spawn } from "node:child_process";
import makeWASocket, {
  DisconnectReason,
  useMultiFileAuthState,
} from "@whiskeysockets/baileys";
import QRCode from "qrcode";
import pino from "pino";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const publicDir = path.join(__dirname, "public");
const dataDir = path.resolve(process.env.PANEL_DATA_DIR || path.join(__dirname, "data"));
const sitesDir = path.join(dataDir, "sites");
const botsDir = path.join(dataDir, "bots");
const stateFile = path.join(dataDir, "state.json");
const port = Number(process.env.PANEL_PORT || 4173);
const host = process.env.PANEL_HOST || "127.0.0.1";
const panelApiKey = process.env.PANEL_API_KEY || "change-me";
if (process.env.NODE_ENV === "production" && panelApiKey === "change-me") {
  throw new Error("Set a non-default PANEL_API_KEY before running in production");
}

await Promise.all([mkdir(dataDir, { recursive: true }), mkdir(sitesDir, { recursive: true }), mkdir(botsDir, { recursive: true })]);

class ClientError extends Error {
  statusCode = 400;
}

async function loadState() {
  try {
    return JSON.parse(await readFile(stateFile, "utf8"));
  } catch {
    return { sites: [], bots: [] };
  }
}

async function saveState(state) {
  await writeFile(stateFile, JSON.stringify(state, null, 2));
}

let state = await loadState();
const botSockets = new Map();

function json(response, status, value) {
  response.writeHead(status, { "Content-Type": "application/json", "Cache-Control": "no-store" });
  response.end(JSON.stringify(value));
}

function authorized(request) {
  const authorization = request.headers.authorization || "";
  if (authorization === `Bearer ${panelApiKey}`) return true;
  if (authorization.startsWith("Basic ")) {
    const decoded = Buffer.from(authorization.slice(6), "base64").toString();
    return decoded === `admin:${panelApiKey}`;
  }
  return false;
}

function run(command, args) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args);
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk) => { stdout += chunk; });
    child.stderr.on("data", (chunk) => { stderr += chunk; });
    child.on("error", reject);
    child.on("close", (code) => {
      if (code === 0) resolve(stdout.trim());
      else reject(new Error(stderr.trim() || `${command} exited with code ${code}`));
    });
  });
}

function findPort() {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.unref();
    server.on("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const assigned = server.address();
      const found = typeof assigned === "object" && assigned ? assigned.port : 0;
      server.close(() => resolve(found));
    });
  });
}

async function readBody(request) {
  let body = "";
  for await (const chunk of request) {
    body += chunk;
    if (Buffer.byteLength(body) > 2 * 1024 * 1024) throw new ClientError("Request body exceeds 2 MB");
  }
  if (!body) return {};
  try {
    return JSON.parse(body);
  } catch {
    throw new ClientError("Request body must be valid JSON");
  }
}

async function createSiteContainer(site) {
  await run("docker", [
    "run", "-d", "--name", site.containerName,
    "--memory=256m", "--cpus=0.5", "--pids-limit=64",
    "--cap-drop=ALL", "--security-opt=no-new-privileges",
    "--user=node", "--init",
    "-p", `127.0.0.1:${site.port}:3000`,
    "--tmpfs", "/tmp:rw,nosuid,size=128m",
    "-e", `APP_ENTRY=${site.entryFile || "index.js"}`,
    "-v", `${site.directory}:/app:ro`,
    "-w", "/app",
    "node:24-alpine", "sh", "-c",
    'mkdir -p /tmp/app && cp -R /app/. /tmp/app/ && cd /tmp/app && if [ -f package.json ]; then npm install --omit=dev --ignore-scripts; fi && node "$APP_ENTRY"',
  ]);
}

async function serveFile(response, filePath) {
  try {
    const resolvedPath = path.resolve(filePath);
    if (resolvedPath !== publicDir && !resolvedPath.startsWith(`${publicDir}${path.sep}`)) {
      response.writeHead(404);
      response.end("Not found");
      return;
    }
    const content = await readFile(filePath);
    const extension = path.extname(filePath);
    const types = { ".html": "text/html", ".css": "text/css", ".js": "text/javascript", ".svg": "image/svg+xml" };
    response.writeHead(200, { "Content-Type": types[extension] || "application/octet-stream" });
    response.end(content);
  } catch {
    response.writeHead(404);
    response.end("Not found");
  }
}

async function createSite(body) {
  const name = String(body.name || "").trim().toLowerCase().replace(/[^a-z0-9-]/g, "-").replace(/^-+|-+$/g, "");
  const files = body.files;
  if (!name) throw new ClientError("A site name is required");
  if (state.sites.filter((site) => site.status === "running").length >= 3) {
    throw new ClientError("The free plan allows 3 running sites");
  }
  if (!Array.isArray(files) || files.length === 0) throw new ClientError("At least one file is required");
  if (files.length > 100) throw new ClientError("A project can contain at most 100 files");
  const projectFiles = files.map((file) => {
    if (!file || typeof file.name !== "string" || typeof file.content !== "string") {
      throw new ClientError("Each project file needs a name and text content");
    }
    const name = file.name.replaceAll("\\", "/");
    if (!name || name.startsWith("/") || name.split("/").some((part) => !part || part === "." || part === "..")) {
      throw new ClientError("Invalid file name");
    }
    return { name, content: file.content };
  });
  const entrypoint = siteStartupFile(projectFiles);
  safeSitePath({ directory: sitesDir }, entrypoint);
  if (!projectFiles.some((file) => file.name === entrypoint)) throw new ClientError(`Startup file ${entrypoint} was not uploaded`);

  const id = `${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
  const directory = path.join(sitesDir, id);
  await mkdir(directory, { recursive: true });
  for (const file of projectFiles) {
    const target = path.join(directory, file.name);
    await mkdir(path.dirname(target), { recursive: true });
    await writeFile(target, file.content);
  }

  const assignedPort = await findPort();
  const site = {
    id, name, containerName: `free-host-${id}`, directory, port: assignedPort,
    url: `http://127.0.0.1:${assignedPort}`, status: "running",
    entryFile: entrypoint, createdAt: new Date().toISOString(),
  };
  try {
    await createSiteContainer(site);
  } catch (error) {
    await rm(directory, { recursive: true, force: true });
    throw error;
  }

  state.sites.push(site);
  await saveState(state);
  return site;
}

async function stopSite(site) {
  await run("docker", ["stop", site.containerName]);
  site.status = "stopped";
  await saveState(state);
}

async function deleteSite(site) {
  try { await run("docker", ["rm", "-f", site.containerName]); } catch {}
  await rm(site.directory, { recursive: true, force: true });
  state.sites = state.sites.filter((item) => item.id !== site.id);
  await saveState(state);
}

function getSite(id) {
  return state.sites.find((site) => site.id === id);
}

function safeSitePath(site, requestedPath = "") {
  const relative = String(requestedPath).replaceAll("\\", "/");
  if (!relative || relative.startsWith("/") || relative.split("/").some((part) => !part || part === "." || part === "..")) {
    throw new ClientError("Invalid file path");
  }
  const target = path.resolve(site.directory, relative);
  if (!target.startsWith(`${path.resolve(site.directory)}${path.sep}`)) throw new ClientError("Invalid file path");
  return { relative, target };
}

async function listSiteFiles(directory, prefix = "") {
  const entries = await readdir(directory, { withFileTypes: true });
  const files = [];
  for (const entry of entries) {
    const relative = path.posix.join(prefix, entry.name);
    if (entry.isDirectory()) files.push(...await listSiteFiles(path.join(directory, entry.name), relative));
    else if (entry.isFile()) files.push(relative);
  }
  return files.sort();
}

async function siteFiles(site) {
  return listSiteFiles(site.directory);
}

async function readSiteFile(site, requestedPath) {
  const { relative, target } = safeSitePath(site, requestedPath);
  const content = await readFile(target, "utf8");
  return { path: relative, content };
}

async function writeSiteFile(site, requestedPath, content) {
  const { target } = safeSitePath(site, requestedPath);
  await mkdir(path.dirname(target), { recursive: true });
  await writeFile(target, String(content));
}

async function deleteSiteFile(site, requestedPath) {
  const { target } = safeSitePath(site, requestedPath);
  if (requestedPath === (site.entryFile || "index.js")) throw new ClientError("Change the startup file before deleting the current entry file");
  await rm(target);
}

function siteStartupFile(files) {
  const packageFile = files.find((file) => file.name === "package.json");
  if (!packageFile) return "index.js";
  let packageJson;
  try {
    packageJson = JSON.parse(String(packageFile.content));
  } catch {
    throw new ClientError("package.json must contain valid JSON");
  }
  const startScript = packageJson.scripts?.start;
  if (typeof startScript === "string" && /^node\s+[a-zA-Z0-9_./-]+\.js$/.test(startScript)) {
    const file = startScript.slice(5);
    if (file.split("/").some((part) => part === "." || part === "..")) throw new ClientError("Invalid startup file path");
    return file;
  }
  return "index.js";
}

async function startBot(id) {
  if (botSockets.has(id)) return botSockets.get(id);
  const bot = state.bots.find((item) => item.id === id);
  if (!bot) throw new Error("Bot not found");

  const authDir = path.join(botsDir, id);
  await mkdir(authDir, { recursive: true });
  const { state: authState, saveCreds } = await useMultiFileAuthState(authDir);
  const socket = makeWASocket({
    auth: authState,
    logger: pino({ level: "silent" }),
    printQRInTerminal: false,
  });

  socket.ev.on("creds.update", saveCreds);
  socket.ev.on("connection.update", async (update) => {
    bot.status = "connecting";
    if (update.qr) {
      bot.qr = await QRCode.toDataURL(update.qr);
      bot.status = "qr";
    }
    if (update.connection === "open") {
      bot.status = "connected";
      bot.qr = null;
    }
    if (update.connection === "close") {
      const code = update.lastDisconnect?.error?.output?.statusCode;
      bot.status = code === DisconnectReason.loggedOut ? "logged_out" : "disconnected";
      bot.qr = null;
      botSockets.delete(id);
    }
    await saveState(state);
  });

  socket.ev.on("messages.upsert", async ({ messages }) => {
    for (const message of messages) {
      const text = message.message?.conversation || message.message?.extendedTextMessage?.text;
      if (!text) continue;
      if (!text.toLowerCase().startsWith("/ping")) continue;
      await socket.sendMessage(message.key.remoteJid, { text: "Pong! Bot is online." });
    }
  });

  botSockets.set(id, socket);
  bot.status = "connecting";
  await saveState(state);
  return socket;
}

async function stopBot(bot) {
  const socket = botSockets.get(bot.id);
  if (socket) {
    socket.end();
    botSockets.delete(bot.id);
  }
  bot.status = "stopped";
  bot.qr = null;
  await saveState(state);
}

async function deleteBot(bot) {
  await stopBot(bot);
  await rm(path.join(botsDir, bot.id), { recursive: true, force: true });
  state.bots = state.bots.filter((item) => item.id !== bot.id);
  await saveState(state);
}

const server = createServer(async (request, response) => {
  const url = new URL(request.url, `http://${request.headers.host}`);
  try {
    if (url.pathname.startsWith("/api/")) {
      if (!authorized(request)) return json(response, 401, { error: "Unauthorized" });

      if (request.method === "GET" && url.pathname === "/api/status") {
        return json(response, 200, {
          panel: "online",
          sites: state.sites,
          bots: state.bots.map(({ qr, ...bot }) => ({ ...bot, qrRequired: Boolean(qr) })),
        });
      }

      if (request.method === "GET" && url.pathname.startsWith("/api/bots/") && url.pathname.endsWith("/qr")) {
        const id = url.pathname.split("/")[3];
        const bot = state.bots.find((item) => item.id === id);
        return json(response, bot ? 200 : 404, bot ? { status: bot.status, qr: bot.qr || null } : { error: "Bot not found" });
      }

      if (request.method === "POST" && url.pathname === "/api/sites") {
        return json(response, 201, await createSite(await readBody(request)));
      }

      const siteRoute = url.pathname.match(/^\/api\/sites\/([^/]+)\/(files|file|console|startup|restart)$/);
      if (siteRoute) {
        const [, id, action] = siteRoute;
        const site = getSite(id);
        if (!site) return json(response, 404, { error: "Site not found" });

        if (request.method === "GET" && action === "files") {
          return json(response, 200, { files: await siteFiles(site) });
        }
        if (request.method === "GET" && action === "file") {
          return json(response, 200, await readSiteFile(site, url.searchParams.get("path")));
        }
        if (request.method === "PUT" && action === "file") {
          const body = await readBody(request);
          await writeSiteFile(site, body.path, body.content);
          const restarted = site.status === "running";
          if (restarted) await run("docker", ["restart", site.containerName]);
          return json(response, 200, { saved: true, restarted });
        }
        if (request.method === "DELETE" && action === "file") {
          await deleteSiteFile(site, url.searchParams.get("path"));
          if (site.status === "running") await run("docker", ["restart", site.containerName]);
          return json(response, 200, { deleted: true });
        }
        if (request.method === "GET" && action === "console") {
          const logs = await run("docker", ["logs", "--tail", "200", site.containerName]);
          return json(response, 200, { logs });
        }
        if (request.method === "GET" && action === "startup") {
          return json(response, 200, { entryFile: site.entryFile || "index.js" });
        }
        if (request.method === "PUT" && action === "startup") {
          const body = await readBody(request);
          const { relative } = safeSitePath(site, body.entryFile);
          if (!relative.endsWith(".js")) return json(response, 400, { error: "Startup file must be a .js file" });
          if (!(await siteFiles(site)).includes(relative)) return json(response, 400, { error: "Startup file does not exist" });
          site.entryFile = relative;
          await saveState(state);
          if (site.status === "running") {
            await run("docker", ["rm", "-f", site.containerName]);
            await createSiteContainer(site);
          }
          return json(response, 200, { entryFile: site.entryFile });
        }
        if (request.method === "POST" && action === "restart") {
          if (site.status !== "running") return json(response, 409, { error: "Site is stopped" });
          await run("docker", ["restart", site.containerName]);
          return json(response, 200, { restarted: true });
        }
      }

      if (request.method === "POST" && url.pathname.match(/^\/api\/sites\/[^/]+\/stop$/)) {
        const id = url.pathname.split("/")[3];
        const site = state.sites.find((item) => item.id === id);
        if (!site) return json(response, 404, { error: "Site not found" });
        await stopSite(site);
        return json(response, 200, site);
      }

      if (request.method === "POST" && url.pathname.match(/^\/api\/sites\/[^/]+\/start$/)) {
        const id = url.pathname.split("/")[3];
        const site = getSite(id);
        if (!site) return json(response, 404, { error: "Site not found" });
        try { await run("docker", ["rm", "-f", site.containerName]); } catch {}
        await createSiteContainer(site);
        site.status = "running";
        await saveState(state);
        return json(response, 200, site);
      }

      if (request.method === "DELETE" && url.pathname.startsWith("/api/sites/")) {
        const id = url.pathname.split("/")[3];
        const site = state.sites.find((item) => item.id === id);
        if (!site) return json(response, 404, { error: "Site not found" });
        await deleteSite(site);
        return json(response, 200, { deleted: true });
      }

      if (request.method === "POST" && url.pathname === "/api/bots") {
        const body = await readBody(request);
        const name = String(body.name || "").trim();
        if (!name) return json(response, 400, { error: "Bot name is required" });
        if (state.bots.length >= 3) return json(response, 400, { error: "The free plan allows 3 bots" });
        const bot = { id: `${Date.now()}-${Math.random().toString(36).slice(2, 7)}`, name, status: "stopped", createdAt: new Date().toISOString(), qr: null };
        state.bots.push(bot);
        await saveState(state);
        await startBot(bot.id);
        return json(response, 201, bot);
      }

      if (request.method === "POST" && url.pathname.match(/^\/api\/bots\/[^/]+\/stop$/)) {
        const id = url.pathname.split("/")[3];
        const bot = state.bots.find((item) => item.id === id);
        if (!bot) return json(response, 404, { error: "Bot not found" });
        await stopBot(bot);
        return json(response, 200, bot);
      }

      if (request.method === "POST" && url.pathname.match(/^\/api\/bots\/[^/]+\/start$/)) {
        const id = url.pathname.split("/")[3];
        const bot = state.bots.find((item) => item.id === id);
        if (!bot) return json(response, 404, { error: "Bot not found" });
        await startBot(bot.id);
        return json(response, 200, bot);
      }

      if (request.method === "DELETE" && url.pathname.startsWith("/api/bots/")) {
        const id = url.pathname.split("/")[3];
        const bot = state.bots.find((item) => item.id === id);
        if (!bot) return json(response, 404, { error: "Bot not found" });
        await deleteBot(bot);
        return json(response, 200, { deleted: true });
      }

      return json(response, 404, { error: "Not found" });
    }

    const relative = url.pathname === "/" ? "index.html" : url.pathname.slice(1);
    await serveFile(response, path.join(publicDir, relative));
  } catch (error) {
    json(response, error instanceof ClientError ? error.statusCode : 500, { error: error instanceof Error ? error.message : "Unexpected error" });
  }
});

server.listen(port, host, () => {
  console.log(`Hosting panel listening on http://${host}:${port}`);
});
