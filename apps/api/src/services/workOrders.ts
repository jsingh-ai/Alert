/*
 * Work orders in the maintenance app.
 *
 * Maintenance calls for a mechanical or electrical tech use two requests:
 *   - created: POST 1 opens the work order as soon as a Maintenance call (with Mechanical or Electrical chosen) is made:
 *     workType, Created_at, machineId, Start_time (the moment it was made: nobody has accepted yet, so no worker).
 *     The reply holds the folio, kept on the alert.
 *   - accepted: only a Teams message. (If the order could not be opened when the call was made, it is opened now instead,
 *     with the technician who accepted as the worker.)
 *   - resolved ("Issue fixed, close call"): POST 2 closes it: orderType (the "Failure type" the technician chose), folio,
 *     the worker (same technician, with workFinishedAt and workPerformed = their comment), sectionId and finishedAt
 *     (when the technician filled it in).
 *
 * Their catalog (WORKORDER_CATALOG_URL) gives the machine numbers and the choices the technician picks when closing a
 * call: the Failure type (their order types: Corrective, Installation / Modification, Environmental), then the Section,
 * which depends on the failure type. WORKORDER_MACHINE_IDS is only a fallback for when the catalog can't be read.
 *
 * Admin has a switch for the whole connection (OFF until someone turns it on). While it is off, nothing is opened or
 * closed in their app; the screen, the Section / Failure type choices and the Teams messages work the same.
 * Everything is set in .env (see WORKORDER_* in .env.example). With WORKORDER_DRY_RUN=1 nothing is sent:
 * each request is written to the log instead, so it can be checked before going live.
 *
 * It never holds up or fails the call: errors are retried a few times, then logged and dropped.
 */
import { prisma } from "../db.js";
import { usesServerLinks } from "./companyLinks.js";

type Json = Record<string, any>;

const env = (name: string) => (process.env[name] ?? "").trim();
const enabled = () => Boolean(env("WORKORDER_CREATE_URL"));
const dryRun = () => /^(1|true|yes)$/i.test(env("WORKORDER_DRY_RUN"));

/** "2026-11-10 09:00:00" in the server's local time. */
function stamp(date: Date) {
  const p = (n: number) => String(n).padStart(2, "0");
  return `${date.getFullYear()}-${p(date.getMonth() + 1)}-${p(date.getDate())} ${p(date.getHours())}:${p(date.getMinutes())}:${p(date.getSeconds())}`;
}

/** Each request has its own key: WORKORDER_CREATE_KEY / _TECH_KEY / _CATALOG_KEY / _CLOSE_KEY (WORKORDER_API_KEY if one key does all). */
type Request = "CREATE" | "TECH" | "CATALOG" | "CLOSE";
function headers(request: Request) {
  const out: Record<string, string> = { "Content-Type": "application/json", Accept: "application/json" };
  const key = env(`WORKORDER_${request}_KEY`) || env("WORKORDER_API_KEY");
  const name = env(`WORKORDER_${request}_AUTH_HEADER`) || env("WORKORDER_AUTH_HEADER") || "Authorization";
  if (key) out[name] = key;
  return out;
}

/* ---------- The Admin switch ---------- */

const SWITCH_KEY = "work_order_connection";
const switchCache = new Map<string, { at: number; on: boolean }>();

/** Whether this company's work-order connection is switched on in Admin. OFF until someone turns it on. Rechecked every 10 seconds. */
export async function workOrdersOn(companyId: string) {
  const hit = switchCache.get(companyId);
  if (hit && Date.now() - hit.at < 10_000) return hit.on;
  const row = await prisma.companyPreference.findUnique({ where: { companyId_key: { companyId, key: SWITCH_KEY } } });
  // The connection in .env is the first company's maintenance app: a company added from Admin -> Companies never uses it
  const on = row?.value === true && (await usesServerLinks(companyId));
  switchCache.set(companyId, { at: Date.now(), on });
  return on;
}

export async function setWorkOrdersOn(companyId: string, on: boolean) {
  await prisma.companyPreference.upsert({
    where: { companyId_key: { companyId, key: SWITCH_KEY } },
    update: { value: on },
    create: { companyId, key: SWITCH_KEY, value: on }
  });
  switchCache.set(companyId, { at: Date.now(), on });
}

