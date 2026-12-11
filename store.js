import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import {DatabaseSync} from "node:sqlite";
import {fileURLToPath} from "node:url";

const MODULE_ROOT = path.dirname(fileURLToPath(import.meta.url));
const DEFAULT_RELATIVE_DB = path.join(".data", "shift_reports.db");

function generateReportId(now = new Date()) {
  const stamp = now.toISOString().replace(/[-:T.Z]/g, "").slice(0, 14);
  const rand = crypto.randomBytes(2).toString("hex").toUpperCase();
  return `RPT-${stamp}-${rand}`;
}

export function normalizeReportDocument(payload) {
  const now = new Date();
  const datasetIdentity = String(payload?.datasetIdentity || "").trim() || "Unspecified dataset";
  const scopeLabel = String(payload?.scopeLabel || "").trim();
  const snapshotLabel = String(payload?.snapshotLabel || "").trim() || "unavailable";
  const findings = Array.isArray(payload?.findings) ? payload.findings : [];
  const evidence = Array.isArray(payload?.evidence) ? payload.evidence : [];
  const recommendations = Array.isArray(payload?.recommendations) ? payload.recommendations : [];
  const limits = Array.isArray(payload?.limits) ? payload.limits : [];

  if (!findings.length) {
    throw new Error("Report must include at least one verified finding before saving.");
  }

  return {
    reportId: generateReportId(now),
    createdAt: now.toISOString(),
    datasetIdentity,
    filterScope: payload?.filterScope && typeof payload.filterScope === "object" ? payload.filterScope : {},
    snapshotLabel,
    scopeLabel,
    findings,
    evidence,
    recommendations,
    aiStatus: payload?.aiStatus && typeof payload.aiStatus === "object"
      ? payload.aiStatus
      : {used: false, grounded: false, model: null, executiveOverview: "", findingExplanations: []},
    limits,
    footnote: String(payload?.footnote || "").trim(),
    textSummary: String(payload?.textSummary || "").trim(),
  };
}

