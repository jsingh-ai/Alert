import { config } from "../config.js";
import { prisma } from "../db.js";
import { usesServerLinks } from "./companyLinks.js";
import { acceptedByName } from "./workOrders.js";

type DepartmentWebhookKey = keyof typeof config.powerAutomateWebhookUrls;

function departmentWebhookKey(payload: unknown): DepartmentWebhookKey | null {
  if (!payload || typeof payload !== "object") return null;
  const departmentName = "departmentName" in payload
    ? String(payload.departmentName ?? "").trim().toLowerCase()
    : "";
  if (departmentName === "quality") return "quality";
  if (departmentName === "supervisor") return "supervisor";
  if (departmentName === "maintenance") return "maintenance";
  return null;
}

/** Teams flow links are Microsoft addresses only: the server never posts to an address someone made up. */
const FLOW_HOSTS = ["powerplatform.com", "logic.azure.com", "office.com", "microsoft.com"];
export function isTeamsFlowUrl(value: string) {
  try {
    const url = new URL(value);
    return url.protocol === "https:" && FLOW_HOSTS.some((host) => url.hostname === host || url.hostname.endsWith(`.${host}`));
  } catch {
    return false;
  }
}
export function flowHost(value: string) {
  try {
    return new URL(value).hostname;
  } catch {
    return "";
  }
}

/** The link .env gives a department (its own line, else the default). */
function envLinkFor(departmentName: string) {
  const key = departmentWebhookKey({ departmentName });
  return (key ? config.powerAutomateWebhookUrls[key] : "") || config.powerAutomateWebhookUrl;
}

/** Whether a department posts to Teams and where: its own link (Admin), else the one in .env. */
export async function teamsTargetFor(departmentId: string) {
  const row = await prisma.department.findUnique({
    where: { id: departmentId },
    select: { name: true, companyId: true, teamsEnabled: true, teamsLink: { select: { webhookUrl: true } } }
  });
  if (!row) return null;
  const own = row.teamsLink?.webhookUrl ?? "";
  // A company added from Admin -> Companies never falls back to the server's links: they post to the first company's Teams
  const fallback = own ? "" : (await usesServerLinks(row.companyId)) ? envLinkFor(row.name) : "";
  return { name: row.name, enabled: row.teamsEnabled, url: own || fallback, ownLink: Boolean(own) };
}

export async function triggerPowerAutomate(payload: unknown) {
  const info = (payload && typeof payload === "object" ? payload : {}) as { departmentId?: unknown; departmentName?: unknown };
  const departmentId = typeof info.departmentId === "string" ? info.departmentId : "";
  const target = departmentId ? await teamsTargetFor(departmentId) : null;

  // Teams is switched on or off per department in Admin. A payload with no known department keeps the old behaviour.
  if (target && !target.enabled) {
    console.log(`[PowerAutomate] Not sent: Teams updates are off for ${target.name}.`);
    return { status: 0, statusText: "not sent", body: "", skipped: true };
  }
  // A department that no longer exists sends nothing (its company may not use the server links)
  const webhookUrl = target ? target.url : departmentId ? "" : envLinkFor(String(info.departmentName ?? ""));
  const label = target ? `${target.name} (${target.ownLink ? "its own link" : "the server's link"})` : "default";

  if (!webhookUrl) {
    console.warn(`[PowerAutomate] Not sent: no Teams link is set for ${target?.name ?? "this department"}. Add one in Admin, or set POWER_AUTOMATE_WEBHOOK_URL.`);
    return { status: 0, statusText: "not sent", body: "", skipped: true };
  }

  console.log(`[PowerAutomate] Sending to ${label}...`);

  const response = await fetch(webhookUrl, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Accept: "application/json"
    },
    body: JSON.stringify(payload)
  });

  const responseText = await response.text();

  console.log(
    `[PowerAutomate] Response: ${response.status} ${response.statusText}`
  );

  if (responseText) {
    console.log(
      `[PowerAutomate] Response body: ${responseText}`
    );
  }

  if (!response.ok) {
    throw new Error(
      `Power Automate webhook failed: ${response.status} ${response.statusText} ${responseText}`
    );
  }

  return {
    status: response.status,
    statusText: response.statusText,
    body: responseText,
    skipped: false
  };
}

