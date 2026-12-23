import type { FastifyInstance } from "fastify";
import bcrypt from "bcryptjs";
import { config } from "../config.js";
import { prisma } from "../db.js";
import { homeForRole, navForRole } from "../nav.js";
import { companiesFor, membershipForCompany, signSession } from "../services/auth.js";
import { departmentWhereForContext, machineWhereForContext } from "../services/permissions.js";
import { getPublicQuickLoginProfiles, getQuickLoginProfiles, quickLoginUsernameByProfile, normalizeQuickLoginProfiles } from "../services/quickLoginService.js";

async function sessionPayload(membershipId: string) {
  const membership = await prisma.membership.findUniqueOrThrow({
    where: { id: membershipId },
    include: { user: true, company: true, scopes: true }
  });
  const departments = await prisma.department.findMany({ where: departmentWhereForContext(membership), orderBy: [{ sortOrder: "asc" }, { name: "asc" }] });
  const machines = await prisma.machine.findMany({ where: machineWhereForContext(membership), include: { machineGroup: true }, orderBy: [{ sortOrder: "asc" }, { name: "asc" }] });

  return {
    user: {
      id: membership.user.id,
      username: membership.user.username,
      displayName: membership.user.displayName,
      workId: membership.user.workId,
      email: membership.user.email,
      isMasterAdmin: membership.user.isMasterAdmin
    },
    // What the company switcher offers (only shown when there is more than one)
    companies: await companiesFor(membership.user),
    company: {
      id: membership.company.id,
      name: membership.company.name,
      slug: membership.company.slug
    },
    membership: {
      id: membership.id,
      role: membership.role,
      scopes: membership.scopes
    },
    departments,
    machines,
    nav: navForRole(membership.role as any),
    homePath: homeForRole(membership.role as any),
    demoMode: config.demoMode
  };
}

/** A per-person, per-company marker: the most recently touched one is the company they last worked in. */
const LAST_COMPANY_KEY = "last_company";

async function lastCompanyOf(userId: string, companyIds: string[]) {
  const row = await prisma.userPreference.findFirst({ where: { userId, key: LAST_COMPANY_KEY, companyId: { in: companyIds } }, orderBy: { updatedAt: "desc" }, select: { companyId: true } });
  return row?.companyId;
}

async function rememberCompany(userId: string, companyId: string) {
  // A failure here must never stop anyone signing in
  await prisma.userPreference
    .upsert({ where: { userId_companyId_key: { userId, companyId, key: LAST_COMPANY_KEY } }, create: { userId, companyId, key: LAST_COMPANY_KEY, value: Date.now() }, update: { value: Date.now() } })
    .catch(() => undefined);
}

export async function authRoutes(app: FastifyInstance) {
  const authRateLimit = { config: { rateLimit: { max: config.rateLimit.authMax, timeWindow: config.rateLimit.timeWindow } } };

  app.post("/api/auth/login", authRateLimit, async (request, reply) => {
    const body = request.body as { username?: string; password?: string; companyId?: string };
    const username = body.username?.trim().toLowerCase();
    const password = body.password ?? "";

    if (!username || !password) {
      return reply.code(400).send({ success: false, error: "Username and password are required." });
    }

    const user = await prisma.user.findUnique({
      where: { username },
      include: { memberships: { where: { active: true }, include: { company: true } } }
    });

    if (!user || !user.active || !(await bcrypt.compare(password, user.passwordHash))) {
      return reply.code(401).send({ success: false, error: "Invalid username or password." });
    }

    // The master admin can open every active company; anyone else, the companies they belong to
    const companies = await companiesFor(user);
    if (companies.length === 0) {
      return reply.code(403).send({ success: false, error: "No active company access." });
    }

    // Opens the company asked for, else the one they last worked in, else their first; they switch inside the app
    const companyId = body.companyId ?? (await lastCompanyOf(user.id, companies.map((company) => company.id))) ?? companies[0].id;
    const membership = await membershipForCompany(user, companyId);
    if (!membership) {
      return reply.code(403).send({ success: false, error: "Selected company is not available for this user." });
    }
    await rememberCompany(user.id, membership.companyId);

    const token = signSession(app, membership);
    return reply.send({ success: true, token, session: await sessionPayload(membership.id) });
  });

  /** Move to another company without signing out: a new session for it. */
  app.post("/api/auth/switch-company", { ...authRateLimit, preHandler: app.authenticate }, async (request, reply) => {
    const companyId = typeof (request.body as { companyId?: unknown } | undefined)?.companyId === "string" ? (request.body as { companyId: string }).companyId.trim() : "";
    if (!companyId) return reply.code(400).send({ success: false, error: "Pick a company." });
    const user = request.membershipContext!.user;
    const membership = await membershipForCompany(user, companyId);
    if (!membership) {
      return reply.code(403).send({ success: false, error: "That company isn't available to you." });
    }
    request.log.info({ userId: user.id, from: request.session.companyId, to: companyId }, "company switched");
    await rememberCompany(user.id, membership.companyId);
    const token = signSession(app, membership);
    return reply.send({ success: true, token, session: await sessionPayload(membership.id) });
  });

  app.get("/api/auth/quick-login", async () => {
    return { success: true, data: { enabledProfiles: await getPublicQuickLoginProfiles() } };
  });

  app.post("/api/auth/demo", authRateLimit, async (request, reply) => {
    const body = request.body as { profile?: string; role?: string };
    const requested = (body.profile ?? body.role ?? "operator").toLowerCase();
    const [profile] = normalizeQuickLoginProfiles([requested]);
    if (!profile) {
      return reply.code(403).send({ success: false, error: "Quick login is not available for this profile." });
    }
    const username = quickLoginUsernameByProfile[profile];

    const user = await prisma.user.findUnique({
      where: { username },
      include: { memberships: { where: { active: true }, include: { company: true } } }
    });
    const activeMemberships = user?.memberships.filter((item) => item.company.active) ?? [];
    let membership: (typeof activeMemberships)[number] | undefined;
    for (const item of activeMemberships) {
      if ((await getQuickLoginProfiles(item.companyId)).includes(profile)) {
        membership = item;
        break;
      }
    }
    if (!user?.active || !membership) {
      return reply.code(403).send({ success: false, error: "Quick login is disabled for this profile." });
    }

    const token = signSession(app, membership);
    return reply.send({ success: true, token, session: await sessionPayload(membership.id) });
  });

  app.get("/api/session", { preHandler: app.authenticate }, async (request) => {
    return { success: true, session: await sessionPayload(request.session.membershipId) };
  });
}
