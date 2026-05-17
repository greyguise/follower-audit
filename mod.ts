/**
 * Instagram Follower Audit — Standalone Deno HTTP server
 *
 * Upload your Instagram data export and get a clean web UI showing:
 *   - Who doesn't follow you back
 *   - New followers since last check
 *   - Who unfollowed since last check
 *
 * Usage:
 *   deno run --allow-read --allow-write --allow-net --allow-env mod.ts
 *
 * Environment:
 *   PORT            – HTTP port (default: 3839)
 *   DATA_DIR        – where audit.db lives (default: ./data)
 */

import { Database } from "@db/sqlite";
import { join } from "@std/path";
import { ensureDirSync } from "@std/fs";

const PORT = parseInt(Deno.env.get("PORT") || "3839", 10);
const DATA_DIR = Deno.env.get("DATA_DIR") || join(Deno.cwd(), "data");
const DB_PATH = join(DATA_DIR, "audit.db");
const PUBLIC_DIR = join(Deno.cwd(), "public");

// ─── Database Setup ────────────────────────────────────────────────────

function initDb(): Database {
  ensureDirSync(DATA_DIR);
  const db = new Database(DB_PATH);

  db.exec(`
    CREATE TABLE IF NOT EXISTS snapshots (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      label TEXT,
      followers_count INTEGER DEFAULT 0,
      following_count INTEGER DEFAULT 0
    );

    CREATE TABLE IF NOT EXISTS followers (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      snapshot_id INTEGER NOT NULL,
      username TEXT NOT NULL,
      full_name TEXT DEFAULT '',
      profile_url TEXT DEFAULT '',
      timestamp TEXT DEFAULT '',
      FOREIGN KEY (snapshot_id) REFERENCES snapshots(id)
    );

    CREATE TABLE IF NOT EXISTS following (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      snapshot_id INTEGER NOT NULL,
      username TEXT NOT NULL,
      full_name TEXT DEFAULT '',
      profile_url TEXT DEFAULT '',
      timestamp TEXT DEFAULT '',
      FOREIGN KEY (snapshot_id) REFERENCES snapshots(id)
    );

    CREATE INDEX IF NOT EXISTS idx_followers_snapshot ON followers(snapshot_id);
    CREATE INDEX IF NOT EXISTS idx_following_snapshot ON following(snapshot_id);
    CREATE INDEX IF NOT EXISTS idx_followers_username ON followers(username);
    CREATE INDEX IF NOT EXISTS idx_following_username ON following(username);
  `);

  return db;
}

// ─── Instagram JSON Parsing ─────────────────────────────────────────────

interface IgUser {
  username?: string;
  name?: string;
  profile_url?: string;
  timestamp?: string;
  string_list_data?: Array<{
    value?: string;
    href?: string;
    timestamp?: number;
  }>;
}

function parseFollowersJson(raw: string): IgUser[] {
  const data = JSON.parse(raw);
  if (Array.isArray(data)) {
    return data.map((item: any) => {
      if (item.string_list_data && item.string_list_data.length > 0) {
        const sl = item.string_list_data[0];
        return {
          username: sl.value || item.username || "",
          name: item.name || "",
          profile_url: sl.href || `https://instagram.com/${sl.value}`,
          timestamp: sl.timestamp ? new Date(sl.timestamp * 1000).toISOString() : "",
        };
      }
      return {
        username: item.username || "",
        name: item.name || "",
        profile_url: `https://instagram.com/${item.username}`,
        timestamp: "",
      };
    });
  }
  throw new Error("Unexpected followers JSON format — expected an array");
}

function parseFollowingJson(raw: string): IgUser[] {
  const data = JSON.parse(raw);
  let items: any[];
  if (data.relationships_following) {
    items = data.relationships_following;
  } else if (data.following) {
    items = data.following;
  } else if (Array.isArray(data)) {
    items = data;
  } else {
    throw new Error("Unexpected following JSON format");
  }

  return items.map((item: any) => {
    if (item.string_list_data && item.string_list_data.length > 0) {
      const sl = item.string_list_data[0];
      return {
        username: sl.value || item.username || "",
        name: item.name || "",
        profile_url: sl.href || `https://instagram.com/${sl.value}`,
        timestamp: sl.timestamp ? new Date(sl.timestamp * 1000).toISOString() : "",
      };
    }
    return {
      username: item.username || "",
      name: item.name || "",
      profile_url: `https://instagram.com/${item.username}`,
      timestamp: "",
    };
  });
}

