import fs from "node:fs";
import fsp from "node:fs/promises";
import http from "node:http";
import path from "node:path";
import {fileURLToPath} from "node:url";
import {requestGeminiInvestigation, requestGeminiShiftAnalysis} from "./gemini.js";
import {createReportStore} from "./store.js";
import {getNyc311Data, getNycBoroughBoundaries} from "./live311.js";

const DEFAULT_HOST = "127.0.0.1";
const DEFAULT_PORT = 3000;
const MAX_BODY_BYTES = 1024 * 1024;
const MIME_TYPES = {
  ".html": "text/html; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".mjs": "application/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".csv": "text/csv; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".md": "text/markdown; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".pdf": "application/pdf",
};
const BLOCKED_DB_EXT_RE = /\.(?:db|sqlite\d*)(?:-(?:wal|shm|journal))?$/i;
const BLOCKED_ROOT_FILES = new Set([
  "package.json",
  "package-lock.json",
  "server.js",
  "gemini.js",
  "store.js",
]);

export function loadLocalEnv(rootDir) {
  const envPath = path.join(rootDir, ".env");
  if (!fs.existsSync(envPath)) return;
  const buf = fs.readFileSync(envPath);
  const rawContent = buf.includes(0) ? buf.toString("utf16le") : buf.toString("utf8");
  const content = rawContent.replace(/^\uFEFF/, "");
  for (const rawLine of content.split(/\r?\n/)) {
    let line = rawLine.trim();
    if (!line || line.startsWith("#")) continue;
    if (line.startsWith("export ")) line = line.slice(7).trim();
    const eq = line.indexOf("=");
    if (eq <= 0) continue;
    const key = line.slice(0, eq).trim();
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key) || String(process.env[key] ?? "").trim() !== "") continue;
    let value = line.slice(eq + 1).trim();
    if ((value.startsWith('"') && value.endsWith('"')) ||
        (value.startsWith("'") && value.endsWith("'"))) {
      value = value.slice(1, -1);
    }
    process.env[key] = value;
  }
}

function sendJson(res, statusCode, payload) {
  const body = JSON.stringify(payload);
  res.writeHead(statusCode, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff",
    "Referrer-Policy": "no-referrer",
  });
  res.end(body);
}

async function readJsonBody(req) {
  const chunks = [];
  let total = 0;
  for await (const chunk of req) {
    total += chunk.length;
    if (total > MAX_BODY_BYTES) {
      const err = new Error("Request body exceeds 1 MB limit.");
      err.statusCode = 413;
      throw err;
    }
    chunks.push(chunk);
  }
  const raw = Buffer.concat(chunks).toString("utf8").trim();
  if (!raw) {
    const err = new Error("Empty JSON request body.");
    err.statusCode = 400;
    throw err;
  }
  try {
    return JSON.parse(raw);
  } catch {
    const err = new Error("Invalid JSON request body.");
    err.statusCode = 400;
    throw err;
  }
}

async function serveStatic(res, rootDir, urlPathname, protectedDbFiles = []) {
  let cleanPath;
  try {
    cleanPath = decodeURIComponent(urlPathname);
  } catch {
    res.writeHead(400, {"Content-Type": "text/plain; charset=utf-8"});
    res.end("Bad request");
    return;
  }

  const relativePath = cleanPath === "/" ? "index.html" : cleanPath.replace(/^\/+/, "");
  const segments = relativePath.split("/").filter(Boolean);
  if (!segments.length || segments.some(seg => seg === ".." || seg.startsWith("."))) {
    res.writeHead(404, {"Content-Type": "text/plain; charset=utf-8"});
    res.end("Not found");
    return;
  }
  if (segments[0] === "node_modules" ||
      (segments.length === 1 && BLOCKED_ROOT_FILES.has(segments[0])) ||
      segments.some(seg => BLOCKED_DB_EXT_RE.test(seg))) {
    res.writeHead(404, {"Content-Type": "text/plain; charset=utf-8"});
    res.end("Not found");
    return;
  }

  const resolvedRoot = path.resolve(rootDir);
  const fullPath = path.resolve(resolvedRoot, ...segments);
  if (!fullPath.startsWith(resolvedRoot + path.sep)) {
    res.writeHead(403, {"Content-Type": "text/plain; charset=utf-8"});
    res.end("Forbidden");
    return;
  }
  const normalizedFull = fullPath.toLowerCase();
  if (protectedDbFiles.some(dbFile => normalizedFull === dbFile)) {
    res.writeHead(404, {"Content-Type": "text/plain; charset=utf-8"});
    res.end("Not found");
    return;
  }

  try {
    const stat = await fsp.stat(fullPath);
    if (!stat.isFile()) {
      res.writeHead(404, {"Content-Type": "text/plain; charset=utf-8"});
      res.end("Not found");
      return;
    }
    const ext = path.extname(fullPath).toLowerCase();
    const content = await fsp.readFile(fullPath);
    res.writeHead(200, {
      "Content-Type": MIME_TYPES[ext] || "application/octet-stream",
      "Content-Length": content.length,
      "Cache-Control": "no-cache",
      "X-Content-Type-Options": "nosniff",
      "Referrer-Policy": "no-referrer",
    });
    res.end(content);
  } catch {
    res.writeHead(404, {"Content-Type": "text/plain; charset=utf-8"});
    res.end("Not found");
  }
}

