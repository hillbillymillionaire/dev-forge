import { createServer } from "node:http";
import { createReadStream, promises as fs } from "node:fs";
import { spawn } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { timingSafeEqual } from "node:crypto";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const publicDir = path.join(__dirname, "public");
const env = globalThis.process?.env || {};
const nodeBinary = globalThis.process?.execPath || "node";
const port = Number(env.PORT || 3000);
const host = env.HOST || "0.0.0.0";
const devforgeToken = env.DEVFORGE_TOKEN || env.COCKPIT_TOKEN || "";
const defaultWorkspaceRoot = path.resolve(env.DEVFORGE_WORKSPACE || env.COCKPIT_WORKSPACE || path.join(__dirname, "workspace"));
const workspaceAllowlist = parseWorkspaceAllowlist(env.DEVFORGE_WORKSPACE_ALLOWLIST || env.COCKPIT_WORKSPACE_ALLOWLIST, defaultWorkspaceRoot);
let activeWorkspaceRoot = defaultWorkspaceRoot;
const sessions = new Map();
const clients = new Map();
const hiddenTreeNames = new Set(["node_modules", ".git", ".next", "dist", "build"]);
const hiddenProjectNames = new Set(["node_modules", ".git", ".cache", ".config", ".local"]);

const agentModes = {
  ask: { label: "Ask first", description: "Prompt before risky file or command actions." },
  auto: { label: "Auto", description: "Let the agent work with fewer permission prompts." },
  readonly: { label: "Read-only", description: "Allow inspection and planning, but avoid edits and shell changes." }
};

const agentConfigs = {
  mock: { label: "Mock Agent", type: "stream", command: nodeBinary, args: [path.join(__dirname, "agents/mock-agent.mjs")] },
  codex: { label: "Codex CLI", type: "oneshot", command: env.CODEX_CMD || "/home/shade/.local/bin/codex" },
  claude: { label: "Claude CLI", type: "oneshot", command: env.CLAUDE_CMD || "/home/shade/.local/bin/claude" },
  hermes: { label: "Hermes", type: "oneshot", command: env.HERMES_CMD || "/home/shade/.local/bin/hermes" },
  openclaw: { label: "OpenClaw", type: "oneshot", command: env.OPENCLAW_CMD || "/usr/bin/openclaw" }
};

if (!isAllowedWorkspace(defaultWorkspaceRoot)) {
  console.error("DevForge refused to start: DEVFORGE_WORKSPACE is not in DEVFORGE_WORKSPACE_ALLOWLIST.");
  console.error("Workspace: " + defaultWorkspaceRoot);
  console.error("Allowlist: " + workspaceAllowlist.join(", "));
  process.exit(1);
}

if (!devforgeToken) {
  console.warn("DevForge warning: DEVFORGE_TOKEN is not set. API calls are unauthenticated.");
}

await fs.mkdir(defaultWorkspaceRoot, { recursive: true });
await ensureDemoFiles(defaultWorkspaceRoot);

createServer(async (req, res) => {
  try {
    const url = new URL(req.url || "/", "http://" + req.headers.host);
    if (url.pathname.startsWith("/api/")) {
      if (!authorized(req)) return unauthorized(res);
      return api(req, res, url);
    }
    return staticFile(res, url.pathname);
  } catch (error) {
    return json(res, 500, { error: error.message || "Something went wrong" });
  }
}).listen(port, host, () => {
  console.log("DevForge: http://" + (host === "0.0.0.0" ? "localhost" : host) + ":" + port);
  console.log("LAN URL if this host is 10.0.0.2: http://10.0.0.2:" + port);
  console.log("Default workspace: " + defaultWorkspaceRoot);
  console.log("Active workspace: " + activeWorkspaceRoot);
  console.log("Workspace allowlist: " + workspaceAllowlist.join(", "));
  console.log("API auth: " + (devforgeToken ? "DEVFORGE_TOKEN required" : "disabled"));
});

