// Turso's free plan counts every row a query looks at. These tests make sure the
// queries that run all day (router check-in every 20 s, Today page) use an index
// and never scan a whole table, and that a quiet check-in reads almost nothing.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openDb } from "../src/db.ts";
import { MockRouter } from "../src/router/mock.ts";
import { createStaff } from "../src/services/auth.ts";
import { codesForBatch, createBatch } from "../src/services/batches.ts";
import { cleanup, handleRouterReport } from "../src/services/routerlink.ts";

const T10AM = Date.UTC(2026, 10, 14, 2, 0, 0);
const profiles = { soloProfile: "solo-3h", groupProfile: "group-3h" };

/** Queries that run on every check-in or Today/Print/Give page load. */
const HOT: [string, string][] = [
  ["check-in codes", `SELECT * FROM codes WHERE on_router = 1
    UNION SELECT * FROM codes WHERE status = 'active'
    UNION SELECT * FROM codes WHERE status = 'unused' AND valid_until > 1 AND business_date <= 'x'`],
  ["pool status", "SELECT type, COUNT(*) AS n, COALESCE(SUM(on_router), 0) AS ready FROM codes WHERE status = 'unused' AND pool = 1 AND issued_at IS NULL AND valid_until > 1 GROUP BY type"],
  ["issue code", "SELECT * FROM codes WHERE status = 'unused' AND pool = 1 AND issued_at IS NULL AND type = 'S' AND on_router = 1 AND valid_until > 1 ORDER BY id LIMIT 1"],
  ["stock", "SELECT type, COUNT(*) AS n FROM codes WHERE status = 'unused' AND pool = 0 AND valid_until > 1 GROUP BY type"],
  ["used today", "SELECT type, COUNT(*) AS n FROM codes WHERE first_login_at BETWEEN 1 AND 2 GROUP BY type"],
  ["given today", "SELECT COUNT(*) AS n FROM codes WHERE issued_at BETWEEN 1 AND 2"],
  ["pending batches", "UPDATE batches SET state = 'on_router' WHERE state = 'pending' AND business_date <= 'x'"],
  ["last print", "SELECT b.created_at FROM batches b WHERE b.pool = 0 ORDER BY b.id DESC LIMIT 1"],
  ["next serial", "SELECT MAX(serial) AS m FROM codes WHERE type = 'S'"],
  ["activity", "SELECT a.id FROM audit a WHERE a.at >= 1 AND a.action IN ('first_login') ORDER BY a.at DESC, a.id DESC LIMIT 10"],
  ["recent prints", "SELECT * FROM (SELECT * FROM batches WHERE pool = 0 AND created_at > 1 ORDER BY id DESC LIMIT 15) b JOIN codes c ON c.batch_id = b.id"],
  ["lapsed (reports)", "SELECT expired_at FROM codes WHERE status = 'expired' AND first_login_at IS NULL AND expired_at BETWEEN 1 AND 2"],
];

async function setup() {
  const dir = mkdtempSync(join(tmpdir(), "drc-reads-"));
  const db = await openDb("file:" + join(dir, "t.db").replace(/\\/g, "/"));
  const cleanupDir = () => { db.close(); try { rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }); } catch { /* Windows */ } };
  return { db, cleanupDir };
}

test("hot queries use indexes, never a full table scan", async () => {
  const { db, cleanupDir } = await setup();
  try {
    for (const [name, sql] of HOT) {
      const plan = (await db.all<{ detail: string }>(`EXPLAIN QUERY PLAN ${sql}`)).map((r) => r.detail);
      const scans = plan.filter((d) => /^SCAN (codes|batches|audit|c|a)\b(?! USING (COVERING )?INDEX)/.test(d) && !/SUBQUERY|^SCAN b$/.test(d));
      assert.deepEqual(scans, [], `${name}: ${plan.join(" | ")}`);
    }
  } finally { cleanupDir(); }
});

test("quiet check-ins skip the work; new work or a changed router does a full pass", async () => {
  const { db, cleanupDir } = await setup();
  try {
    const staffId = await createStaff(db, { username: "owner", displayName: "Owner", role: "admin", password: "password123" }, null);
    let now = T10AM;
    const router = new MockRouter({ dataDir: null, simulate: false, now: () => now });
    const checkIn = async () => { const a = await handleRouterReport(db, profiles, router.report(), now); router.apply(a); return a; };
    const b = await createBatch(db, { solo: 3, group: 0, requestId: "00000000-0000-4000-8000-000000000001", staffId, now });
    assert.notEqual(await checkIn(), "ok\n", "adds sent");
    now += 20_000; await checkIn(); // confirms the adds
    now += 20_000;
    const full = (await db.get<{ full_at: number }>("SELECT full_at FROM router_state WHERE id = 1"))!.full_at;
    assert.equal(await checkIn(), "ok\n");
    assert.equal((await db.get<{ full_at: number }>("SELECT full_at FROM router_state WHERE id = 1"))!.full_at, full, "quiet: no full pass");
    // a login changes the router's codes: full pass, first login recorded
    const [c] = await codesForBatch(db, b.id);
    router.login(c!.code);
    now += 20_000; await checkIn();
    assert.equal((await db.get<{ status: string }>("SELECT status FROM codes WHERE id = ?", c!.id))!.status, "active");
    // a void is new work: the next check-in deletes it on the router
    now += 20_000; await checkIn();
    await db.run("UPDATE codes SET status = 'void' WHERE id = ?", (await codesForBatch(db, b.id))[1]!.id);
    await db.run("UPDATE router_state SET gen = gen + 1 WHERE id = 1");
    now += 20_000;
    assert.match(await checkIn(), /^del\|/m);
  } finally { cleanupDir(); }
});

test("cleanup forgets old history but keeps valid slips and codes in use", async () => {
  const { db, cleanupDir } = await setup();
  try {
    const staffId = await createStaff(db, { username: "owner", displayName: "Owner", role: "admin", password: "password123" }, null);
    const b = await createBatch(db, { solo: 3, group: 0, requestId: "00000000-0000-4000-8000-000000000002", staffId, now: T10AM });
    const [a, x, y] = await codesForBatch(db, b.id);
    await db.run("UPDATE codes SET status = 'expired', expired_at = ? WHERE id = ?", T10AM, a!.id);
    await db.run("UPDATE codes SET status = 'active', first_login_at = ? WHERE id = ?", T10AM, x!.id);
    await db.run("INSERT INTO router_state (id, reported_at, info, active) VALUES (1, 0, '{}', '[]')");
    await cleanup(db, T10AM + 100 * 86_400_000);
    const left = (await db.all<{ id: number }>("SELECT id FROM codes")).map((r) => r.id).sort();
    assert.deepEqual(left, [x!.id, y!.id].sort(), "old expired code removed; in-use kept; unused ones lapse via the check-in first");
  } finally { cleanupDir(); }
});