export function createAppServer(options = {}) {
  const rootDir = options.rootDir || path.dirname(fileURLToPath(import.meta.url));
  const reportStore = options.store || createReportStore({rootDir, ...(options.storeOptions || {})});
  const geminiFn = options.geminiRequestFn || requestGeminiShiftAnalysis;
  const geminiInvestigateFn = options.geminiInvestigateFn || requestGeminiInvestigation;
  const geminiOptions = options.geminiOptions || {};
  const dbPath = typeof reportStore.getDbPath === "function" ? reportStore.getDbPath() : null;
  const protectedDbFiles = dbPath && dbPath !== ":memory:"
    ? ["", "-wal", "-shm", "-journal"].map(suffix => path.resolve(dbPath + suffix).toLowerCase())
    : [];

  const server = http.createServer(async (req, res) => {
    const method = (req.method || "GET").toUpperCase();
    const url = new URL(req.url || "/", `http://${req.headers.host || "127.0.0.1"}`);

    if (url.pathname === "/api/health" && method === "GET") {
      const geminiConfigured = Boolean(
        String(geminiOptions.apiKey ?? process.env.GEMINI_API_KEY ?? "").trim()
      );
      const geminiModel = String(
        geminiOptions.model ?? process.env.GEMINI_MODEL ?? "gemini-3.5-flash-lite"
      ).trim() || "gemini-3.5-flash-lite";
      const dbStatus = await reportStore.status();
      sendJson(res, 200, {
        ok: true,
        backend: "node",
        gemini: {configured: geminiConfigured, model: geminiModel},
        database: {
          ok: Boolean(dbStatus.ok),
          configured: Boolean(dbStatus.configured),
          connected: Boolean(dbStatus.connected),
          engine: dbStatus.engine || "sqlite",
          ...(dbStatus.error ? {error: dbStatus.error} : {}),
        },
      });
      return;
    }

    if (url.pathname === "/api/nyc311" && method === "GET") {
      try {
        const data = await getNyc311Data({
          range: url.searchParams.get("range"),
          category: url.searchParams.get("category"),
          from: url.searchParams.get("from"),
          to: url.searchParams.get("to"),
          refresh: url.searchParams.get("refresh") === "1",
        });
        sendJson(res, 200, data);
      } catch (error) {
        sendJson(res, error?.statusCode || 502, {ok:false, error:error instanceof Error ? error.message : "NYC Open Data request failed."});
      }
      return;
    }

    if (url.pathname === "/api/nyc311/boundaries" && method === "GET") {
      try {
        const data = await getNycBoroughBoundaries({refresh:url.searchParams.get("refresh") === "1"});
        sendJson(res, 200, data);
      } catch (error) {
        sendJson(res, error?.statusCode || 502, {ok:false, error:error instanceof Error ? error.message : "NYC borough boundaries are unavailable."});
      }
      return;
    }

    if (url.pathname === "/api/shift-report/ai" && method === "POST") {
      try {
        const body = await readJsonBody(req);
        const result = await geminiFn(body, geminiOptions);
        sendJson(res, result.statusCode || (result.ok ? 200 : 500), result);
      } catch (error) {
        sendJson(res, error?.statusCode || 400, {
          ok: false,
          error: error instanceof Error ? error.message : String(error),
        });
      }
      return;
    }

    if (url.pathname === "/api/investigate" && method === "POST") {
      try {
        const body = await readJsonBody(req);
        const question = typeof body?.question === "string" ? body.question.trim() : "";
        if (!question || question.length > 1000) {
          sendJson(res, 400, {
            ok: false,
            error: !question
              ? "Please enter an investigation question."
              : "Investigation question exceeds 1,000 character limit.",
          });
          return;
        }
        if (!body?.context || typeof body.context !== "object" ||
            !body.context.scope || !body.context.stats) {
          sendJson(res, 400, {
            ok: false,
            error: "Investigation payload must include deterministic context.scope and context.stats.",
          });
          return;
        }
        const history = Array.isArray(body.history) ? body.history.slice(-6) : [];
        const result = await geminiInvestigateFn(
          {question, context: body.context, history},
          geminiOptions
        );
        sendJson(res, result.statusCode || (result.ok ? 200 : 500), result);
      } catch (error) {
        sendJson(res, error?.statusCode || 400, {
          ok: false,
          error: error instanceof Error ? error.message : String(error),
        });
      }
      return;
    }

    if (url.pathname === "/api/shift-reports" && method === "GET") {
      const limit = url.searchParams.get("limit");
      const result = await reportStore.listReports(limit);
      sendJson(res, result.statusCode || (result.ok ? 200 : 503), result);
      return;
    }

    if (url.pathname === "/api/shift-reports" && method === "POST") {
      try {
        const body = await readJsonBody(req);
        const result = await reportStore.saveReport(body);
        sendJson(res, result.statusCode || (result.ok ? 201 : 503), result);
      } catch (error) {
        sendJson(res, error?.statusCode || 400, {
          ok: false,
          persisted: false,
          error: error instanceof Error ? error.message : String(error),
        });
      }
      return;
    }

    if (url.pathname.startsWith("/api/shift-reports/") && method === "GET") {
      const reportId = decodeURIComponent(url.pathname.slice("/api/shift-reports/".length));
      const result = await reportStore.getReport(reportId);
      sendJson(res, result.statusCode || (result.ok ? 200 : 404), result);
      return;
    }

    if (url.pathname.startsWith("/api/")) {
      sendJson(res, 404, {ok: false, error: "API endpoint not found."});
      return;
    }

    if (method !== "GET" && method !== "HEAD") {
      res.writeHead(405, {"Content-Type": "text/plain; charset=utf-8"});
      res.end("Method not allowed");
      return;
    }

    await serveStatic(res, rootDir, url.pathname, protectedDbFiles);
  });

  server.reportStore = reportStore;
  return server;
}

