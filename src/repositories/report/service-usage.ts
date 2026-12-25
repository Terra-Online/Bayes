type UsageRow = {
  service: string;
  origin: string;
  outcome: string;
  count: number;
  firstAt: number;
  lastAt: number;
};

export async function incrementUsage(
  db: D1Database,
  service: string,
  origin: "request" | "stream",
  outcome: string,
  at: number,
) {
  await db
    .prepare(`INSERT INTO service_usage_daily (day,service,origin,outcome,count,first_at,last_at)
    VALUES (date(?1/1000,'unixepoch'),?2,?3,?4,1,?1,?1)
    ON CONFLICT(day,service,origin,outcome) DO UPDATE SET count=count+1,
    first_at=min(first_at,excluded.first_at), last_at=max(last_at,excluded.last_at)`)
    .bind(at, service, origin, outcome)
    .run();
}

export async function getServiceUsage(db: D1Database) {
  const [base, summary, days] = await db.batch([
    db.prepare(`SELECT service, captured_at AS capturedAt, version_count AS versionCount,
         account_count AS accountCount FROM service_usage_baseline ORDER BY service`),
    db.prepare(`SELECT service, origin, outcome, sum(count) AS count,
      min(first_at) AS firstAt, max(last_at) AS lastAt FROM service_usage_daily
      GROUP BY service,origin,outcome ORDER BY service,origin,outcome`),
    db.prepare(`SELECT day, service, origin, outcome, count, first_at AS firstAt, last_at AS lastAt
      FROM service_usage_daily WHERE day >= date('now','-89 days')
      ORDER BY day DESC,service,origin,outcome`),
  ]);
  const totals = summary.results as UsageRow[];
  const baselines = base.results as {
    service: string;
    capturedAt: number;
    versionCount: number;
    accountCount: number;
  }[];
  const sync = baselines.map((b) => {
    const count = (origin: string, outcome: string) =>
      totals.find((t) => t.service === b.service && t.origin === origin && t.outcome === outcome)
        ?.count ?? 0;
    const changed = count("commit", "changed"),
      unchanged = count("commit", "unchanged");
    return {
      ...b,
      changed,
      unchanged,
      acceptedSinceCutover: changed + unchanged,
      knownAccepted: b.versionCount + count("retained", "unchanged") + changed + unchanged,
    };
  });
  return {
    generatedAt: new Date().toISOString(),
    sync,
    totals,
    daily: days.results as (UsageRow & { day: string })[],
  };
}