export function createReportStore(options = {}) {
  const rootDir = options.rootDir || MODULE_ROOT;
  const openDbFn = typeof options.openDbFn === "function"
    ? options.openDbFn
    : dbFile => new DatabaseSync(dbFile);

  let db = null;
  let stmts = null;
  let activeResolvedPath = null;

  function resolveDbPath() {
    const raw = options.dbPath !== undefined
      ? options.dbPath
      : process.env.SQLITE_DB_PATH;
    if (raw !== undefined) {
      const trimmed = String(raw).trim();
      if (!trimmed) {
        const err = new Error("SQLITE_DB_PATH is empty or invalid.");
        err.code = "INVALID_PATH";
        throw err;
      }
      if (trimmed === ":memory:") return ":memory:";
      return path.isAbsolute(trimmed) ? path.normalize(trimmed) : path.resolve(rootDir, trimmed);
    }
    return path.resolve(rootDir, DEFAULT_RELATIVE_DB);
  }

  function resetConnection() {
    stmts = null;
    const existing = db;
    db = null;
    if (existing && typeof existing.close === "function") {
      try {
        existing.close();
      } catch {
        // Ignore cleanup errors on failed handles
      }
    }
  }

  function getStatements() {
    const targetPath = resolveDbPath();
    if (db && stmts && activeResolvedPath === targetPath) {
      return stmts;
    }
    resetConnection();

    try {
      if (targetPath !== ":memory:") {
        if (/[\0*]/.test(targetPath)) {
          const err = new Error(`Invalid SQLite database path: ${targetPath}`);
          err.code = "INVALID_PATH";
          throw err;
        }
        const parentDir = path.dirname(targetPath);
        fs.mkdirSync(parentDir, {recursive: true});
        if (!fs.statSync(parentDir).isDirectory()) {
          throw new Error(`Database parent path is not a directory: ${parentDir}`);
        }
      }

      const instance = openDbFn(targetPath);
      instance.exec(`
        PRAGMA journal_mode = WAL;
        PRAGMA synchronous = NORMAL;
        PRAGMA busy_timeout = 5000;
        CREATE TABLE IF NOT EXISTS shift_reports (
          report_id TEXT PRIMARY KEY,
          created_at TEXT NOT NULL,
          dataset_identity TEXT NOT NULL,
          scope_label TEXT NOT NULL,
          snapshot_label TEXT NOT NULL,
          payload_json TEXT NOT NULL
        );
        CREATE INDEX IF NOT EXISTS idx_shift_reports_created_at
          ON shift_reports (created_at DESC);
      `);

      db = instance;
      activeResolvedPath = targetPath;
      stmts = {
        insert: instance.prepare(
          `INSERT INTO shift_reports (
            report_id, created_at, dataset_identity, scope_label, snapshot_label, payload_json
          ) VALUES (?, ?, ?, ?, ?, ?)`
        ),
        list: instance.prepare(
          `SELECT report_id, created_at, dataset_identity, scope_label, snapshot_label, payload_json
           FROM shift_reports
           ORDER BY created_at DESC, rowid DESC
           LIMIT ?`
        ),
        getById: instance.prepare(
          `SELECT payload_json
           FROM shift_reports
           WHERE report_id = ?
           LIMIT 1`
        ),
      };
      return stmts;
    } catch (error) {
      resetConnection();
      throw error;
    }
  }

  function formatFailure(error, action) {
    const message = error instanceof Error ? error.message : String(error);
    const configured = error?.code !== "INVALID_PATH";
    return {
      ok: false,
      configured,
      connected: false,
      persisted: false,
      engine: "sqlite",
      statusCode: 503,
      error: `Database ${action} failed: ${message}`,
    };
  }

  return {
    getDbPath() {
      try {
        return resolveDbPath();
      } catch {
        return null;
      }
    },

    async status() {
      try {
        getStatements();
        return {
          ok: true,
          configured: true,
          connected: true,
          engine: "sqlite",
          dbPath: activeResolvedPath,
        };
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        return {
          ok: false,
          configured: error?.code !== "INVALID_PATH",
          connected: false,
          engine: "sqlite",
          error: message,
        };
      }
    },

    async saveReport(payload) {
      let doc;
      try {
        doc = normalizeReportDocument(payload);
      } catch (validationError) {
        return {
          ok: false,
          configured: true,
          persisted: false,
          statusCode: 400,
          error: validationError instanceof Error ? validationError.message : String(validationError),
        };
      }

      try {
        const {insert} = getStatements();
        const result = insert.run(
          doc.reportId,
          doc.createdAt,
          doc.datasetIdentity,
          doc.scopeLabel,
          doc.snapshotLabel,
          JSON.stringify(doc)
        );
        if (!result || Number(result.changes) !== 1) {
          throw new Error("SQLite write did not persist a report row.");
        }
        return {
          ok: true,
          configured: true,
          persisted: true,
          engine: "sqlite",
          statusCode: 201,
          report: doc,
        };
      } catch (error) {
        resetConnection();
        return formatFailure(error, "save");
      }
    },

    async listReports(limit = 20) {
      const safeLimit = Math.max(1, Math.min(50, Number(limit) || 20));
      try {
        const {list} = getStatements();
        const rows = list.all(safeLimit);
        const reports = rows.map(row => {
          let parsed = {};
          try {
            parsed = JSON.parse(row.payload_json || "{}");
          } catch {
            parsed = {};
          }
          return {
            reportId: row.report_id,
            createdAt: row.created_at,
            datasetIdentity: row.dataset_identity,
            filterScope: parsed.filterScope || {},
            snapshotLabel: row.snapshot_label,
            scopeLabel: row.scope_label,
            aiUsed: Boolean(parsed.aiStatus?.used),
            findingsCount: Array.isArray(parsed.findings) ? parsed.findings.length : 0,
            recommendationsCount: Array.isArray(parsed.recommendations) ? parsed.recommendations.length : 0,
          };
        });

        return {
          ok: true,
          configured: true,
          connected: true,
          engine: "sqlite",
          statusCode: 200,
          reports,
        };
      } catch (error) {
        resetConnection();
        return formatFailure(error, "query");
      }
    },

    async getReport(reportId) {
      const cleanId = String(reportId || "").trim();
      if (!cleanId) {
        return {ok: false, configured: true, statusCode: 400, error: "Report ID is required."};
      }
      try {
        const {getById} = getStatements();
        const row = getById.get(cleanId);
        if (!row) {
          return {
            ok: false,
            configured: true,
            connected: true,
            statusCode: 404,
            error: `Saved report ${cleanId} was not found.`,
          };
        }
        const doc = JSON.parse(row.payload_json);
        return {
          ok: true,
          configured: true,
          connected: true,
          engine: "sqlite",
          statusCode: 200,
          report: doc,
        };
      } catch (error) {
        resetConnection();
        return formatFailure(error, "lookup");
      }
    },

    async close() {
      resetConnection();
    },
  };
}