const isMain = process.argv[1] &&
  path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (isMain) {
  const rootDir = path.dirname(fileURLToPath(import.meta.url));
  loadLocalEnv(rootDir);

  let port = Number(process.env.PORT || DEFAULT_PORT);
  const portFlagIndex = process.argv.indexOf("--port");
  if (portFlagIndex !== -1 && process.argv[portFlagIndex + 1]) {
    port = Number(process.argv[portFlagIndex + 1]);
  }
  const host = process.env.HOST || DEFAULT_HOST;

  const server = createAppServer({rootDir});
  let ipv6Server = null;

  server.on("error", err => {
    console.error(`Failed to start server on http://${host}:${port}/: ${err.message}`);
    process.exit(1);
  });

  server.listen(port, host, () => {
    console.log(`Civic Pulse AI server running at http://localhost:${port}/ (and http://${host}:${port}/)`);
  });

  if (!process.env.HOST && host === DEFAULT_HOST) {
    ipv6Server = http.createServer((req, res) => server.emit("request", req, res));
    ipv6Server.on("error", () => {
      ipv6Server = null;
    });
    ipv6Server.listen(port, "::1");
  }

  const shutdown = async () => {
    await server.reportStore.close();
    if (ipv6Server) ipv6Server.close();
    server.close(() => process.exit(0));
  };
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
}
