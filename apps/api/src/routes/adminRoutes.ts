import type { FastifyInstance } from "fastify";
import { performance } from "node:perf_hooks";
import bcrypt from "bcryptjs";
import { config } from "../config.js";
import { prisma } from "../db.js";
import { flowHost, isTeamsFlowUrl, sendTeamsTest, teamsTargetFor } from "../services/powerAutomateService.js";
import { setWorkOrdersOn, workOrderStatus } from "../services/workOrders.js";
import { ACTIVE_ALERT_STATUSES } from "../services/permissions.js";
import { getQuickLoginProfiles, normalizeQuickLoginProfiles, QUICK_LOGIN_PROFILES, setQuickLoginProfiles } from "../services/quickLoginService.js";
import { DEFAULT_REMINDER_SECONDS, canMuteByUser, isQuickLoginUsername, parseReminderSeconds, reminderSettingsByUser, saveCanMute, saveReminderSeconds } from "../services/reminderSettings.js";
import { emitCompany, getRealtimeStats } from "../services/realtime.js";
import { startOfDayInTimeZone } from "../utils/time.js";

function cleanString(value: unknown) {
  return typeof value === "string" ? value.trim() : "";
}

function optionalString(value: unknown) {
  if (value === undefined) return undefined;
  const text = cleanString(value);
  return text || undefined;
}

function optionalBoolean(value: unknown) {
  if (value === undefined) return undefined;
  return typeof value === "boolean" ? value : null;
}

function optionalSortOrder(value: unknown, fallback?: number) {
  if (value === undefined || value === null || value === "") return fallback;
  const parsed = Number(value);
  if (!Number.isInteger(parsed) || parsed < 0 || parsed > 1_000_000) return null;
  return parsed;
}

function optionalPriority(value: unknown) {
  if (value === undefined) return undefined;
  return ["LOW", "NORMAL", "HIGH", "CRITICAL"].includes(String(value)) ? value : null;
}

function normalizedPriority(value: unknown) {
  const priority = optionalPriority(value);
  return priority === null ? null : priority ?? "NORMAL";
}

function optionalRole(value: unknown) {
  return ["ADMIN", "MANAGER", "OPERATOR", "RESPONDER", "VIEWER"].includes(String(value)) ? value : null;
}

/* ---------- What a user covers, by role ---------- */

type Access = { departmentIds: string[]; machineGroupIds: string[]; machineIds: string[] };

/** Read { departmentIds, machineGroupIds, machineIds } from a request; a string error when malformed. */
function parseAccess(value: unknown): Access | string {
  const body = (value ?? {}) as Record<string, unknown>;
  const read = (key: string, label: string) => {
    const list = body[key] ?? [];
    if (!Array.isArray(list)) return `${label} must be a list.`;
    const ids = list.map(cleanString);
    if (ids.some((id) => !id)) return `${label} contains an invalid id.`;
    if (new Set(ids).size !== ids.length) return `${label} lists something twice.`;
    return ids;
  };
  const departmentIds = read("departmentIds", "Departments");
  const machineGroupIds = read("machineGroupIds", "Machine groups");
  const machineIds = read("machineIds", "Machines");
  for (const result of [departmentIds, machineGroupIds, machineIds]) if (typeof result === "string") return result;
  return { departmentIds: departmentIds as string[], machineGroupIds: machineGroupIds as string[], machineIds: machineIds as string[] };
}

/**
 * The access each role takes (see permissions.ts):
 *   Operator   exactly one machine, or (a shared station) one or more machine groups
 *   Responder  at least one department; machine groups and/or machines optional (none = every machine)
 *   Manager    machine groups only (none = everything)
 *   Admin      nothing: admins see everything
 */
function accessProblem(role: string, access: Access) {
  const { departmentIds, machineGroupIds, machineIds } = access;
  switch (role) {
    case "OPERATOR":
      if (departmentIds.length) return "Operators aren't given departments.";
      if (machineIds.length === 1 && machineGroupIds.length === 0) return null;
      if (machineIds.length === 0 && machineGroupIds.length > 0) return null;
      return "Give an operator one machine (or, for a shared station, one or more machine groups).";
    case "RESPONDER":
      return departmentIds.length ? null : "Pick at least one department for a responder.";
    case "MANAGER":
      return departmentIds.length || machineIds.length ? "Managers are given machine groups only (or none, to see everything)." : null;
    case "ADMIN":
      return departmentIds.length || machineGroupIds.length || machineIds.length ? "Admins see everything; they aren't given limits." : null;
    default:
      return "Viewer is no longer used. Pick Operator, Responder, Manager or Admin.";
  }
}

/** Every id must belong to this company. */
async function accessInCompany(companyId: string, access: Access) {
  const [departments, groups, machines] = await Promise.all([
    access.departmentIds.length ? prisma.department.count({ where: { companyId, id: { in: access.departmentIds } } }) : 0,
    access.machineGroupIds.length ? prisma.machineGroup.count({ where: { companyId, id: { in: access.machineGroupIds } } }) : 0,
    access.machineIds.length ? prisma.machine.count({ where: { companyId, id: { in: access.machineIds } } }) : 0
  ]);
  if (departments !== access.departmentIds.length) return "One or more departments are invalid.";
  if (groups !== access.machineGroupIds.length) return "One or more machine groups are invalid.";
  if (machines !== access.machineIds.length) return "One or more machines are invalid.";
  return null;
}

function scopeRows(membershipId: string, access: Access) {
  return [
    ...access.departmentIds.map((scopeId) => ({ membershipId, scopeType: "DEPARTMENT" as const, scopeId })),
    ...access.machineGroupIds.map((scopeId) => ({ membershipId, scopeType: "MACHINE_GROUP" as const, scopeId })),
    ...access.machineIds.map((scopeId) => ({ membershipId, scopeType: "MACHINE" as const, scopeId }))
  ];
}

/** The webhook address is a secret: the admin page only ever sees which host it points at. */

function changed(companyId: string) {
  emitCompany(companyId, "admin.changed", { at: new Date().toISOString() });
}

async function deleteOrConflict(reply: any, action: () => Promise<any>, companyId: string) {
  try {
    const result = await action();
    changed(companyId);
    return { success: true, data: result };
  } catch (error: any) {
    if (error?.code === "P2003") {
      return reply.code(409).send({ success: false, error: "This item is still referenced by other records and cannot be deleted yet. Disable it instead, or remove the dependent records first." });
    }
    throw error;
  }
}

/**
 * The membership of a user this company's admin may manage: in this company, and not the master admin. The master
 * admin is in every company they've opened, but company admins never see, change or remove them. The master admin
 * can manage everyone.
 */