// ─── Analysis Logic ──────────────────────────────────────────────────────

interface AnalysisResult {
  snapshotId: number;
  snapshotDate: string;
  followersCount: number;
  followingCount: number;
  nonMutuals: IgUser[];
  newFollowers: IgUser[];
  unfollowers: IgUser[];
}

function analyzeSnapshot(
  db: Database,
  snapshotId: number,
  prevSnapshotId: number | null,
): AnalysisResult {
  const snapshot = db.prepare(
    "SELECT id, created_at, followers_count, following_count FROM snapshots WHERE id = ?",
  ).get(snapshotId) as { id: number; created_at: string; followers_count: number; following_count: number };

  const followingStmt = db.prepare("SELECT username FROM following WHERE snapshot_id = ?");
  const following: string[] = (followingStmt.values(snapshotId) as [string][]).map(r => r[0]);

  const followersStmt = db.prepare("SELECT username FROM followers WHERE snapshot_id = ?");
  const followers: string[] = (followersStmt.values(snapshotId) as [string][]).map(r => r[0]);

  const followerSet = new Set(followers);
  const followingSet = new Set(following);

  // Non-mutuals: you follow them but they don't follow you back
  const nonMutualUsernames = following.filter(u => !followerSet.has(u));

  const nonMutuals: IgUser[] = [];
  for (const username of nonMutualUsernames) {
    const row = db.prepare(
      "SELECT username, full_name, profile_url, timestamp FROM following WHERE snapshot_id = ? AND username = ?",
    ).get(snapshotId, username) as { username: string; full_name: string; profile_url: string; timestamp: string } | undefined;
    if (row) {
      nonMutuals.push({
        username: row.username,
        name: row.full_name,
        profile_url: row.profile_url,
        timestamp: row.timestamp,
      });
    }
  }

  let newFollowers: IgUser[] = [];
  let unfollowers: IgUser[] = [];

  if (prevSnapshotId) {
    const prevFollowers = db.prepare("SELECT username FROM followers WHERE snapshot_id = ?");
    const prevFollowing = db.prepare("SELECT username FROM following WHERE snapshot_id = ?");

    const prevFollowerSet = new Set(
      (prevFollowers.values(prevSnapshotId) as [string][]).map(r => r[0]),
    );
    const prevFollowingSet = new Set(
      (prevFollowing.values(prevSnapshotId) as [string][]).map(r => r[0]),
    );

    const newFollowerUsernames = followers.filter(u => !prevFollowerSet.has(u));
    for (const username of newFollowerUsernames) {
      const row = db.prepare(
        "SELECT username, full_name, profile_url, timestamp FROM followers WHERE snapshot_id = ? AND username = ?",
      ).get(snapshotId, username) as IgUser | undefined;
      if (row) newFollowers.push(row);
    }

    const unfollowerUsernames = [...prevFollowingSet].filter(u => !followingSet.has(u));
    for (const username of unfollowerUsernames) {
      const row = db.prepare(
        "SELECT username, full_name, profile_url, timestamp FROM following WHERE snapshot_id = ? AND username = ?",
      ).get(prevSnapshotId, username) as IgUser | undefined;
      if (row) unfollowers.push(row);
    }
  }

  return {
    snapshotId: snapshot.id,
    snapshotDate: snapshot.created_at,
    followersCount: snapshot.followers_count,
    followingCount: snapshot.following_count,
    nonMutuals,
    newFollowers,
    unfollowers,
  };
}

// ─── MIME Types ─────────────────────────────────────────────────────────

const MIME_TYPES: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".png": "image/png",
  ".svg": "image/svg+xml",
  ".ico": "image/x-icon",
};

function jsonResponse(data: unknown, status = 200): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      "Access-Control-Allow-Origin": "*",
      "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
      "Access-Control-Allow-Headers": "Content-Type",
    },
  });
}

// ─── API Handlers ───────────────────────────────────────────────────────