/** What Admin shows: the switch, and which server settings are in place (names only, never the keys). */
export async function workOrderStatus(companyId: string) {
  const hasKey = (request: string) => Boolean(env(`WORKORDER_${request}_KEY`) || env("WORKORDER_API_KEY"));
  const row = (label: string, url: string, request: string) => {
    const missing = [env(url) ? "" : url, hasKey(request) ? "" : `WORKORDER_${request}_KEY`].filter(Boolean);
    return { label, ok: missing.length === 0, missing };
  };
  const setup = [
    row("Open requests", "WORKORDER_CREATE_URL", "CREATE"),
    row("Close requests", "WORKORDER_CLOSE_URL", "CLOSE"),
    row("Technician list", "WORKORDER_TECH_URL", "TECH"),
    row("Catalog (the Section and Failure type lists)", "WORKORDER_CATALOG_URL", "CATALOG")
  ];
  const serverLinks = await usesServerLinks(companyId);
  return { enabled: await workOrdersOn(companyId), dryRun: dryRun(), setup, canTurnOn: serverLinks && setup[0].ok && setup[1].ok, serverLinks };
}

const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const norm = (value: unknown) => String(value ?? "").trim().toLowerCase().replace(/\s+/g, " ");

/** Send with up to three tries (now, 2s, 10s). Returns the parsed reply. */
async function call(label: string, request: Request, method: "GET" | "POST", url: string, body?: Json): Promise<Json> {
  // Dry run: nothing that changes their app is sent. The technician lookup is only a read, so it still happens.
  if (dryRun() && method !== "GET") {
    console.log(`ProcessGuard work order (dry run) ${label}: ${method} ${url}${body ? `\n${JSON.stringify(body, null, 2)}` : ""}`);
    return { __dryRun: true };
  }
  let last: unknown;
  for (const delay of [0, 2000, 10000]) {
    if (delay) await wait(delay);
    try {
      const response = await fetch(url, { method, headers: headers(request), body: body ? JSON.stringify(body) : undefined, signal: AbortSignal.timeout(15_000) });
      const text = await response.text();
      if (!response.ok) throw new Error(`${response.status} ${text.slice(0, 200)}`);
      try { return text ? JSON.parse(text) : {}; } catch { return {}; }
    } catch (error: any) {
      last = error;
    }
  }
  throw new Error(`${label} failed: ${(last as any)?.message ?? last}`);
}

/* ---------- Which calls count ---------- */

async function loadAlert(alertId: string) {
  return prisma.andonAlert.findUnique({ where: { id: alertId }, include: { machine: true, department: true, acknowledgedByUser: { select: { displayName: true } } } });
}

/** "mechanical" or "electrical" from the operator's "which tech is needed" note; null when it isn't one. */
async function workTypeOf(alert: { id: string; companyId: string; department: { name: string } }) {
  if (!/maint/i.test(alert.department.name)) return null;
  const note = await prisma.communicationMessage.findFirst({
    where: { companyId: alert.companyId, alertId: alert.id, clientMessageId: `need:${alert.id}`, deletedAt: null },
    select: { body: true }
  });
  const text = note?.body ?? "";
  if (/electric/i.test(text)) return "electrical";
  if (/mechanic/i.test(text)) return "mechanical";
  return null;
}

/* ---------- Their catalog: machines, sections, failure types ---------- */

/** A section as one row per machine: the id to send when closing, and the failure types (their order types) it is for. */
type CatalogSection = { machineId: number; id: number; name: string; orderTypes: string[] };
type Catalog = {
  machines: Array<{ id: number; name: string }>;
  sections: CatalogSection[];
  failureTypes: Array<{ value: string; name: string }>;
};

/** "INSTALLATION_MODIFICATION" -> "Installation / Modification" */
function orderTypeName(value: string) {
  return value.split("_").filter(Boolean).map((word) => word.charAt(0) + word.slice(1).toLowerCase()).join(" / ");
}

/** Their reply: orderTypes ["CORRECTIVE", ...] and sections grouped by name, each with
 *  machineTypes[{ orderTypes, references[{ sectionId, machineIds }] }]. */