async function managedMembership(request: any, userId: string) {
  const isMaster = request.membershipContext?.user.isMasterAdmin === true;
  return prisma.membership.findFirst({
    where: { userId, companyId: request.session.companyId, ...(isMaster ? {} : { user: { isMasterAdmin: false } }) },
    select: { id: true, role: true }
  });
}

/** Admins who count toward "at least one active administrator": the master admin's own memberships don't. */
const companyAdmins = (companyId: string) => ({ companyId, active: true, role: "ADMIN" as const, user: { isMasterAdmin: false } });

/**
 * The companies this admin manages: the master admin, every active company; anyone else, each active company they
 * are an active admin of (the one they're signed in to among them). Users can be given access to these only.
 */
async function managedCompanies(request: any): Promise<Array<{ id: string; name: string }>> {
  const user = request.membershipContext?.user;
  if (!user) return [];
  if (user.isMasterAdmin) return prisma.company.findMany({ where: { active: true }, select: { id: true, name: true }, orderBy: { name: "asc" } });
  const memberships = await prisma.membership.findMany({
    where: { userId: user.id, active: true, role: "ADMIN", company: { active: true } },
    select: { company: { select: { id: true, name: true } } },
    orderBy: { company: { name: "asc" } }
  });
  return memberships.map((membership) => membership.company);
}

type OtherCompany = { companyId: string; role: "ADMIN" | "MANAGER" | "OPERATOR" | "RESPONDER" };

/**
 * The other companies a user should be in, as sent by the Users editor: [{ companyId, role }]. Only companies this
 * admin manages, never the one being edited in (its role and access come from the rest of the form). undefined: not sent.
 */
function parseOtherCompanies(value: unknown, managedIds: string[], currentCompanyId: string): OtherCompany[] | undefined | string {
  if (value === undefined) return undefined;
  if (!Array.isArray(value)) return "Companies must be a list.";
  const out: OtherCompany[] = [];
  for (const item of value) {
    const companyId = cleanString((item as any)?.companyId);
    const role = String((item as any)?.role ?? "");
    if (!companyId || companyId === currentCompanyId || !managedIds.includes(companyId)) return "One of the companies isn't one you manage.";
    if (!["ADMIN", "MANAGER", "OPERATOR", "RESPONDER"].includes(role)) return "Pick a role for each company.";
    if (out.some((entry) => entry.companyId === companyId)) return "A company is listed twice.";
    out.push({ companyId, role: role as OtherCompany["role"] });
  }
  return out;
}

function badRequest(message: string) {
  const error = new Error(message) as Error & { statusCode?: number };
  error.statusCode = 400;
  return error;
}

async function updateOwned(reply: any, delegate: any, companyId: string, id: string, data: any, include?: any) {
  const updated = await delegate.updateMany({ where: { id, companyId }, data });
  if (updated.count === 0) {
    return reply.code(404).send({ success: false, error: "Item not found." });
  }
  return delegate.findFirstOrThrow({ where: { id, companyId }, ...(include ? { include } : {}) });
}