async function api(req, res, url) {
  if (req.method === "GET" && url.pathname === "/api/config") return config(res);
  if (req.method === "GET" && url.pathname === "/api/projects") return json(res, 200, { projects: await projects() });
  if (req.method === "POST" && url.pathname === "/api/projects/switch") {
    const b = await body(req);
    const next = await projectPath(b.path || "");
    activeWorkspaceRoot = next;
    return json(res, 200, { ok: true, activeWorkspaceRoot, workspaceRoot: activeWorkspaceRoot, projects: await projects(), tree: await tree(activeWorkspaceRoot) });
  }
  if (req.method === "GET" && url.pathname === "/api/tree") return json(res, 200, { workspaceRoot: activeWorkspaceRoot, tree: await tree(activeWorkspaceRoot) });
  if (req.method === "GET" && url.pathname === "/api/file") {
    const p = safe(url.searchParams.get("path") || "");
    return json(res, 200, { path: rel(p), content: await fs.readFile(p, "utf8") });
  }
  if (req.method === "POST" && url.pathname === "/api/file") {
    const b = await body(req);
    const p = safe(b.path);
    await fs.mkdir(path.dirname(p), { recursive: true });
    await fs.writeFile(p, b.content || "", "utf8");
    return json(res, 200, { ok: true });
  }
  if (req.method === "GET" && url.pathname === "/api/sessions") return json(res, 200, { sessions: [...sessions.values()].map(view) });
  if (req.method === "POST" && url.pathname === "/api/sessions") {
    const b = await body(req);
    const s = start(b.agent || "mock", b.mode || "ask");
    return json(res, 200, { session: view(s) });
  }

  const m = url.pathname.match(/^\/api\/sessions\/([^/]+)\/(message|stop|events)$/);
  if (m) return sessionApi(req, res, m[1], m[2]);

  if (req.method === "POST" && url.pathname === "/api/attachments") {
    const b = await body(req, 25000000);
    const dir = safe(".devforge/attachments");
    await fs.mkdir(dir, { recursive: true });
    const name = (b.name || ("attachment-" + Date.now())).replace(/[^\w.-]/g, "_");
    const p = path.join(dir, Date.now() + "-" + name);
    const data = b.dataUrl && b.dataUrl.includes(",") ? b.dataUrl.split(",")[1] : "";
    await fs.writeFile(p, Buffer.from(data, "base64"));
    return json(res, 200, { path: rel(p) });
  }

  if (req.method === "POST" && url.pathname === "/api/git") {
    const b = await body(req);
    const map = {
      status: ["status", "--short"],
      pull: ["pull"],
      push: ["push"],
      commit: ["commit", "-am", b.message || "DevForge update"]
    };
    if (!map[b.action]) return json(res, 400, { error: "Unknown git action" });
    return json(res, 200, await run("git", map[b.action], activeWorkspaceRoot));
  }

  return json(res, 404, { error: "Not found" });
}

async function config(res) {
  return json(res, 200, {
    workspaceRoot: activeWorkspaceRoot,
    activeWorkspaceRoot,
    defaultWorkspaceRoot,
    authRequired: Boolean(devforgeToken),
    projects: await projects(),
    modes: Object.entries(agentModes).map(([id, m]) => ({ id, label: m.label, description: m.description })),
    agents: Object.entries(agentConfigs).map(([id, a]) => ({ id, label: a.label }))
  });
}

async function sessionApi(req, res, id, action) {
  const s = sessions.get(id);
  if (!s) return json(res, 404, { error: "Session not found" });
  if (action === "events") {
    res.writeHead(200, { "Content-Type": "text/event-stream", "Cache-Control": "no-cache", Connection: "keep-alive" });
    for (const e of s.events) res.write("data: " + JSON.stringify(e) + "\n\n");
    const set = clients.get(id) || new Set();
    set.add(res);
    clients.set(id, set);
    req.on("close", () => set.delete(res));
    return;
  }
  if (action === "stop") {
    s.process && s.process.kill();
    s.status = "stopped";
    event(id, "status", "Session stopped.");
    return json(res, 200, { ok: true });
  }
  const b = await body(req);
  const text = b.text || "";
  event(id, "user", text);
  if (s.kind === "oneshot") {
    runAgentTurn(s, text);
  } else if (s.process && s.process.stdin && s.process.stdin.writable) {
    s.process.stdin.write(text + "\n");
  }
  return json(res, 200, { ok: true });
}

function start(agentId, requestedMode = "ask") {
  const cfg = agentConfigs[agentId] || agentConfigs.mock;
  const mode = agentModes[requestedMode] ? requestedMode : "ask";
  const id = Date.now() + "-" + Math.random().toString(16).slice(2);
  const workspaceAtStart = activeWorkspaceRoot;
  const s = { id, agent: agentId, kind: cfg.type || "stream", mode, workspaceRoot: workspaceAtStart, name: cfg.label + " · " + agentModes[mode].label, status: "running", createdAt: new Date().toISOString(), events: [], process: null, busy: false };
  sessions.set(id, s);
  event(id, "status", "Started " + cfg.label + " in " + agentModes[mode].label + " mode at " + workspaceAtStart + ".");
  if (s.kind === "oneshot") {
    event(id, "status", cfg.label + " is ready. Send a message to run one agent turn in this project.");
    return s;
  }
  const child = spawn(cfg.command, cfg.args || [], {
    cwd: workspaceAtStart,
    env: agentEnv(workspaceAtStart, mode),
    stdio: ["pipe", "pipe", "pipe"]
  });
  s.process = child;
  child.stdout.on("data", c => event(id, "agent", c.toString()));
  child.stderr.on("data", c => event(id, "error", c.toString()));
  child.on("exit", code => { s.status = "exited"; event(id, "status", "Session exited with code " + code + "."); });
  child.on("error", err => { s.status = "error"; event(id, "error", cfg.label + " could not start: " + err.message); });
  return s;
}