/** A test post to one department's link, so a new link can be checked from Admin. Throws with the reason. */
export async function sendTeamsTest(url: string, departmentName: string) {
  let response: Response;
  try {
    response = await fetch(url, {
      method: "POST",
      headers: { "Content-Type": "application/json", Accept: "application/json" },
      body: JSON.stringify({
        event: "TEST",
        departmentName,
        machineName: "Test",
        text: "Test Alert - this is a test message from ProcessGuard"
      }),
      redirect: "manual",
      signal: AbortSignal.timeout(10_000)
    });
  } catch (error: any) {
    const why = error?.cause?.code || error?.cause?.message || error?.message || "no answer";
    throw new Error(`couldn't reach Teams (${why})`);
  }
  if (!response.ok) {
    const detail = (await response.text().catch(() => "")).slice(0, 200);
    throw new Error(`Teams answered ${response.status} ${response.statusText}${detail ? `: ${detail}` : ""}`);
  }
}

export async function triggerAlertAcknowledged(input: {
  alertId: string;
  commandId: string | null;
  departmentId: string;
  departmentName: string;
  machineName: string;
  machineCode: string | null;
  issueName: string;
  priority: string;
  responderName: string;
  acknowledgedAt: Date;
  acknowledgeSeconds: number;
  source: "WEB";
}) {
  const machineLabel = input.machineCode
    ? `${input.machineName} (${input.machineCode})`
    : input.machineName;

  return triggerPowerAutomate({
    event: "ALERT_ACKNOWLEDGED",
    alertId: input.alertId,
    commandId: input.commandId,
    departmentId: input.departmentId,
    departmentName: input.departmentName,
    machineName: input.machineName,
    machineCode: input.machineCode,
    acknowledgedAt: input.acknowledgedAt.toISOString(),
    acknowledgeSeconds: input.acknowledgeSeconds,
    source: input.source,
    message: `${input.departmentName} alert accepted on ${machineLabel}.`,
    responderName: input.responderName,
    // Ready to post: "Press 5 Alert acknowledged by Ali Taha"
    text: `${esc(input.machineName)} Alert acknowledged by ${esc(input.responderName)}`
  });
}

/** The flow posts `text` as HTML (it has a line break in it), so what people typed is made safe first. */
const esc = (value: string) => value.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

/** " (Mechanical)" / " (Electrical)" for a Maintenance call, nothing for any other call. */
const typeSuffix = (workType?: string | null) => (workType ? ` (${esc(workType)})` : "");

/** Text for a new call: "Press 5 Alert Created (Mechanical)". */
export const createdText = (machineName: string, workType?: string | null) => `${esc(machineName)} Alert Created${typeSuffix(workType)}`;

/** A call was resolved: "Press 5 Alert Resolved", then on the next line "<technician>'s comment : <what they wrote>". */
export async function triggerAlertResolved(input: {
  alertId: string;
  commandId: string | null;
  departmentId: string;
  departmentName: string;
  machineName: string;
  machineCode: string | null;
  responderName: string | null;
  workType?: string | null;
  comment: string | null;
  resolvedAt: Date;
  source: "WEB";
}) {
  const comment = input.comment?.trim();
  // "Ali Taha's comment": the technician who accepted the call writes the comment (whoever presses resolve may be a shared login)
  const name = ((await acceptedByName(input.alertId).catch(() => "")) || input.responderName || "").trim();
  const commenter = name ? `${esc(name)}'s comment` : "technician comment";
  return triggerPowerAutomate({
    event: "ALERT_RESOLVED",
    alertId: input.alertId,
    commandId: input.commandId,
    departmentId: input.departmentId,
    departmentName: input.departmentName,
    machineName: input.machineName,
    machineCode: input.machineCode,
    responderName: input.responderName,
    workType: input.workType ?? null,
    comment: comment || null,
    resolvedAt: input.resolvedAt.toISOString(),
    source: input.source,
    message: comment || null,
    text: `${esc(input.machineName)} Alert Resolved${typeSuffix(input.workType)}${comment ? `<br>${commenter} : ${esc(comment)}` : ""}`
  });
}

/** Send the resolved update after the response, so a slow flow never delays closing a call. Never throws. */
export function sendAlertResolved(input: Parameters<typeof triggerAlertResolved>[0]) {
  setImmediate(() => {
    triggerAlertResolved(input).catch((error) => console.warn("ProcessGuard: Power Automate resolved notification failed:", error?.message ?? error));
  });
}