export async function adminRoutes(app: FastifyInstance) {
  const adminWriteOptions = {
    preHandler: app.requireAdmin,
    config: { rateLimit: { max: config.rateLimit.adminWriteMax, timeWindow: config.rateLimit.timeWindow } }
  };

  app.get("/api/admin/bootstrap", { preHandler: app.requireAdmin }, async (request) => {
    const companyId = request.session.companyId;
    const [machineGroups, machines, departments, issueTypes, commandTemplates, users, quickLoginProfiles] = await Promise.all([
      prisma.machineGroup.findMany({ where: { companyId }, orderBy: [{ sortOrder: "asc" }, { name: "asc" }] }),
      prisma.machine.findMany({ where: { companyId }, include: { machineGroup: true }, orderBy: [{ sortOrder: "asc" }, { name: "asc" }] }),
      prisma.department.findMany({ where: { companyId }, orderBy: [{ sortOrder: "asc" }, { name: "asc" }] }),
      prisma.issueType.findMany({ where: { companyId }, include: { department: true }, orderBy: [{ sortOrder: "asc" }, { name: "asc" }] }),
      prisma.commandTemplate.findMany({ where: { companyId }, include: { targets: { include: { department: true, issueType: true }, orderBy: { sortOrder: "asc" } } }, orderBy: [{ sortOrder: "asc" }, { name: "asc" }] }),
      prisma.user.findMany({ where: { memberships: { some: { companyId } }, ...(request.membershipContext?.user.isMasterAdmin ? {} : { isMasterAdmin: false }) }, include: { memberships: { where: { companyId }, include: { scopes: true } } }, orderBy: { username: "asc" } }),
      getQuickLoginProfiles(companyId)
    ]);
    // Which departments have their own Teams link. Only that fact (and the host) goes to the browser, never the link.
    const teamsLinks = await prisma.departmentTeamsLink.findMany({ where: { department: { companyId } }, select: { departmentId: true, webhookUrl: true } });
    const teamsLinkOf = new Map(teamsLinks.map((link) => [link.departmentId, link.webhookUrl]));
    const reminders = await reminderSettingsByUser(companyId);
    const canMute = await canMuteByUser(companyId);
    // The other companies each person is in: only companies this admin manages are shown
    const managed = await managedCompanies(request);
    const otherIds = managed.map((company) => company.id).filter((id) => id !== companyId);
    const otherMemberships = otherIds.length && users.length
      ? await prisma.membership.findMany({ where: { userId: { in: users.map((user) => user.id) }, companyId: { in: otherIds }, active: true }, select: { userId: true, companyId: true, role: true, _count: { select: { scopes: true } } } })
      : [];
    const companyName = new Map(managed.map((company) => [company.id, company.name]));
    // People also in a company this admin doesn't manage: only the master admin may change their sign-in
    const lockedIds = request.membershipContext?.user.isMasterAdmin || !users.length
      ? new Set<string>()
      : new Set((await prisma.membership.findMany({ where: { userId: { in: users.map((user) => user.id) }, companyId: { notIn: managed.map((company) => company.id) } }, select: { userId: true } })).map((row) => row.userId));
    const scopedUsers = users.map(({ passwordHash: _hash, ...user }) => ({
      ...user,
      signInLocked: lockedIds.has(user.id),
      otherCompanies: otherMemberships
        .filter((membership) => membership.userId === user.id)
        .map((membership) => ({ companyId: membership.companyId, companyName: companyName.get(membership.companyId) ?? "", role: membership.role, hasAccess: membership._count.scopes > 0 })),
      active: user.active && Boolean(user.memberships[0]?.active),
      // Seconds between reminder notifications; the shared quick-login accounts are fixed at the default
      reminderSeconds: isQuickLoginUsername(user.username) ? DEFAULT_REMINDER_SECONDS : reminders.get(user.id) ?? DEFAULT_REMINDER_SECONDS,
      reminderFixed: isQuickLoginUsername(user.username),
      // May this person switch their own call notifications off
      canMuteNotifications: !isQuickLoginUsername(user.username) && canMute.has(user.id)
    }));
    return {
      success: true,
      data: {
        machineGroups,
        machines,
        departments: departments.map((department) => ({ ...department, teamsLinkSet: teamsLinkOf.has(department.id), teamsLinkHost: flowHost(teamsLinkOf.get(department.id) ?? "") })),
        issueTypes, commandTemplates, users: scopedUsers, quickLoginProfiles,
        // Companies this admin can give people access to (more than one: the Users editor shows its Companies list)
        managedCompanies: managed
      }
    };
  });

  app.put("/api/admin/quick-login", adminWriteOptions, async (request, reply) => {
    const body = request.body as { profiles?: unknown };
    if (!Array.isArray(body.profiles)) {
      return reply.code(400).send({ success: false, error: "Quick login profiles must be an array." });
    }
    const profiles = normalizeQuickLoginProfiles(body.profiles);
    if (profiles.length !== body.profiles.length) {
      return reply.code(400).send({ success: false, error: "One or more quick login profiles are invalid." });
    }
    await setQuickLoginProfiles(request.session.companyId, profiles);
    changed(request.session.companyId);
    return { success: true, data: { availableProfiles: QUICK_LOGIN_PROFILES, enabledProfiles: profiles } };
  });

  /* ---------- The work-order connection switch ---------- */

  app.get("/api/admin/work-orders", { preHandler: app.requireAdmin }, async (request) => {
    return { success: true, data: await workOrderStatus(request.session.companyId) };
  });

  app.put("/api/admin/work-orders", adminWriteOptions, async (request, reply) => {
    const companyId = request.session.companyId;
    const enabled = optionalBoolean((request.body as { enabled?: unknown } | undefined)?.enabled);
    if (typeof enabled !== "boolean") return reply.code(400).send({ success: false, error: "The setting must be on or off." });
    const before = await workOrderStatus(companyId);
    if (enabled && !before.serverLinks) {
      return reply.code(400).send({ success: false, error: "The work-order connection on this server belongs to another company, so it can't be turned on here." });
    }
    if (enabled && !before.canTurnOn) {
      return reply.code(400).send({ success: false, error: "The open and close addresses and keys are not set on the server yet. Add them to the server settings first." });
    }
    await setWorkOrdersOn(companyId, enabled);
    request.log.info({ companyId, enabled }, "work-order connection switched");
    return { success: true, data: await workOrderStatus(companyId) };
  });

  app.get("/api/admin/status", { preHandler: app.requireAdmin }, async (request, reply) => {
    const companyId = request.session.companyId;
    const dbStart = performance.now();
    try {
      await prisma.$queryRaw`SELECT 1`;
    } catch {
      return reply.code(503).send({ success: false, error: "Database is unavailable." });
    }
    const dbLatencyMs = Math.round(performance.now() - dbStart);
    const todayStart = startOfDayInTimeZone(new Date(), config.reportTimeZone);
    const [
      realtime,
      activeAlerts,
      alertsCreatedToday,
      alertsResolvedToday,
      machineCount,
      departmentCount,
      userCount,
      channelCount,
      messageCount
    ] = await Promise.all([
      getRealtimeStats(companyId),
      prisma.andonAlert.count({ where: { companyId, status: { in: [...ACTIVE_ALERT_STATUSES] } } }),
      prisma.andonAlert.count({ where: { companyId, createdAt: { gte: todayStart } } }),
      prisma.andonAlert.count({ where: { companyId, resolvedAt: { gte: todayStart } } }),
      prisma.machine.count({ where: { companyId } }),
      prisma.department.count({ where: { companyId } }),
      prisma.user.count({ where: { memberships: { some: { companyId } }, isMasterAdmin: false } }),
      prisma.communicationChannel.count({ where: { companyId, archivedAt: null } }),
      prisma.communicationMessage.count({ where: { companyId } })
    ]);

    const memory = process.memoryUsage();
    return {
      success: true,
      data: {
        server: {
          now: new Date().toISOString(),
          nodeEnv: config.nodeEnv,
          nodeVersion: process.version,
          uptimeSeconds: Math.floor(process.uptime()),
          reportTimeZone: config.reportTimeZone,
          memory: {
            rssBytes: memory.rss,
            heapUsedBytes: memory.heapUsed,
            heapTotalBytes: memory.heapTotal
          }
        },
        database: {
          status: "ok",
          latencyMs: dbLatencyMs
        },
        realtime,
        activity: {
          activeAlerts,
          alertsCreatedToday,
          alertsResolvedToday
        },
        storage: {
          machines: machineCount,
          departments: departmentCount,
          users: userCount,
          channels: channelCount,
          messages: messageCount
        }
      }
    };
  });

  app.post("/api/admin/machine-groups", adminWriteOptions, async (request, reply) => {
    const body = request.body as { name?: string; sortOrder?: number };
    const name = cleanString(body.name);
    const sortOrder = optionalSortOrder(body.sortOrder, 0);
    if (!name) return reply.code(400).send({ success: false, error: "Name is required." });
    if (sortOrder === null) return reply.code(400).send({ success: false, error: "Sort order must be a whole number." });
    const item = await prisma.machineGroup.create({ data: { companyId: request.session.companyId, name, sortOrder } });
    changed(request.session.companyId);
    return { success: true, data: item };
  });

  app.patch("/api/admin/machine-groups/:id", adminWriteOptions, async (request, reply) => {
    const body = request.body as { name?: string; active?: boolean; sortOrder?: number };
    const params = request.params as { id: string };
    const active = optionalBoolean(body.active);
    const sortOrder = optionalSortOrder(body.sortOrder);
    if (active === null) return reply.code(400).send({ success: false, error: "Active must be true or false." });
    if (sortOrder === null) return reply.code(400).send({ success: false, error: "Sort order must be a whole number." });
    const data = { name: optionalString(body.name), active, sortOrder };
    if (Object.values(data).every((value) => value === undefined)) return reply.code(400).send({ success: false, error: "No changes provided." });
    const item = await updateOwned(reply, prisma.machineGroup, request.session.companyId, params.id, data);
    changed(request.session.companyId);
    return { success: true, data: item };
  });

  app.delete("/api/admin/machine-groups/:id", adminWriteOptions, async (request, reply) => {
    const params = request.params as { id: string };
    return deleteOrConflict(reply, () => prisma.machineGroup.delete({ where: { id: params.id, companyId: request.session.companyId } }), request.session.companyId);
  });

  app.post("/api/admin/machines", adminWriteOptions, async (request, reply) => {
    const body = request.body as { name?: string; code?: string; machineGroupId?: string; sortOrder?: number };
    const name = cleanString(body.name);
    const code = cleanString(body.code).toUpperCase();
    const sortOrder = optionalSortOrder(body.sortOrder, 0);
    if (!name || !code || !body.machineGroupId) return reply.code(400).send({ success: false, error: "Name, code, and machine group are required." });
    if (sortOrder === null) return reply.code(400).send({ success: false, error: "Sort order must be a whole number." });
    const group = await prisma.machineGroup.findFirst({ where: { id: body.machineGroupId, companyId: request.session.companyId, active: true }, select: { id: true } });
    if (!group) return reply.code(400).send({ success: false, error: "Machine group is not valid for this company." });
    const item = await prisma.machine.create({ data: { companyId: request.session.companyId, name, code, machineGroupId: body.machineGroupId, sortOrder } });
    changed(request.session.companyId);
    return { success: true, data: item };
  });

  app.patch("/api/admin/machines/:id", adminWriteOptions, async (request, reply) => {
    const body = request.body as { name?: string; code?: string; machineGroupId?: string; active?: boolean; sortOrder?: number };
    const params = request.params as { id: string };
    if (body.machineGroupId) {
      const group = await prisma.machineGroup.findFirst({ where: { id: body.machineGroupId, companyId: request.session.companyId, active: true }, select: { id: true } });
      if (!group) return reply.code(400).send({ success: false, error: "Machine group is not valid for this company." });
    }
    const active = optionalBoolean(body.active);
    const sortOrder = optionalSortOrder(body.sortOrder);
    if (active === null) return reply.code(400).send({ success: false, error: "Active must be true or false." });
    if (sortOrder === null) return reply.code(400).send({ success: false, error: "Sort order must be a whole number." });
    const data = {
      name: optionalString(body.name),
      code: optionalString(body.code)?.toUpperCase(),
      machineGroupId: body.machineGroupId,
      active,
      sortOrder
    };
    if (Object.values(data).every((value) => value === undefined)) return reply.code(400).send({ success: false, error: "No changes provided." });
    const item = await updateOwned(reply, prisma.machine, request.session.companyId, params.id, data);
    changed(request.session.companyId);
    return { success: true, data: item };
  });

  app.delete("/api/admin/machines/:id", adminWriteOptions, async (request, reply) => {
    const params = request.params as { id: string };
    return deleteOrConflict(reply, () => prisma.machine.delete({ where: { id: params.id, companyId: request.session.companyId } }), request.session.companyId);
  });

  app.post("/api/admin/departments", adminWriteOptions, async (request, reply) => {
    const body = request.body as { name?: string; color?: string; sortOrder?: number };
    const name = cleanString(body.name);
    const sortOrder = optionalSortOrder(body.sortOrder, 0);
    if (!name) return reply.code(400).send({ success: false, error: "Name is required." });
    if (sortOrder === null) return reply.code(400).send({ success: false, error: "Sort order must be a whole number." });
    const item = await prisma.department.create({ data: { companyId: request.session.companyId, name, color: optionalString(body.color) || "#2563eb", sortOrder } });
    changed(request.session.companyId);
    return { success: true, data: item };
  });

  app.patch("/api/admin/departments/:id", adminWriteOptions, async (request, reply) => {
    const body = request.body as { name?: string; color?: string; active?: boolean; sortOrder?: number; requireResolveNote?: boolean; teamsEnabled?: boolean };
    const params = request.params as { id: string };
    const active = optionalBoolean(body.active);
    const requireResolveNote = optionalBoolean(body.requireResolveNote);
    const teamsEnabled = optionalBoolean(body.teamsEnabled);
    if (teamsEnabled === null) return reply.code(400).send({ success: false, error: "The Teams setting must be on or off." });
    const sortOrder = optionalSortOrder(body.sortOrder);
    if (active === null) return reply.code(400).send({ success: false, error: "Active must be true or false." });
    if (requireResolveNote === null) return reply.code(400).send({ success: false, error: "The description setting must be on or off." });
    if (sortOrder === null) return reply.code(400).send({ success: false, error: "Sort order must be a whole number." });
    const data = { name: optionalString(body.name), color: optionalString(body.color), active, sortOrder, requireResolveNote, teamsEnabled };
    if (Object.values(data).every((value) => value === undefined)) return reply.code(400).send({ success: false, error: "No changes provided." });
    const item = await updateOwned(reply, prisma.department, request.session.companyId, params.id, data);
    changed(request.session.companyId);
    return { success: true, data: item };
  });

  /* ---------- A department's Microsoft Teams link (a secret: set, replace, remove, test; never read back) ---------- */

  app.put("/api/admin/departments/:id/teams-link", adminWriteOptions, async (request, reply) => {
    const companyId = request.session.companyId;
    const { id } = request.params as { id: string };
    const url = cleanString((request.body as { webhookUrl?: unknown } | undefined)?.webhookUrl);
    if (!isTeamsFlowUrl(url)) {
      return reply.code(400).send({ success: false, error: "That isn't a Teams flow link. Paste the \"HTTP POST URL\" from the flow's trigger: it starts with https:// and is a Microsoft address." });
    }
    const department = await prisma.department.findFirst({ where: { id, companyId }, select: { id: true } });
    if (!department) return reply.code(404).send({ success: false, error: "Department not found." });
    await prisma.departmentTeamsLink.upsert({ where: { departmentId: id }, update: { webhookUrl: url }, create: { departmentId: id, webhookUrl: url } });
    changed(companyId);
    return { success: true, data: { departmentId: id, teamsLinkSet: true, teamsLinkHost: flowHost(url) } };
  });

  app.delete("/api/admin/departments/:id/teams-link", adminWriteOptions, async (request, reply) => {
    const companyId = request.session.companyId;
    const { id } = request.params as { id: string };
    await prisma.departmentTeamsLink.deleteMany({ where: { departmentId: id, department: { companyId } } });
    changed(companyId);
    return { success: true };
  });

  app.post("/api/admin/departments/:id/teams-test", adminWriteOptions, async (request, reply) => {
    const companyId = request.session.companyId;
    const { id } = request.params as { id: string };
    const owned = await prisma.department.findFirst({ where: { id, companyId }, select: { id: true } });
    const target = owned ? await teamsTargetFor(id) : null;
    if (!target) return reply.code(404).send({ success: false, error: "Department not found." });
    if (!target.url) return reply.code(400).send({ success: false, error: "No link is set for this department yet. Paste the flow's link above and save it first." });
    try {
      await sendTeamsTest(target.url, target.name);
    } catch (error: any) {
      request.log.warn({ reason: error?.message }, "Teams test message failed");
      return reply.code(502).send({ success: false, error: `Teams didn't accept the test message (${error?.message ?? "no answer"}). Check the flow is turned on and that its trigger allows anyone to call it.` });
    }
    return { success: true };
  });

  app.delete("/api/admin/departments/:id", adminWriteOptions, async (request, reply) => {
    const params = request.params as { id: string };
    const companyId = request.session.companyId;
    return deleteOrConflict(reply, () => prisma.department.delete({ where: { id: params.id, companyId } }), companyId);
  });

  app.post("/api/admin/issue-types", adminWriteOptions, async (request, reply) => {
    const body = request.body as { name?: string; departmentId?: string; defaultPriority?: any; sortOrder?: number };
    const name = cleanString(body.name);
    const defaultPriority = normalizedPriority(body.defaultPriority);
    const sortOrder = optionalSortOrder(body.sortOrder, 0);
    if (!name || !body.departmentId) return reply.code(400).send({ success: false, error: "Name and department are required." });
    if (defaultPriority === null) return reply.code(400).send({ success: false, error: "Priority is not valid." });
    if (sortOrder === null) return reply.code(400).send({ success: false, error: "Sort order must be a whole number." });
    const department = await prisma.department.findFirst({ where: { id: body.departmentId, companyId: request.session.companyId, active: true }, select: { id: true } });
    if (!department) return reply.code(400).send({ success: false, error: "Department is not valid for this company." });
    const item = await prisma.issueType.create({ data: { companyId: request.session.companyId, departmentId: body.departmentId, name, defaultPriority: defaultPriority as any, sortOrder } });
    changed(request.session.companyId);
    return { success: true, data: item };
  });

  app.patch("/api/admin/issue-types/:id", adminWriteOptions, async (request, reply) => {
    const body = request.body as { name?: string; departmentId?: string; defaultPriority?: any; active?: boolean; sortOrder?: number };
    const params = request.params as { id: string };
    if (body.departmentId) {
      const department = await prisma.department.findFirst({ where: { id: body.departmentId, companyId: request.session.companyId, active: true }, select: { id: true } });
      if (!department) return reply.code(400).send({ success: false, error: "Department is not valid for this company." });
    }
    const active = optionalBoolean(body.active);
    const defaultPriority = optionalPriority(body.defaultPriority);
    const sortOrder = optionalSortOrder(body.sortOrder);
    if (active === null) return reply.code(400).send({ success: false, error: "Active must be true or false." });
    if (defaultPriority === null) return reply.code(400).send({ success: false, error: "Priority is not valid." });
    if (sortOrder === null) return reply.code(400).send({ success: false, error: "Sort order must be a whole number." });
    const data = { name: optionalString(body.name), departmentId: body.departmentId, defaultPriority, active, sortOrder };
    if (Object.values(data).every((value) => value === undefined)) return reply.code(400).send({ success: false, error: "No changes provided." });
    const item = await updateOwned(reply, prisma.issueType, request.session.companyId, params.id, data);
    changed(request.session.companyId);
    return { success: true, data: item };
  });

  app.delete("/api/admin/issue-types/:id", adminWriteOptions, async (request, reply) => {
    const params = request.params as { id: string };
    return deleteOrConflict(reply, () => prisma.issueType.delete({ where: { id: params.id, companyId: request.session.companyId } }), request.session.companyId);
  });

  app.post("/api/admin/command-templates", adminWriteOptions, async (request, reply) => {
    const body = request.body as { name?: string; buttonLabel?: string; color?: string; targets?: Array<{ departmentId: string; issueTypeId: string; targetMessage?: string; priority?: any }> };
    const name = cleanString(body.name);
    if (!name || !Array.isArray(body.targets) || !body.targets.length) return reply.code(400).send({ success: false, error: "Name and at least one target are required." });
    const targetPriorities = body.targets.map((target) => normalizedPriority(target.priority));
    if (targetPriorities.some((priority) => priority === null)) {
      return reply.code(400).send({ success: false, error: "One or more command target priorities are not valid." });
    }
    const validTargets = await prisma.issueType.findMany({
      where: {
        companyId: request.session.companyId,
        active: true,
        department: { active: true },
        OR: body.targets.map((target) => ({ id: target.issueTypeId, departmentId: target.departmentId }))
      },
      select: { id: true, departmentId: true }
    });
    if (validTargets.length !== body.targets.length) {
      return reply.code(400).send({ success: false, error: "One or more command targets are not valid for this company." });
    }
    const template = await prisma.commandTemplate.create({
      data: {
        companyId: request.session.companyId,
        name,
        buttonLabel: cleanString(body.buttonLabel) || name,
        color: optionalString(body.color) || "#ef4444",
        targets: {
          create: body.targets.map((target, index) => ({
            departmentId: target.departmentId,
            issueTypeId: target.issueTypeId,
            targetMessage: target.targetMessage || null,
            priority: targetPriorities[index] as any,
            sortOrder: (index + 1) * 10
          }))
        }
      },
      include: { targets: true }
    });
    changed(request.session.companyId);
    return { success: true, data: template };
  });

  app.patch("/api/admin/command-templates/:id", adminWriteOptions, async (request, reply) => {
    const params = request.params as { id: string };
    const body = request.body as { name?: string; buttonLabel?: string; color?: string; active?: boolean; targets?: Array<{ departmentId: string; issueTypeId: string; targetMessage?: string; priority?: any }> };
    const active = optionalBoolean(body.active);
    if (active === null) return reply.code(400).send({ success: false, error: "Active must be true or false." });
    const templateData = { name: optionalString(body.name), buttonLabel: optionalString(body.buttonLabel), color: optionalString(body.color), active };
    if (!body.targets && Object.values(templateData).every((value) => value === undefined)) {
      return reply.code(400).send({ success: false, error: "No changes provided." });
    }
    let targetPriorities: Array<unknown> | null = null;
    if (body.targets) {
      if (!Array.isArray(body.targets) || !body.targets.length) {
        return reply.code(400).send({ success: false, error: "At least one target is required." });
      }
      targetPriorities = body.targets.map((target) => normalizedPriority(target.priority));
      if (targetPriorities.some((priority) => priority === null)) {
        return reply.code(400).send({ success: false, error: "One or more command target priorities are not valid." });
      }
      const validTargets = await prisma.issueType.findMany({
        where: {
          companyId: request.session.companyId,
          active: true,
          department: { active: true },
          OR: body.targets.map((target) => ({ id: target.issueTypeId, departmentId: target.departmentId }))
        },
        select: { id: true, departmentId: true }
      });
      if (validTargets.length !== body.targets.length) {
        return reply.code(400).send({ success: false, error: "One or more command targets are not valid for this company." });
      }
    }
    const item = await prisma.$transaction(async (tx) => {
      const updated = await tx.commandTemplate.updateMany({
        where: { id: params.id, companyId: request.session.companyId },
        data: templateData
      });
      if (updated.count === 0) return null;
      const template = await tx.commandTemplate.findFirstOrThrow({ where: { id: params.id, companyId: request.session.companyId } });
      if (body.targets) {
        await tx.commandTemplateTarget.deleteMany({ where: { commandTemplateId: template.id } });
        if (body.targets.length) {
          await tx.commandTemplateTarget.createMany({ data: body.targets.map((target, index) => ({ commandTemplateId: template.id, departmentId: target.departmentId, issueTypeId: target.issueTypeId, targetMessage: cleanString(target.targetMessage) || null, priority: targetPriorities![index] as any, sortOrder: (index + 1) * 10 })) });
        }
      }
      return tx.commandTemplate.findUniqueOrThrow({ where: { id: template.id }, include: { targets: true } });
    });
    if (!item) return reply.code(404).send({ success: false, error: "Item not found." });
    changed(request.session.companyId);
    return { success: true, data: item };
  });

  app.delete("/api/admin/command-templates/:id", adminWriteOptions, async (request, reply) => {
    const params = request.params as { id: string };
    return deleteOrConflict(reply, () => prisma.commandTemplate.delete({ where: { id: params.id, companyId: request.session.companyId } }), request.session.companyId);
  });

  app.post("/api/admin/users", adminWriteOptions, async (request, reply) => {
    const body = request.body as { username?: string; password?: string; displayName?: string; role?: any; access?: unknown; reminderSeconds?: unknown; canMuteNotifications?: unknown };
    const username = cleanString(body.username).toLowerCase();
    const displayName = cleanString(body.displayName);
    const role = optionalRole(body.role);
    if (!username || !body.password || !displayName || !role) return reply.code(400).send({ success: false, error: "Username, password, displayName, and valid role are required." });
    const reminderSeconds = body.reminderSeconds === undefined ? undefined : parseReminderSeconds(body.reminderSeconds);
    if (reminderSeconds === null) return reply.code(400).send({ success: false, error: "Reminder time must be one of the choices offered." });
    const canMuteNotifications = optionalBoolean(body.canMuteNotifications);
    if (canMuteNotifications === null) return reply.code(400).send({ success: false, error: "Notifications setting must be on or off." });
    if (body.password.length < 5) return reply.code(400).send({ success: false, error: "Password must be at least 5 characters." });
    // The user and what they cover are saved together, so nobody is ever left half set up
    const access = parseAccess(body.access);
    if (typeof access === "string") return reply.code(400).send({ success: false, error: access });
    const problem = accessProblem(String(role), access) ?? await accessInCompany(request.session.companyId, access);
    if (problem) return reply.code(400).send({ success: false, error: problem });
    const managedIds = (await managedCompanies(request)).map((company) => company.id);
    const others = parseOtherCompanies((request.body as { companies?: unknown }).companies, managedIds, request.session.companyId);
    if (typeof others === "string") return reply.code(400).send({ success: false, error: others });
    const passwordHash = await bcrypt.hash(body.password, 10);
    try {
      const item = await prisma.$transaction(async (tx) => {
        const user = await tx.user.create({
          data: {
            username,
            passwordHash,
            displayName,
            memberships: { create: { companyId: request.session.companyId, role: role as any } }
          },
          include: { memberships: { where: { companyId: request.session.companyId } } }
        });
        const rows = scopeRows(user.memberships[0].id, access);
        if (rows.length) await tx.membershipScope.createMany({ data: rows });
        // Their other companies: the role only; what they cover there is set in that company
        for (const other of others ?? []) await tx.membership.create({ data: { userId: user.id, companyId: other.companyId, role: other.role, active: true } });
        if (reminderSeconds !== undefined && role === "RESPONDER" && !isQuickLoginUsername(username)) await saveReminderSeconds(tx, request.session.companyId, user.id, reminderSeconds);
        if (canMuteNotifications !== undefined && role === "RESPONDER" && !isQuickLoginUsername(username)) await saveCanMute(tx, request.session.companyId, user.id, canMuteNotifications);
        const { passwordHash: _hash, ...safe } = user;
        return safe;
      });
      changed(request.session.companyId);
      for (const other of others ?? []) changed(other.companyId);
      return { success: true, data: item };
    } catch (error: any) {
      if (error?.code === "P2002") {
        return reply.code(409).send({ success: false, error: "That username is already in use." });
      }
      throw error;
    }
  });

  app.patch("/api/admin/users/:id", adminWriteOptions, async (request, reply) => {
    const params = request.params as { id: string };
    const body = request.body as { active?: boolean; username?: string; displayName?: string; password?: string; role?: any; access?: unknown; reminderSeconds?: unknown; canMuteNotifications?: unknown };
    const canMuteNotifications = optionalBoolean(body.canMuteNotifications);
    if (canMuteNotifications === null) return reply.code(400).send({ success: false, error: "Notifications setting must be on or off." });
    const active = optionalBoolean(body.active);
    if (active === null) return reply.code(400).send({ success: false, error: "Active must be true or false." });
    const reminderSeconds = body.reminderSeconds === undefined ? undefined : parseReminderSeconds(body.reminderSeconds);
    if (reminderSeconds === null) return reply.code(400).send({ success: false, error: "Reminder time must be one of the choices offered." });

    const username = body.username === undefined ? undefined : cleanString(body.username).toLowerCase();
    const displayName = body.displayName === undefined ? undefined : cleanString(body.displayName);
    const role = body.role === undefined ? undefined : optionalRole(body.role);
    const password = body.password === undefined ? undefined : String(body.password);
    if (body.username !== undefined && !username) return reply.code(400).send({ success: false, error: "Username is required." });
    if (body.displayName !== undefined && !displayName) return reply.code(400).send({ success: false, error: "Display name is required." });
    if (role === null) return reply.code(400).send({ success: false, error: "Role is invalid." });
    if (password !== undefined && password.length > 0 && password.length < 5) return reply.code(400).send({ success: false, error: "Password must be at least 5 characters." });

    const userData: any = {};
    if (username !== undefined) userData.username = username;
    if (displayName !== undefined) userData.displayName = displayName;
    if (password) userData.passwordHash = await bcrypt.hash(password, 10);

    const membershipData: any = {};
    if (active !== undefined) membershipData.active = active;
    if (role !== undefined) membershipData.role = role;

    const access = body.access === undefined ? undefined : parseAccess(body.access);
    if (typeof access === "string") return reply.code(400).send({ success: false, error: access });

    const managedIds = (await managedCompanies(request)).map((company) => company.id);
    const others = parseOtherCompanies((request.body as { companies?: unknown }).companies, managedIds, request.session.companyId);
    if (typeof others === "string") return reply.code(400).send({ success: false, error: others });

    if (Object.keys(userData).length === 0 && Object.keys(membershipData).length === 0 && !access && reminderSeconds === undefined && canMuteNotifications === undefined && others === undefined) {
      return reply.code(400).send({ success: false, error: "No changes provided." });
    }

    const allowed = await managedMembership(request, params.id);
    if (!allowed) return reply.code(404).send({ success: false, error: "User not found." });
    // Username, name and password belong to the person, not the company. For someone who is also in a company this
    // admin doesn't manage, only the master admin can change them (else one company's admin could sign in as them in
    // a company they have no say over). An admin of every company the person is in can.
    if (!request.membershipContext?.user.isMasterAdmin && (username !== undefined || displayName !== undefined || password)) {
      const current = await prisma.user.findUniqueOrThrow({ where: { id: params.id }, select: { username: true, displayName: true } });
      const changesSignIn = (username !== undefined && username !== current.username) || (displayName !== undefined && displayName !== current.displayName) || Boolean(password);
      const elsewhere = changesSignIn ? await prisma.membership.count({ where: { userId: params.id, companyId: { notIn: managedIds } } }) : 0;
      if (elsewhere) return reply.code(403).send({ success: false, error: "This person is also in a company you don't manage, so only the master admin can change their username, name or password." });
    }
    // Viewer is retired: an existing viewer keeps working until changed, but nobody becomes one
    if (role === "VIEWER" && allowed.role !== "VIEWER") return reply.code(400).send({ success: false, error: "Viewer is no longer used. Pick Operator, Responder, Manager or Admin." });
    if (access) {
      const problem = accessProblem(String(role ?? allowed.role), access) ?? await accessInCompany(request.session.companyId, access);
      if (problem) return reply.code(400).send({ success: false, error: problem });
    } else if (role !== undefined && role !== allowed.role) {
      // A new role without new access: what they have now must suit it
      const current = await prisma.membershipScope.findMany({ where: { membershipId: allowed.id }, select: { scopeType: true, scopeId: true } });
      const of = (type: string) => current.filter((scope) => scope.scopeType === type).map((scope) => scope.scopeId);
      const problem = accessProblem(String(role), { departmentIds: of("DEPARTMENT"), machineGroupIds: of("MACHINE_GROUP"), machineIds: of("MACHINE") });
      if (problem) return reply.code(400).send({ success: false, error: `${problem} Send what they cover with the new role.` });
    }
    try {
      const item = await prisma.$transaction(async (tx) => {
        const membership = await tx.membership.findUniqueOrThrow({ where: { id: allowed.id }, select: { active: true, role: true } });
        const removesAdminAccess = membership.active && membership.role === "ADMIN" && (active === false || (role !== undefined && role !== "ADMIN"));
        if (removesAdminAccess) {
          const activeAdminCount = await tx.membership.count({ where: companyAdmins(request.session.companyId) });
          if (activeAdminCount <= 1) {
            const error = new Error("At least one active administrator is required.") as Error & { statusCode?: number };
            error.statusCode = 400;
            throw error;
          }
        }
        if (Object.keys(membershipData).length) await tx.membership.update({ where: { id: allowed.id }, data: membershipData });
        if (Object.keys(userData).length) await tx.user.update({ where: { id: params.id }, data: userData });
        if (access) {
          await tx.membershipScope.deleteMany({ where: { membershipId: allowed.id } });
          const rows = scopeRows(allowed.id, access);
          if (rows.length) await tx.membershipScope.createMany({ data: rows });
        }
        if (active) await tx.user.update({ where: { id: params.id }, data: { active: true } });
        // Their other companies (only ones this admin manages): added, role changed, or taken away
        if (others !== undefined) {
          for (const otherId of managedIds.filter((id) => id !== request.session.companyId)) {
            const want = others.find((entry) => entry.companyId === otherId);
            const existing = await tx.membership.findUnique({ where: { userId_companyId: { userId: params.id, companyId: otherId } }, select: { id: true, role: true, active: true } });
            const losesAdmin = existing?.active && existing.role === "ADMIN" && (!want || want.role !== "ADMIN");
            if (losesAdmin && (await tx.membership.count({ where: companyAdmins(otherId) })) <= 1) {
              const name = (await tx.company.findUnique({ where: { id: otherId }, select: { name: true } }))?.name ?? "that company";
              throw badRequest(`${name} needs at least one active administrator.`);
            }
            if (want && !existing) {
              await tx.membership.create({ data: { userId: params.id, companyId: otherId, role: want.role, active: true } });
            } else if (want && existing && (existing.role !== want.role || !existing.active)) {
              // A new role there starts with nothing picked: what they cover is set in that company
              if (existing.role !== want.role) await tx.membershipScope.deleteMany({ where: { membershipId: existing.id } });
              await tx.membership.update({ where: { id: existing.id }, data: { role: want.role, active: true } });
            } else if (!want && existing?.active) {
              await tx.membership.update({ where: { id: existing.id }, data: { active: false } });
            }
          }
        }
        if (reminderSeconds !== undefined || canMuteNotifications !== undefined) {
          const who = await tx.user.findUniqueOrThrow({ where: { id: params.id }, select: { username: true } });
          if (!isQuickLoginUsername(who.username)) {
            if (reminderSeconds !== undefined) await saveReminderSeconds(tx, request.session.companyId, params.id, reminderSeconds);
            if (canMuteNotifications !== undefined) await saveCanMute(tx, request.session.companyId, params.id, canMuteNotifications);
          }
        }
        const user = await tx.user.findUniqueOrThrow({ where: { id: params.id }, include: { memberships: { where: { companyId: request.session.companyId }, include: { scopes: true } } } });
        const { passwordHash: _hash, ...safe } = user;
        return { ...safe, active: user.active && Boolean(user.memberships[0]?.active) };
      });
      changed(request.session.companyId);
      for (const otherId of others === undefined ? [] : managedIds.filter((id) => id !== request.session.companyId)) changed(otherId);
      return { success: true, data: item };
    } catch (error: any) {
      if (error?.code === "P2002") {
        return reply.code(409).send({ success: false, error: "That username is already in use." });
      }
      throw error;
    }
  });

  app.delete("/api/admin/users/:id", adminWriteOptions, async (request, reply) => {
    const params = request.params as { id: string };
    const allowed = await managedMembership(request, params.id);
    if (!allowed) return reply.code(404).send({ success: false, error: "User not found." });
    const item = await prisma.$transaction(async (tx) => {
      const membership = await tx.membership.findUniqueOrThrow({ where: { id: allowed.id }, select: { active: true, role: true } });
      if (membership.active && membership.role === "ADMIN") {
        const activeAdminCount = await tx.membership.count({ where: companyAdmins(request.session.companyId) });
        if (activeAdminCount <= 1) {
          const error = new Error("At least one active administrator is required.") as Error & { statusCode?: number };
          error.statusCode = 400;
          throw error;
        }
      }
      await tx.membership.update({ where: { id: allowed.id }, data: { active: false } });
      const user = await tx.user.findUniqueOrThrow({ where: { id: params.id }, include: { memberships: { where: { companyId: request.session.companyId }, include: { scopes: true } } } });
      const { passwordHash: _hash, ...safe } = user;
      return { ...safe, active: false };
    });
    changed(request.session.companyId);
    return { success: true, data: item };
  });

  app.get("/api/admin/users/:userId/scopes", { preHandler: app.requireAdmin }, async (request, reply) => {
    const params = request.params as { userId: string };
    const companyId = request.session.companyId;
    const managed = await managedMembership(request, params.userId);
    const membership = managed ? await prisma.membership.findUnique({ where: { id: managed.id }, include: { scopes: true } }) : null;
    if (!membership) return reply.code(404).send({ success: false, error: "User not found." });
    const [departments, machineGroups, machines] = await Promise.all([
      prisma.department.findMany({ where: { companyId }, orderBy: [{ sortOrder: "asc" }, { name: "asc" }] }),
      prisma.machineGroup.findMany({ where: { companyId }, orderBy: [{ sortOrder: "asc" }, { name: "asc" }] }),
      prisma.machine.findMany({ where: { companyId }, include: { machineGroup: true }, orderBy: [{ sortOrder: "asc" }, { name: "asc" }] })
    ]);
    return {
      success: true,
      data: {
        scopes: membership.scopes,
        departments,
        machineGroups,
        machines
      }
    };
  });

  app.put("/api/admin/users/:userId/scopes", adminWriteOptions, async (request, reply) => {
    const params = request.params as { userId: string };
    const companyId = request.session.companyId;
    const body = request.body as { departmentIds?: unknown; machineGroupIds?: unknown; machineIds?: unknown };
    if (!Array.isArray(body.departmentIds) || !Array.isArray(body.machineGroupIds) || !Array.isArray(body.machineIds)) {
      return reply.code(400).send({ success: false, error: "Scope selections must be arrays." });
    }
    const normalizeScopeIds = (values: unknown[], label: string) => {
      const ids: string[] = [];
      for (const value of values) {
        const id = cleanString(value);
        if (!id) {
          return { ids: [], error: `${label} contains an invalid id.` };
        }
        ids.push(id);
      }
      return { ids, error: null };
    };
    const departmentScope = normalizeScopeIds(body.departmentIds, "Department access");
    const machineGroupScope = normalizeScopeIds(body.machineGroupIds, "Machine group access");
    const machineScope = normalizeScopeIds(body.machineIds, "Machine access");
    if (departmentScope.error || machineGroupScope.error || machineScope.error) {
      return reply.code(400).send({ success: false, error: departmentScope.error ?? machineGroupScope.error ?? machineScope.error });
    }
    const departmentIds = departmentScope.ids;
    const machineGroupIds = machineGroupScope.ids;
    const machineIds = machineScope.ids;
    if (departmentIds.length !== new Set(departmentIds).size || machineGroupIds.length !== new Set(machineGroupIds).size || machineIds.length !== new Set(machineIds).size) {
      return reply.code(400).send({ success: false, error: "Duplicate scopes are not allowed." });
    }

    const membership = await managedMembership(request, params.userId);
    if (!membership) return reply.code(404).send({ success: false, error: "User not found." });
    const roleProblem = membership.role === "VIEWER" ? null : accessProblem(membership.role, { departmentIds, machineGroupIds, machineIds });
    if (roleProblem) return reply.code(400).send({ success: false, error: roleProblem });

    const [departmentCount, machineGroupCount, machineCount] = await Promise.all([
      departmentIds.length ? prisma.department.count({ where: { companyId, id: { in: departmentIds } } }) : 0,
      machineGroupIds.length ? prisma.machineGroup.count({ where: { companyId, id: { in: machineGroupIds } } }) : 0,
      machineIds.length ? prisma.machine.count({ where: { companyId, id: { in: machineIds } } }) : 0
    ]);
    if (departmentCount !== departmentIds.length) return reply.code(400).send({ success: false, error: "One or more departments are invalid." });
    if (machineGroupCount !== machineGroupIds.length) return reply.code(400).send({ success: false, error: "One or more machine groups are invalid." });
    if (machineCount !== machineIds.length) return reply.code(400).send({ success: false, error: "One or more machines are invalid." });

    const scopes = [
      ...departmentIds.map((scopeId) => ({ membershipId: membership.id, scopeType: "DEPARTMENT" as const, scopeId })),
      ...machineGroupIds.map((scopeId) => ({ membershipId: membership.id, scopeType: "MACHINE_GROUP" as const, scopeId })),
      ...machineIds.map((scopeId) => ({ membershipId: membership.id, scopeType: "MACHINE" as const, scopeId }))
    ];
    const saved = await prisma.$transaction(async (tx) => {
      await tx.membershipScope.deleteMany({ where: { membershipId: membership.id } });
      if (scopes.length) await tx.membershipScope.createMany({ data: scopes });
      return tx.membershipScope.findMany({ where: { membershipId: membership.id }, orderBy: [{ scopeType: "asc" }, { scopeId: "asc" }] });
    });
    changed(companyId);
    return { success: true, data: { scopes: saved } };
  });
}