async function runAgentTurn(s, text) {
  if (s.busy) return event(s.id, "error", "Agent is already working. Wait for the current turn to finish.");
  const cfg = agentConfigs[s.agent] || agentConfigs.mock;
  s.busy = true;
  s.status = "running";
  event(s.id, "status", cfg.label + " working...");
  const { args, prompt } = agentCommand(s.agent, s.mode, text);
  const result = await runWithInput(cfg.command, args, s.workspaceRoot, agentEnv(s.workspaceRoot, s.mode), prompt, 600000);
  if (result.stdout.trim()) event(s.id, "agent", result.stdout.trim());
  if (result.stderr.trim()) event(s.id, result.code === 0 ? "status" : "error", result.stderr.trim());
  s.busy = false;
  s.status = result.code === 0 ? "running" : "error";
  event(s.id, "status", cfg.label + " turn finished with code " + result.code + ".");
}

function agentEnv(workspace, mode) {
  return { ...env, PATH: process.env.PATH || env.PATH || "/home/shade/.local/bin:/usr/local/bin:/usr/bin:/bin", COCKPIT_WORKSPACE: workspace, DEVFORGE_WORKSPACE: workspace, COCKPIT_AGENT_MODE: mode, DEVFORGE_AGENT_MODE: mode };
}

function agentCommand(agent, mode, text) {
  const readOnlyNote = "\n\nMode constraint: Read-only. Inspect and explain, but do not edit files or run destructive commands.";
  const askNote = "\n\nMode constraint: Ask before risky file, shell, git, network, or external side effects.";
  const prompt = text + (mode === "readonly" ? readOnlyNote : mode === "ask" ? askNote : "");
  if (agent === "hermes") return { args: mode === "auto" ? ["--yolo", "chat", "-Q", "-q", prompt] : ["chat", "-Q", "-q", prompt], prompt: "" };
  if (agent === "claude") {
    const permission = mode === "auto" ? "auto" : mode === "readonly" ? "plan" : "default";
    return { args: ["-p", prompt, "--permission-mode", permission], prompt: "" };
  }
  if (agent === "codex") {
    const sandbox = mode === "readonly" ? "read-only" : "workspace-write";
    return { args: ["exec", "--cd", ".", "--sandbox", sandbox, "--skip-git-repo-check", prompt], prompt: "" };
  }
  if (agent === "openclaw") return { args: ["agent"], prompt };
  return { args: [], prompt };
}

function authorized(req) {
  if (!devforgeToken) return true;
  const header = req.headers.authorization || "";
  const bearer = header.toLowerCase().startsWith("bearer ") ? header.slice(7) : "";
  const supplied = req.headers["x-devforge-token"] || req.headers["x-cockpit-token"] || bearer || cookie(req, "devforge_token") || cookie(req, "cockpit_token");
  return tokenMatches(String(supplied || ""), devforgeToken);
}

function cookie(req, name) {
  const raw = req.headers.cookie || "";
  for (const part of raw.split(";")) {
    const [k, ...rest] = part.trim().split("=");
    if (k === name) return decodeURIComponent(rest.join("="));
  }
  return "";
}

function tokenMatches(supplied, expected) {
  const a = Buffer.from(supplied);
  const b = Buffer.from(expected);
  return a.length === b.length && timingSafeEqual(a, b);
}

function unauthorized(res) {
  res.writeHead(401, { "Content-Type": "application/json", "WWW-Authenticate": "Bearer realm=\"DevForge\"" });
  res.end(JSON.stringify({ error: "DEVFORGE_TOKEN required" }));
}

function event(id, type, text) {
  const payload = { id: Date.now() + "-" + Math.random(), at: new Date().toISOString(), type, text };
  const s = sessions.get(id);
  if (s) s.events.push(payload);
  for (const res of clients.get(id) || []) res.write("data: " + JSON.stringify(payload) + "\n\n");
}

async function projects() {
  const out = new Map();
  for (const root of workspaceAllowlist) {
    await addProject(out, root);
    if (path.basename(root) === "projects") {
      const entries = await fs.readdir(root, { withFileTypes: true }).catch(() => []);
      for (const e of entries) {
        if (!e.isDirectory() || hiddenProjectNames.has(e.name) || e.name.startsWith(".")) continue;
        await addProject(out, path.join(root, e.name));
      }
    }
  }
  return [...out.values()].sort((a, b) => a.name.localeCompare(b.name));
}

