import type { FastifyInstance } from "fastify";
import bcrypt from "bcryptjs";
import { config } from "../config.js";
import { prisma } from "../db.js";
import { markOwnLinksOnly, OWN_LINKS_ONLY_KEY } from "../services/companyLinks.js";

/*
 * Companies, for the master admin only (users.is_master_admin; Admin -> Companies in the app).
 *   GET   /api/platform/companies       every company, with a few counts
 *   POST  /api/platform/companies       add a company and its first admin, in one step
 *   PATCH /api/platform/companies/:id   rename it, or turn it off and on
 * There is no delete: turning a company off signs its people out and keeps its history; it can be turned back on.
 * Each company's own setup (machines, departments, users) is done by switching to it and using Admin as usual.
 */

function cleanString(value: unknown) {
  return typeof value === "string" ? value.trim() : "";
}

/** "Star Pak Inc." -> "star-pak-inc" */
function slugFrom(value: string) {
  return value.toLowerCase().normalize("NFKD").replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 48);
}

const SLUG = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;

export async function platformRoutes(app: FastifyInstance) {
  const writeOptions = {
    preHandler: app.requireMasterAdmin,
    config: { rateLimit: { max: config.rateLimit.adminWriteMax, timeWindow: config.rateLimit.timeWindow } }
  };

  app.get("/api/platform/companies", { preHandler: app.requireMasterAdmin }, async () => {
    const companies = await prisma.company.findMany({
      orderBy: { name: "asc" },
      select: {
        id: true,
        name: true,
        slug: true,
        active: true,
        createdAt: true,
        companyPreferences: { where: { key: OWN_LINKS_ONLY_KEY }, select: { value: true } },
        _count: {
          select: {
            // People who use it: the master admin's own memberships aren't counted
            memberships: { where: { active: true, user: { isMasterAdmin: false } } },
            machines: { where: { active: true } },
            departments: { where: { active: true } }
          }
        }
      }
    });
    return {
      success: true,
      data: companies.map(({ companyPreferences, _count, ...company }) => ({
        ...company,
        users: _count.memberships,
        machines: _count.machines,
        departments: _count.departments,
        // false: it uses the server's Teams links, work-order connection and external API (the company the server was set up for)
        ownLinksOnly: companyPreferences[0]?.value === true
      }))
    };
  });

  /** Everyone and the companies they're in, with their role in each (the master admin's overview). */
  app.get("/api/platform/people", { preHandler: app.requireMasterAdmin }, async () => {
    const users = await prisma.user.findMany({
      where: { isMasterAdmin: false, memberships: { some: { active: true } } },
      select: {
        id: true,
        username: true,
        displayName: true,
        active: true,
        memberships: { where: { active: true }, select: { role: true, company: { select: { id: true, name: true, active: true } } }, orderBy: { company: { name: "asc" } } }
      },
      orderBy: { displayName: "asc" }
    });
    return {
      success: true,
      data: users.map((user) => ({
        id: user.id,
        username: user.username,
        displayName: user.displayName,
        active: user.active,
        companies: user.memberships.map((membership) => ({ id: membership.company.id, name: membership.company.name, active: membership.company.active, role: membership.role }))
      }))
    };
  });

  app.post("/api/platform/companies", writeOptions, async (request, reply) => {
    const body = (request.body ?? {}) as { name?: unknown; slug?: unknown; admin?: { username?: unknown; displayName?: unknown; password?: unknown } };
    const name = cleanString(body.name);
    const slug = cleanString(body.slug).toLowerCase() || slugFrom(name);
    const username = cleanString(body.admin?.username).toLowerCase();
    const displayName = cleanString(body.admin?.displayName);
    const password = typeof body.admin?.password === "string" ? body.admin.password : "";

    if (!name) return reply.code(400).send({ success: false, error: "Company name is required." });
    if (name.length > 120) return reply.code(400).send({ success: false, error: "Company name is too long." });
    if (!SLUG.test(slug)) return reply.code(400).send({ success: false, error: "The short name can only use letters, numbers and dashes." });
    if (!username || !displayName || !password) return reply.code(400).send({ success: false, error: "The company's first admin needs a username, a name and a password." });
    if (password.length < 8) return reply.code(400).send({ success: false, error: "The admin's password must be at least 8 characters." });

    const [slugTaken, companyNames, userTaken] = await Promise.all([
      prisma.company.findUnique({ where: { slug }, select: { id: true } }),
      prisma.company.findMany({ select: { name: true } }),
      prisma.user.findUnique({ where: { username }, select: { id: true } })
    ]);
    const nameTaken = companyNames.some((company) => company.name.toLowerCase() === name.toLowerCase());
    if (slugTaken) return reply.code(409).send({ success: false, error: `The short name "${slug}" is already used by another company.` });
    if (nameTaken) return reply.code(409).send({ success: false, error: "A company with that name already exists." });
    // Usernames are shared by every company: a new admin gets a username nobody has
    if (userTaken) return reply.code(409).send({ success: false, error: `The username "${username}" is already in use. Pick another for this company's admin.` });

    const passwordHash = await bcrypt.hash(password, 10);
    try {
      const company = await prisma.$transaction(async (tx) => {
        const created = await tx.company.create({ data: { name, slug, active: true } });
        // Never falls back to the first company's Teams links, work orders or external API (companyLinks.ts)
        await markOwnLinksOnly(tx, created.id);
        await tx.user.create({
          data: { username, displayName, passwordHash, memberships: { create: { companyId: created.id, role: "ADMIN", active: true } } }
        });
        return created;
      });
      request.log.info({ companyId: company.id, slug, by: request.session.userId }, "company added");
      return { success: true, data: company };
    } catch (error: any) {
      if (error?.code === "P2002") return reply.code(409).send({ success: false, error: "That company or username was just taken. Try another." });
      throw error;
    }
  });

  app.patch("/api/platform/companies/:id", writeOptions, async (request, reply) => {
    const { id } = request.params as { id: string };
    const body = (request.body ?? {}) as { name?: unknown; active?: unknown };
    const data: { name?: string; active?: boolean } = {};
    if (body.name !== undefined) {
      const name = cleanString(body.name);
      if (!name || name.length > 120) return reply.code(400).send({ success: false, error: "Company name is required." });
      data.name = name;
    }
    if (body.active !== undefined) {
      if (typeof body.active !== "boolean") return reply.code(400).send({ success: false, error: "Active must be on or off." });
      // Turning off the company you're in would sign you out of it mid-change
      if (body.active === false && id === request.session.companyId) {
        return reply.code(400).send({ success: false, error: "You're in this company now. Switch to another company first, then turn this one off." });
      }
      data.active = body.active;
    }
    if (Object.keys(data).length === 0) return reply.code(400).send({ success: false, error: "No changes provided." });
    const existing = await prisma.company.findUnique({ where: { id }, select: { id: true } });
    if (!existing) return reply.code(404).send({ success: false, error: "Company not found." });
    if (data.name) {
      // Names are compared in JS, without case: case-insensitive queries aren't available on SQLite
      const others = await prisma.company.findMany({ where: { id: { not: id } }, select: { name: true } });
      if (others.some((company) => company.name.toLowerCase() === data.name!.toLowerCase())) return reply.code(409).send({ success: false, error: "Another company already has that name." });
    }
    const company = await prisma.company.update({ where: { id }, data });
    request.log.info({ companyId: id, change: data, by: request.session.userId }, "company changed");
    return { success: true, data: company };
  });
}