function readCatalog(reply: Json): Catalog {
  const failureTypes = (Array.isArray(reply.orderTypes) ? reply.orderTypes : [])
    .map((item: any) => (typeof item === "string" ? { value: item, name: orderTypeName(item) } : { value: String(item?.value ?? item?.code ?? ""), name: String(item?.name ?? orderTypeName(String(item?.value ?? item?.code ?? ""))) }))
    .filter((item: { value: string }) => item.value);
  const sections: CatalogSection[] = [];
  for (const section of Array.isArray(reply.sections) ? reply.sections : []) {
    for (const type of Array.isArray(section?.machineTypes) ? section.machineTypes : []) {
      const orderTypes = (Array.isArray(type?.orderTypes) ? type.orderTypes : []).map(String);
      for (const reference of Array.isArray(type?.references) ? type.references : []) {
        const id = Number(reference?.sectionId);
        if (!Number.isFinite(id)) continue;
        for (const machineId of Array.isArray(reference?.machineIds) ? reference.machineIds : []) {
          sections.push({ machineId: Number(machineId), id, name: String(section.name ?? ""), orderTypes });
        }
      }
    }
  }
  return { machines: Array.isArray(reply.machines) ? reply.machines : [], sections, failureTypes };
}
let catalogCache: { at: number; data: Catalog } | null = null;
let catalogFailedAt = 0;

/** Read from their app (a read only request). Kept for 10 minutes; after a failure the last good copy is used. */
async function getCatalog(): Promise<Catalog | null> {
  const url = env("WORKORDER_CATALOG_URL");
  if (!url) return null;
  if (catalogCache && Date.now() - catalogCache.at < 10 * 60_000) return catalogCache.data;
  if (Date.now() - catalogFailedAt < 30_000) return catalogCache?.data ?? null; // don't hammer a server that is down
  try {
    const response = await fetch(url, { headers: headers("CATALOG"), signal: AbortSignal.timeout(8_000) });
    if (!response.ok) throw new Error(`${response.status}`);
    const reply = (await response.json()) as Json;
    const data = readCatalog(reply);
    if (!data.machines.length) throw new Error("the reply had no machines");
    catalogCache = { at: Date.now(), data };
    return data;
  } catch (error: any) {
    catalogFailedAt = Date.now();
    console.warn(`ProcessGuard work order: could not read the catalog (${error?.message ?? error})${catalogCache ? ", using the last copy" : ""}.`);
    return catalogCache?.data ?? null;
  }
}

/** "Mechanical" or "Electrical" for a Maintenance call (for the Teams messages); null when it isn't one or none was chosen. */
export async function callTypeLabel(alert: { id: string; companyId: string; department: { name: string } }) {
  const type = await workTypeOf(alert);
  return type === "electrical" ? "Electrical" : type === "mechanical" ? "Mechanical" : null;
}

/** Their machine number: from their catalog by machine name (or code); WORKORDER_MACHINE_IDS {"Press 4":123} and the machine's own external id are the fallback. */
async function machineNumber(machine: { name: string; code: string; radiusMachineId: string | null }) {
  const catalog = await getCatalog();
  const found = catalog?.machines.find((item) => norm(item.name) === norm(machine.name)) ?? catalog?.machines.find((item) => norm(item.name) === norm(machine.code));
  if (found && Number.isFinite(Number(found.id))) return Number(found.id);
  let map: Json = {};
  try { map = JSON.parse(env("WORKORDER_MACHINE_IDS") || "{}"); } catch { /* ignore */ }
  const value = map[machine.name] ?? map[machine.code] ?? machine.radiusMachineId;
  const number = Number(value);
  return value !== undefined && value !== null && value !== "" && Number.isFinite(number) ? number : null;
}

/* ---------- What the technician picks when closing ---------- */

export type WorkOrderOptions = {
  enabled: boolean;
  /** orderTypes: the failure types this section can be chosen with */
  sections: Array<{ id: number; name: string; orderTypes: string[] }>;
  failureTypes: Array<{ value: string; name: string }>;
};

/** The Failure type and Section choices for closing this call (the sections depend on the failure type). enabled=false when it is not a work-order call, or their catalog can't be read. */
export async function workOrderOptions(alertId: string): Promise<WorkOrderOptions> {
  const off: WorkOrderOptions = { enabled: false, sections: [], failureTypes: [] };
  if (!enabled() || !env("WORKORDER_CATALOG_URL")) return off;
  const alert = await loadAlert(alertId);
  if (!alert || !(await workTypeOf(alert))) return off;
  const catalog = await getCatalog();
  const machineId = catalog ? await machineNumber(alert.machine) : null;
  if (!catalog || machineId === null) return off;
  const sections = new Map<number, { id: number; name: string; orderTypes: string[] }>();
  for (const item of catalog.sections.filter((row) => row.machineId === machineId)) {
    const known = sections.get(item.id);
    if (known) known.orderTypes = [...new Set([...known.orderTypes, ...item.orderTypes])];
    else sections.set(item.id, { id: item.id, name: item.name, orderTypes: [...item.orderTypes] });
  }
  const list = [...sections.values()];
  // Only the failure types that have a section on this machine
  const failureTypes = catalog.failureTypes.filter((type) => list.some((section) => section.orderTypes.includes(type.value)));
  if (!list.length || !failureTypes.length) return off;
  return { enabled: true, sections: list, failureTypes };
}

