/* The Leads list's order (GET /leads and "Download all leads"): one rule for the screen and the file. */
import type { Prisma } from '@prisma/client';
import type { LeadListQuery } from '@dait-crm/shared';

type Sort = LeadListQuery['sort'];
type Dir = 'asc' | 'desc';
type Page = { where: Prisma.LeadWhereInput; orderBy: Prisma.LeadOrderByWithRelationInput[]; skip: number; take: number };

/** Prisma order for a list sort; ties broken by id in the same direction. */
export function orderBy(sort: Sort, dir: Dir): Prisma.LeadOrderByWithRelationInput[] {
  const key = sort ?? 'createdAt';
  const tie: Prisma.LeadOrderByWithRelationInput = { id: dir };
  switch (key) {
    case 'contact':
      return [{ contact: { lastName: dir } }, { contact: { firstName: dir } }, tie];
    case 'assignedTo':
      return [{ assignedTo: { name: dir } }, tie];
    case 'createdBy':
      return [{ createdBy: { name: dir } }, tie];
    case 'nextFollowUp':
      return [{ nextFollowUp: { sort: dir, nulls: 'last' } }, tie];
    default:
      return [{ [key]: dir }, tie];
  }
}

/**
 * One page (`skip` / `take`) of the leads matching `where`, in the list's order, read through `find`. Sorted by Created
 * by, the leads with a creator come first by name (then id), and a lead with no creator (none recorded, or the user was
 * deleted: `created_by_id` set null) comes last in both directions, by id. Prisma cannot put a missing relation last
 * when sorting descending, so the two groups are read separately and the page is cut across them.
 */
export async function orderedLeads<T>(
  where: Prisma.LeadWhereInput, sort: Sort, dir: Dir, skip: number, take: number,
  find: (page: Page) => Promise<T[]>, count: (where: Prisma.LeadWhereInput) => Promise<number>,
): Promise<T[]> {
  if (sort !== 'createdBy') return find({ where, orderBy: orderBy(sort, dir), skip, take });
  const named: Prisma.LeadWhereInput = { AND: [where, { createdById: { not: null } }] };
  const nNamed = await count(named);
  const first = skip < nNamed ? await find({ where: named, orderBy: orderBy(sort, dir), skip, take: Math.min(take, nNamed - skip) }) : [];
  const rest = take - first.length;
  if (rest <= 0) return first;
  const second = await find({
    where: { AND: [where, { createdById: null }] }, orderBy: [{ id: dir }], skip: Math.max(0, skip - nNamed), take: rest,
  });
  return [...first, ...second];
}