function handleApi(req: Request, db: Database): Response {
  const url = new URL(req.url);
  const path = url.pathname;

  if (req.method === "OPTIONS") {
    return new Response(null, {
      headers: {
        "Access-Control-Allow-Origin": "*",
        "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
        "Access-Control-Allow-Headers": "Content-Type",
      },
    });
  }

  // POST /api/upload — upload follower/following JSON
  if (path === "/api/upload" && req.method === "POST") {
    try {
      const contentType = req.headers.get("content-type") || "";
      if (!contentType.includes("application/json")) {
        return jsonResponse({ error: "Expected application/json content type" }, 400);
      }

      const body = req.json() as any;
      const followersRaw: string = body.followers_json;
      const followingRaw: string = body.following_json;
      const label: string = body.label || `Snapshot ${new Date().toLocaleDateString()}`;

      if (!followersRaw || !followingRaw) {
        return jsonResponse({ error: "Both followers_json and following_json are required" }, 400);
      }

      const followers = parseFollowersJson(followersRaw);
      const following = parseFollowingJson(followingRaw);

      return storeSnapshot(db, followers, following, label);
    } catch (e) {
      const errMsg = e instanceof Error ? e.message : String(e);
      return jsonResponse({ error: `Upload failed: ${errMsg}` }, 400);
    }
  }

  // GET /api/status — overview
  if (path === "/api/status" && req.method === "GET") {
    const count = db.prepare("SELECT COUNT(*) as c FROM snapshots").get() as { c: number };
    const latest = db.prepare(
      "SELECT id, created_at, followers_count, following_count FROM snapshots ORDER BY id DESC LIMIT 1",
    ).get() as any;

    let latestAnalysis = null;
    if (latest) {
      const prevId = db.prepare(
        "SELECT id FROM snapshots WHERE id < ? ORDER BY id DESC LIMIT 1",
      ).get(latest.id) as { id: number } | undefined;
      latestAnalysis = analyzeSnapshot(db, latest.id, prevId?.id || null);
    }

    return jsonResponse({
      snapshotCount: count.c,
      latestSnapshot: latest
        ? { id: latest.id, date: latest.created_at, followers: latest.followers_count, following: latest.following_count }
        : null,
      ...(latestAnalysis
        ? { nonMutualCount: latestAnalysis.nonMutuals.length, newFollowerCount: latestAnalysis.newFollowers.length, unfollowerCount: latestAnalysis.unfollowers.length }
        : {}),
    });
  }

  // GET /api/snapshots — list all snapshots
  if (path === "/api/snapshots" && req.method === "GET") {
    const snapshots = db.prepare(
      "SELECT id, created_at, label, followers_count, following_count FROM snapshots ORDER BY id DESC",
    ).values() as [number, string, string, number, number][];

    return jsonResponse({
      snapshots: snapshots.map(([id, created_at, label, followers_count, following_count]) => ({
        id, created_at, label, followers_count, following_count,
      })),
    });
  }

  // GET /api/analysis/:id — get analysis for a specific snapshot
  if (path.startsWith("/api/analysis/") && req.method === "GET") {
    const id = parseInt(path.replace("/api/analysis/", ""), 10);
    if (isNaN(id)) return jsonResponse({ error: "Invalid snapshot ID" }, 400);

    const prevId = db.prepare(
      "SELECT id FROM snapshots WHERE id < ? ORDER BY id DESC LIMIT 1",
    ).get(id) as { id: number } | undefined;

    const analysis = analyzeSnapshot(db, id, prevId?.id || null);
    return jsonResponse(analysis);
  }

  // GET /api/analysis — latest analysis
  if (path === "/api/analysis" && req.method === "GET") {
    const latest = db.prepare(
      "SELECT id FROM snapshots ORDER BY id DESC LIMIT 1",
    ).get() as { id: number } | undefined;

    if (!latest) return jsonResponse({ error: "No snapshots uploaded yet" }, 404);

    const prevId = db.prepare(
      "SELECT id FROM snapshots WHERE id < ? ORDER BY id DESC LIMIT 1",
    ).get(latest.id) as { id: number } | undefined;

    const analysis = analyzeSnapshot(db, latest.id, prevId?.id || null);
    return jsonResponse(analysis);
  }

  // POST /api/reset — delete all data
  if (path === "/api/reset" && req.method === "POST") {
    db.exec("DELETE FROM followers");
    db.exec("DELETE FROM following");
    db.exec("DELETE FROM snapshots");
    return jsonResponse({ success: true, message: "All audit data cleared" });
  }

  return jsonResponse({ error: "Not found" }, 404);
}