export type WorkOrderAnswers = { sectionId: number; sectionName: string; failureReason: string; failureName: string };

/** Closing a work-order call needs both choices, and they must be real options for that machine. Not a work-order call: nothing to check. */
export async function checkWorkOrderAnswers(alertId: string, section: unknown, failureReason: unknown): Promise<{ ok: true; answers: WorkOrderAnswers | null } | { ok: false; error: string }> {
  const options = await workOrderOptions(alertId);
  if (!options.enabled) return { ok: true, answers: null };
  const chosenFailure = options.failureTypes.find((item) => item.value === failureReason);
  const chosenSection = options.sections.find((item) => String(item.id) === String(section));
  if (!chosenSection || !chosenFailure) return { ok: false, error: "Choose the failure type and the section before closing." };
  if (!chosenSection.orderTypes.includes(chosenFailure.value)) return { ok: false, error: `${chosenSection.name} isn't a section for ${chosenFailure.name}. Choose the section again.` };
  return { ok: true, answers: { sectionId: chosenSection.id, sectionName: chosenSection.name, failureReason: chosenFailure.value, failureName: chosenFailure.name } };
}

export async function saveWorkOrderAnswers(alertId: string, answers: WorkOrderAnswers) {
  await prisma.andonAlert.update({
    where: { id: alertId },
    data: { woSectionId: answers.sectionId, woSectionName: answers.sectionName, woFailureReason: answers.failureReason, woFailureName: answers.failureName }
  });
}

/** The account that accepted: the same person the Reports page shows as responder.
 *  (responderNameText is overwritten by whoever presses resolve, often a shared station login.) */
async function accepterName(alert: { id: string; responderNameText: string | null; acknowledgedByUser: { displayName: string } | null }) {
  if (alert.acknowledgedByUser?.displayName) return alert.acknowledgedByUser.displayName;
  const event = await prisma.alertEvent.findFirst({ where: { alertId: alert.id, eventType: "ACKNOWLEDGED" }, orderBy: { createdAt: "asc" }, select: { actorNameText: true } });
  return event?.actorNameText || alert.responderNameText || "";
}

/** The technician who accepted this call (for the Teams "<name>'s comment" line). Empty when unknown. */
export async function acceptedByName(alertId: string) {
  const alert = await prisma.andonAlert.findUnique({ where: { id: alertId }, select: { id: true, responderNameText: true, acknowledgedByUser: { select: { displayName: true } } } });
  return alert ? accepterName(alert) : "";
}

/* ---------- Pending work orders (so a quick resolve waits for the folio) ---------- */

const opening = new Map<string, Promise<string | null>>();
/** Dry run saves nothing on the call, so remember which calls were already "opened". */
const openedInDryRun = new Set<string>();

function start(alertId: string, atCreation?: "mechanical" | "electrical") {
  const job = open(alertId, atCreation).catch((error) => {
    console.warn("ProcessGuard work order:", error?.message ?? error);
    return null;
  });
  opening.set(alertId, job);
  void job.finally(() => opening.delete(alertId));
}

/**
 * A Maintenance call was made. With the connection on and Mechanical or Electrical chosen, open the work order now.
 * With it off, mark the call so it never gets an order, even if the switch is turned on later. Never throws.
 */
export function workOrderCallMade(alertId: string, workType: "mechanical" | "electrical" | null) {
  if (!enabled()) {
    console.log("ProcessGuard work order: skipped, WORKORDER_CREATE_URL is not set (or the service was not restarted after setting it).");
    return;
  }
  setImmediate(() => {
    (async () => {
      const alert = await prisma.andonAlert.findUnique({ where: { id: alertId }, select: { companyId: true } });
      if (!alert) return;
      if (!(await workOrdersOn(alert.companyId))) {
        await prisma.andonAlert.update({ where: { id: alertId }, data: { woSkipped: true } });
        console.log("ProcessGuard work order: no work order for this call: the connection is turned off in Admin.");
        return;
      }
      if (workType) start(alertId, workType);
    })().catch((error) => console.warn("ProcessGuard work order:", error?.message ?? error));
  });
}

