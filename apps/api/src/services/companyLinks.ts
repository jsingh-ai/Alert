import type { Prisma } from "@prisma/client";
import { prisma } from "../db.js";

/*
 * Server links: what .env sets up once for the whole server. These are the Teams flow links
 * (POWER_AUTOMATE_*), the work-order connection (WORKORDER_*) and the external API (EXTERNAL_API_KEY).
 * They belong to the company the server was set up for.
 *
 * A company added from Admin -> Companies is marked "own links only". It never uses those links:
 *   - Teams posts only to the links its admins paste in for each department
 *   - its work-order switch can't be turned on
 *   - the external API never reads it
 * Without the mark, a new company's "Maintenance" calls would land in the first company's Teams
 * channel and maintenance app. Companies that existed before this change have no mark, so they keep
 * working exactly as they did.
 */

export const OWN_LINKS_ONLY_KEY = "own_links_only";

const cache = new Map<string, { at: number; serverLinks: boolean }>();

/** Whether this company may use the server's .env links. Rechecked every 10 seconds. */
export async function usesServerLinks(companyId: string) {
  const hit = cache.get(companyId);
  if (hit && Date.now() - hit.at < 10_000) return hit.serverLinks;
  const row = await prisma.companyPreference.findUnique({ where: { companyId_key: { companyId, key: OWN_LINKS_ONLY_KEY } } });
  const serverLinks = row?.value !== true;
  cache.set(companyId, { at: Date.now(), serverLinks });
  return serverLinks;
}

/** Marks a company being added as "own links only". Runs in the same transaction that creates it. */
export async function markOwnLinksOnly(tx: Prisma.TransactionClient, companyId: string) {
  await tx.companyPreference.create({ data: { companyId, key: OWN_LINKS_ONLY_KEY, value: true } });
  cache.set(companyId, { at: Date.now(), serverLinks: false });
}

/** Ids of the active companies that use the server links, as the external API needs them. */
export async function serverLinkCompanyIds() {
  const companies = await prisma.company.findMany({
    where: { active: true },
    select: { id: true, companyPreferences: { where: { key: OWN_LINKS_ONLY_KEY }, select: { value: true } } },
    orderBy: { createdAt: "asc" }
  });
  return companies.filter((company) => company.companyPreferences[0]?.value !== true).map((company) => company.id);
}