function storeSnapshot(
  db: Database,
  followers: IgUser[],
  following: IgUser[],
  label: string,
): Response {
  db.exec("BEGIN TRANSACTION");
  try {
    db.prepare(
      "INSERT INTO snapshots (label, followers_count, following_count) VALUES (?, ?, ?)",
    ).run(label, followers.length, following.length);

    const idResult = db.prepare("SELECT last_insert_rowid() as id").get() as { id: number };
    const snapshotId = idResult.id;
    const insertTs = new Date().toISOString();

    const insFollower = db.prepare(
      "INSERT INTO followers (snapshot_id, username, full_name, profile_url, timestamp) VALUES (?, ?, ?, ?, ?)",
    );
    for (const f of followers) {
      if (f.username) {
        insFollower.run(
          snapshotId,
          f.username.toLowerCase(),
          f.name || "",
          f.profile_url || `https://instagram.com/${f.username}`,
          f.timestamp || insertTs,
        );
      }
    }

    const insFollowing = db.prepare(
      "INSERT INTO following (snapshot_id, username, full_name, profile_url, timestamp) VALUES (?, ?, ?, ?, ?)",
    );
    for (const f of following) {
      if (f.username) {
        insFollowing.run(
          snapshotId,
          f.username.toLowerCase(),
          f.name || "",
          f.profile_url || `https://instagram.com/${f.username}`,
          f.timestamp || insertTs,
        );
      }
    }

    db.exec("COMMIT");

    const prevId = db.prepare(
      "SELECT id FROM snapshots WHERE id < ? ORDER BY id DESC LIMIT 1",
    ).get(snapshotId) as { id: number } | undefined;

    const analysis = analyzeSnapshot(db, snapshotId, prevId?.id || null);

    return jsonResponse({
      success: true,
      snapshotId,
      followersCount: followers.length,
      followingCount: following.length,
      nonMutualCount: analysis.nonMutuals.length,
      newFollowerCount: analysis.newFollowers.length,
      unfollowerCount: analysis.unfollowers.length,
      analysis,
    }, 201);
  } catch (e) {
    const errMsg = e instanceof Error ? e.message : String(e);
    db.exec("ROLLBACK");
    return jsonResponse({ error: `Database error: ${errMsg}` }, 500);
  }
}

// ─── Static File Server ─────────────────────────────────────────────────

async function serveStatic(req: Request): Promise<Response> {
  const url = new URL(req.url);
  let filePath = url.pathname;

  if (filePath === "/" || filePath === "") {
    filePath = "/index.html";
  }

  const fullPath = join(PUBLIC_DIR, filePath);

  try {
    const file = await Deno.readFile(fullPath);
    const ext = filePath.substring(filePath.lastIndexOf("."));
    const contentType = MIME_TYPES[ext] || "application/octet-stream";
    return new Response(file, {
      status: 200,
      headers: {
        "Content-Type": contentType,
        "Cache-Control": "public, max-age=3600",
      },
    });
  } catch {
    try {
      const index = await Deno.readFile(join(PUBLIC_DIR, "index.html"));
      return new Response(index, {
        status: 200,
        headers: { "Content-Type": "text/html; charset=utf-8" },
      });
    } catch {
      return new Response("Not found", { status: 404 });
    }
  }
}

// ─── Main ───────────────────────────────────────────────────────────────

async function main() {
  console.log(`📊 Instagram Follower Audit starting...`);
  console.log(`🗄️  DB: ${DB_PATH}`);

  const db = initDb();

  const count = db.prepare("SELECT COUNT(*) as c FROM snapshots").get() as { c: number };
  if (count.c > 0) {
    console.log(`📸 ${count.c} snapshots in database`);
  }

  const handler = async (req: Request): Promise<Response> => {
    const url = new URL(req.url);

    if (req.method === "OPTIONS") {
      return new Response(null, {
        headers: {
          "Access-Control-Allow-Origin": "*",
          "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
          "Access-Control-Allow-Headers": "Content-Type",
        },
      });
    }

    if (url.pathname.startsWith("/api/")) {
      return handleApi(req, db);
    }

    return await serveStatic(req);
  };

  console.log(`🌐 Follower Audit running on http://localhost:${PORT}`);
  Deno.serve({ port: PORT, hostname: "127.0.0.1" }, handler);

  globalThis.addEventListener("unload", () => {
    db.close();
  });
}

if (import.meta.main) {
  main();
}
