/*
 * Checks the connection to the maintenance work-order system, step by step, and says where it stops.
 * Run it on the app server, from the project folder:   node scripts/check-work-orders.mjs
 *
 * Read only: it reads .env and the database, and makes the two read requests (catalog, technician list).
 * It never opens or closes a work order.
 */
import path from "node:path";
import dotenv from "dotenv";
import { PrismaClient } from "@prisma/client";

dotenv.config({ path: path.resolve(process.cwd(), ".env") });
const env = (name) => (process.env[name] ?? "").trim();
const ok = (msg) => console.log(`  OK    ${msg}`);
const bad = (msg) => console.log(`  FAIL  ${msg}`);
const note = (msg) => console.log(`        ${msg}`);
const norm = (v) => String(v ?? "").trim().toLowerCase().replace(/\s+/g, " ");

function headers(request) {
  const out = { Accept: "application/json" };
  const key = env(`WORKORDER_${request}_KEY`) || env("WORKORDER_API_KEY");
  const name = env(`WORKORDER_${request}_AUTH_HEADER`) || env("WORKORDER_AUTH_HEADER") || "Authorization";
  if (key) out[name] = key;
  return out;
}

async function get(label, request, url) {
  try {
    const response = await fetch(url, { headers: headers(request), signal: AbortSignal.timeout(15_000) });
    const text = await response.text();
    if (!response.ok) { bad(`${label}: HTTP ${response.status} ${text.slice(0, 200)}`); return null; }
    try { const json = JSON.parse(text); ok(`${label}: HTTP ${response.status}`); return json; }
    catch { bad(`${label}: HTTP ${response.status} but the reply is not JSON: ${text.slice(0, 200)}`); return null; }
  } catch (error) {
    bad(`${label}: could not reach ${new URL(url).host} (${error?.cause?.code ?? error?.message ?? error})`);
    return null;
  }
}

console.log("\n1. Server settings (.env)");
const settings = [
  ["WORKORDER_CREATE_URL", "CREATE"],
  ["WORKORDER_CLOSE_URL", "CLOSE"],
  ["WORKORDER_TECH_URL", "TECH"],
  ["WORKORDER_CATALOG_URL", "CATALOG"]
];
for (const [url, request] of settings) {
  const hasKey = Boolean(env(`WORKORDER_${request}_KEY`) || env("WORKORDER_API_KEY"));
  if (env(url) && hasKey) ok(`${url} and its key are set`);
  else bad(`${[env(url) ? "" : url, hasKey ? "" : `WORKORDER_${request}_KEY`].filter(Boolean).join(" and ")} missing`);
}
if (!env("WORKORDER_CREATE_URL")) note("Without WORKORDER_CREATE_URL nothing is ever opened.");
if (/^(1|true|yes)$/i.test(env("WORKORDER_DRY_RUN"))) {
  bad("WORKORDER_DRY_RUN is on: requests are only written to the log, never sent. Set WORKORDER_DRY_RUN=0 and restart the service.");
} else ok("WORKORDER_DRY_RUN is off (requests are really sent)");
note("Changes to .env only take effect after the service is restarted.");

console.log("\n2. Their app (read requests only)");
let catalog = null;
if (env("WORKORDER_CATALOG_URL")) {
  catalog = await get("Catalog", "CATALOG", env("WORKORDER_CATALOG_URL"));
  if (catalog) note(`${catalog.machines?.length ?? 0} machines, ${catalog.sections?.length ?? 0} sections, ${catalog.failureTypes?.length ?? 0} failure types`);
}
if (env("WORKORDER_TECH_URL")) {
  const url = env("WORKORDER_TECH_URL").replace("{name}", encodeURIComponent("test"));
  await get("Technician list", "TECH", url);
}
if (env("WORKORDER_CREATE_URL")) {
  // Only checks that the host answers; nothing is posted
  try { await fetch(env("WORKORDER_CREATE_URL"), { method: "HEAD", signal: AbortSignal.timeout(10_000) }); ok(`Open address ${new URL(env("WORKORDER_CREATE_URL")).host} answers`); }
  catch (error) { bad(`Open address: could not reach ${new URL(env("WORKORDER_CREATE_URL")).host} (${error?.cause?.code ?? error?.message ?? error})`); }
}

console.log("\n3. The switch (Admin > Departments > Maintenance) and recent Maintenance calls");
const prisma = new PrismaClient();
try {
  const companies = await prisma.company.findMany({ select: { id: true, name: true } });
  for (const company of companies) {
    const row = await prisma.companyPreference.findUnique({ where: { companyId_key: { companyId: company.id, key: "work_order_connection" } } });
    if (row?.value === true) ok(`${company.name}: "Send work orders to the work order system" is ON`);
    else bad(`${company.name}: "Send work orders to the work order system" is OFF (calls made while it is off never get a work order)`);

    const alerts = await prisma.andonAlert.findMany({
      where: { companyId: company.id, department: { name: { contains: "aint", mode: "insensitive" } } },
      orderBy: { createdAt: "desc" },
      take: 10,
      include: { machine: true, department: true }
    }).catch(() => prisma.andonAlert.findMany({ where: { companyId: company.id }, orderBy: { createdAt: "desc" }, take: 30, include: { machine: true, department: true } })
      .then((list) => list.filter((a) => /maint/i.test(a.department.name)).slice(0, 10)));
    if (!alerts.length) { note("No Maintenance calls yet."); continue; }
    for (const alert of alerts) {
      const need = await prisma.communicationMessage.findFirst({ where: { companyId: company.id, alertId: alert.id, clientMessageId: `need:${alert.id}`, deletedAt: null }, select: { body: true } });
      const type = /electric/i.test(need?.body ?? "") ? "Electrical" : /mechanic/i.test(need?.body ?? "") ? "Mechanical" : "no tech chosen";
      const inCatalog = catalog?.machines?.some((m) => norm(m.name) === norm(alert.machine.name) || norm(m.name) === norm(alert.machine.code));
      const why = alert.externalRef ? `work order ${alert.externalRef}`
        : alert.woSkipped ? "none: made while the switch was OFF"
        : type === "no tech chosen" ? "none: Mechanical / Electrical was not chosen"
        : catalog && !inCatalog ? "none: machine is not in their catalog (or WORKORDER_MACHINE_IDS)"
        : "none: check the service log for \"ProcessGuard work order\"";
      note(`${alert.createdAt.toISOString().slice(0, 16).replace("T", " ")}  ${alert.machine.name.padEnd(16)} ${type.padEnd(15)} -> ${why}`);
    }
  }
} catch (error) {
  bad(`Could not read the database: ${error?.message ?? error}`);
} finally {
  await prisma.$disconnect();
}
console.log("");