/** The call was accepted. The order is normally open already; if opening it at creation failed, open it now. Never throws. */
export function workOrderAccepted(alertId: string) {
  if (!enabled()) return;
  setImmediate(() => {
    (async () => {
      if (opening.has(alertId) || openedInDryRun.has(alertId)) return; // opened when the call was made
      const alert = await prisma.andonAlert.findUnique({ where: { id: alertId }, select: { companyId: true, woSkipped: true, externalRef: true } });
      if (!alert || alert.woSkipped || alert.externalRef) return; // made while the connection was off, or already open
      if (!(await workOrdersOn(alert.companyId))) return; // off: nothing is opened
      start(alertId);
    })().catch((error) => console.warn("ProcessGuard work order:", error?.message ?? error));
  });
}

async function open(alertId: string, atCreation?: "mechanical" | "electrical"): Promise<string | null> {
  const alert = await loadAlert(alertId);
  if (!alert) return null;
  if (alert.externalRef) return alert.externalRef; // already open in their app
  if (dryRun() && openedInDryRun.has(alertId)) return "DRY-RUN";
  if (!atCreation && !alert.acknowledgedAt) return null;
  const workType = atCreation ?? (await workTypeOf(alert));
  if (!workType) {
    console.log(`ProcessGuard work order: skipped ${alert.machine.name} (${alert.department.name}): not a Maintenance call with Mechanical or Electrical chosen.`);
    return null;
  }
  const machineId = await machineNumber(alert.machine);
  if (machineId === null) {
    console.warn(`ProcessGuard work order: no machine number for ${alert.machine.name} (${alert.machine.code}): it is not in their catalog and not in WORKORDER_MACHINE_IDS. Skipped.`);
    return null;
  }
  // At creation nobody has accepted yet, so there is no worker; the worker goes in with the close request.
  const name = atCreation ? "" : await accepterName(alert);
  const tech = name ? await findTech(name, workType) : null;
  if (atCreation) {
    console.log(`ProcessGuard work order: opening one for ${alert.machine.name} (${workType}) as the call is made${dryRun() ? " (dry run)" : ""}.`);
  } else {
    console.log(`ProcessGuard work order: ${alert.machine.name} accepted by "${name}"${tech ? ` (technician ${tech.userId}, ${tech.categoryCode})` : ""}${dryRun() ? " (dry run)" : ""}; opening it now.`);
    if (!tech) console.warn(`ProcessGuard work order: technician "${name}" was not found in the technician list: the work order is opened without a worker.`);
  }
  let reply: Json;
  try {
    reply = await call("open", "CREATE", "POST", env("WORKORDER_CREATE_URL"), {
      data: {
        workType,
        Created_at: stamp(alert.createdAt),
        machineId,
        Start_time: stamp(atCreation ? alert.createdAt : alert.acknowledgedAt ?? alert.createdAt),
        ...(tech ? { workers: [{ userId: tech.userId, categoryCode: tech.categoryCode }] } : {})
      }
    });
  } catch (error: any) {
    // Say who was sent, so a rejected worker can be checked by hand
    throw new Error(`${error?.message ?? error} [sent ${alert.machine.name} (${machineId}), ${workType}, worker: ${tech ? `${name}, userId ${tech.userId}, ${tech.categoryCode}` : "none"}]`);
  }
  const folio: string | null = reply.workOrder?.folio ?? (reply.__dryRun ? "DRY-RUN" : null);
  if (!folio) throw new Error(`open: the reply had no workOrder.folio (${JSON.stringify(reply).slice(0, 200)})`);
  if (reply.__dryRun) {
    openedInDryRun.add(alertId);
  } else {
    await prisma.andonAlert.update({ where: { id: alertId }, data: { externalRef: folio } });
    console.log(`ProcessGuard work order: opened ${folio} for ${alert.machine.name} (${workType})${tech ? `, assigned to ${name}` : ""}.`);
  }
  return folio;
}

/* ---------- Technicians ---------- */