async function addProject(out, candidate) {
  const p = path.resolve(candidate);
  if (!isAllowedWorkspace(p)) return;
  const stat = await fs.stat(p).catch(() => null);
  if (!stat?.isDirectory()) return;
  out.set(p, { name: path.basename(p) || p, path: p, active: p === activeWorkspaceRoot });
}

async function projectPath(input) {
  const p = path.resolve(input);
  if (!isAllowedWorkspace(p)) throw new Error("Project is outside the allowed workspace roots");
  const stat = await fs.stat(p).catch(() => null);
  if (!stat?.isDirectory()) throw new Error("Project folder does not exist or is not a directory");
  return p;
}

async function tree(dir) {
  const entries = await fs.readdir(dir, { withFileTypes: true });
  const nodes = await Promise.all(entries
    .filter(e => !hiddenTreeNames.has(e.name))
    .map(async e => {
      const p = path.join(dir, e.name);
      const n = { name: e.name, path: rel(p), type: e.isDirectory() ? "directory" : "file" };
      if (e.isDirectory()) n.children = await tree(p);
      return n;
    }));
  return nodes.sort((a, b) => a.type === b.type ? a.name.localeCompare(b.name) : a.type === "directory" ? -1 : 1);
}

async function staticFile(res, pathname) {
  const route = pathname === "/" ? "/index.html" : pathname;
  const p = path.normalize(path.join(publicDir, route));
  if (!isInside(publicDir, p)) return json(res, 403, { error: "Forbidden" });
  const types = { ".html": "text/html", ".css": "text/css", ".js": "text/javascript" };
  res.writeHead(200, { "Content-Type": types[path.extname(p)] || "application/octet-stream" });
  createReadStream(p).on("error", () => json(res, 404, { error: "Not found" })).pipe(res);
}

async function body(req, limit = 1000000) {
  let raw = "";
  for await (const c of req) {
    raw += c;
    if (raw.length > limit) throw new Error("Request body is too large");
  }
  return raw ? JSON.parse(raw) : {};
}

function safe(input = "") {
  const p = path.resolve(activeWorkspaceRoot, input);
  if (!isInside(activeWorkspaceRoot, p)) throw new Error("Path is outside workspace");
  return p;
}

function rel(p) {
  return path.relative(activeWorkspaceRoot, p) || ".";
}

function json(res, status, payload) {
  if (res.headersSent) return;
  res.writeHead(status, { "Content-Type": "application/json" });
  res.end(JSON.stringify(payload));
}

function view(s) {
  return { id: s.id, agent: s.agent, mode: s.mode, workspaceRoot: s.workspaceRoot, name: s.name, status: s.status, createdAt: s.createdAt, events: s.events };
}

function run(command, args, cwd) {
  return runWithInput(command, args, cwd, env, "", 120000);
}

function runWithInput(command, args, cwd, childEnv, input = "", timeoutMs = 120000) {
  return new Promise(resolve => {
    let settled = false;
    const child = spawn(command, args, { cwd, env: childEnv });
    let stdout = "", stderr = "";
    const done = (result) => { if (!settled) { settled = true; clearTimeout(timer); resolve(result); } };
    const timer = setTimeout(() => { child.kill("SIGTERM"); done({ code: 124, stdout, stderr: stderr + "\nAgent command timed out." }); }, timeoutMs);
    child.stdout.on("data", c => stdout += c);
    child.stderr.on("data", c => stderr += c);
    child.on("close", code => done({ code, stdout, stderr }));
    child.on("error", err => done({ code: 1, stdout, stderr: err.message }));
    if (input && child.stdin?.writable) child.stdin.end(input);
  });
}

async function ensureDemoFiles(root) {
  const readme = path.join(root, "README.md");
  try {
    await fs.access(readme);
  } catch {
    await fs.writeFile(readme, "# DevForge Workspace\n\nOpen files here, start agents, attach context, and iterate.\n", "utf8");
  }
}

function parseWorkspaceAllowlist(raw, fallback) {
  if (!raw) return [fallback];
  return raw
    .split(path.delimiter)
    .flatMap(part => part.split(","))
    .map(part => part.trim())
    .filter(Boolean)
    .map(part => path.resolve(part));
}

function isAllowedWorkspace(candidate) {
  return workspaceAllowlist.some(root => isInside(root, candidate));
}

function isInside(root, candidate) {
  const resolvedRoot = path.resolve(root);
  const resolvedCandidate = path.resolve(candidate);
  const relative = path.relative(resolvedRoot, resolvedCandidate);
  return relative === "" || (!relative.startsWith("..") && !path.isAbsolute(relative));
}