/** Find the technician by name: { userId, categoryCode }. WORKORDER_TECH_URL may hold {name}, else the whole list is read. */
async function findTech(name: string, workType: string): Promise<{ userId: number | string; categoryCode: string } | null> {
  let url = env("WORKORDER_TECH_URL");
  if (!url) return null;
  url = url.replace("{name}", encodeURIComponent(name));
  const reply = await call("technician lookup", "TECH", "GET", url);
  const list: Json[] = Array.isArray(reply) ? reply : [reply.data, reply.users, reply.technicians, reply.items, reply.results].find(Array.isArray) ?? (reply.data ? [reply.data] : [reply]);
  const nameOf = (item: Json) => item.name ?? item.fullName ?? item.displayName ?? item.userName ?? item.username ?? [item.firstName, item.lastName].filter(Boolean).join(" ");
  // Their id and category exactly as listed. A person listed under both categories (mechanic and electrical) is sent
  // under the one that matches this call: a mechanic on an electrical order is not accepted. Otherwise the first row.
  const rows = list.filter((item) => norm(nameOf(item)) === norm(name));
  const codeOf = (item: Json) => String(item.categoryCode ?? item.category?.code ?? item.category ?? "").toUpperCase();
  const wanted = workType === "electrical" ? "ELECTRICAL" : "MECHANIC";
  const hit = rows.find((item) => codeOf(item) === wanted) ?? rows[0] ?? (list.length === 1 ? list[0] : undefined);
  const userId = hit?.userId ?? hit?.id;
  const categoryCode = hit?.categoryCode ?? hit?.category?.code ?? hit?.category;
  return hit && userId !== undefined && categoryCode ? { userId, categoryCode: String(categoryCode) } : null;
}

/* ---------- Resolved ---------- */

/** The call was resolved: close the work order. Returns at once; never throws. */
export function workOrderResolved(alertId: string, comment: string | null) {
  if (!enabled()) return;
  setImmediate(() => {
    close(alertId, comment).catch((error) => console.warn("ProcessGuard work order:", error?.message ?? error));
  });
}

async function close(alertId: string, comment: string | null) {
  // Accepted a moment ago: the folio may still be on its way back
  const alert = await loadAlert(alertId);
  if (!alert) return;
  if (alert.woSkipped) {
    console.log(`ProcessGuard work order: nothing to close for ${alert.machine.name}: it was made while the connection was turned off.`);
    return;
  }
  if (!(await workOrdersOn(alert.companyId))) {
    console.log(`ProcessGuard work order: not closed for ${alert.machine.name}: the connection is turned off in Admin.`);
    return;
  }
  let folio = (await opening.get(alertId)) ?? alert.externalRef;
  if (!folio && dryRun() && (await workTypeOf(alert))) folio = "DRY-RUN"; // nothing is saved in a dry run
  if (!folio) {
    console.log(`ProcessGuard work order: nothing to close for ${alert.machine.name}: no work order was opened for this call.`);
    return;
  }
  const closeUrl = env("WORKORDER_CLOSE_URL");
  if (!closeUrl) {
    console.warn(`ProcessGuard work order: ${folio} was not closed: WORKORDER_CLOSE_URL is not set.`);
    return;
  }
  if (alert.woSectionId === null || !alert.woFailureReason) {
    console.warn(`ProcessGuard work order: ${folio} was not closed: no section / failure type was chosen for this call.`);
    return;
  }
  // The technician who accepted (same worker as when the order was opened)
  const name = await accepterName(alert);
  const workType = (await workTypeOf(alert)) ?? "mechanical";
  const tech = name ? await findTech(name, workType) : null;
  if (!tech) {
    console.warn(`ProcessGuard work order: technician "${name}" was not found in the technician list, so ${folio} was not closed.`);
    return;
  }
  // finishedAt: when the technician filled it in (the moment they pressed "Issue fixed, close call")
  const finishedAt = stamp(alert.resolvedAt ?? new Date());
  try {
    await call("close", "CLOSE", "POST", closeUrl, {
      data: {
        orderType: alert.woFailureReason,
        folio,
        workers: [{ userId: tech.userId, categoryCode: tech.categoryCode, workFinishedAt: finishedAt, workPerformed: comment?.trim() || "" }],
        sectionId: alert.woSectionId,
        finishedAt
      }
    });
  } catch (error: any) {
    // Say who was sent, so a rejected worker can be checked by hand
    throw new Error(`${error?.message ?? error} [sent ${folio}: ${name}, userId ${tech.userId}, ${tech.categoryCode}, section ${alert.woSectionId}, order type ${alert.woFailureReason}]`);
  }
  if (!dryRun()) console.log(`ProcessGuard work order: closed ${folio} (${name}, section ${alert.woSectionName}, failure ${alert.woFailureName}).`);
}
