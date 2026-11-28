// One-time (one lead per person): give each person without a lead their own lead, with their history. Run with tsx or
// node on the built file, after the release is installed.
// No flag (or --dry-run) is a dry run: counts only, nothing changes. The real run needs --apply.
// Any other argument is rejected (exit 1), so a mistyped flag never writes.
import { prisma } from '../db.js';
import { SPLIT_USAGE, parseSplitArgs, splitLeads } from '../leads/split.js';

const parsed = parseSplitArgs(process.argv.slice(2));
try {
  if ('error' in parsed) {
    console.error(`${parsed.error}\n${SPLIT_USAGE}`);
    process.exitCode = 1;
  } else {
    await splitLeads(prisma, { ...parsed, log: (line) => console.log(line) });
  }
} finally {
  await prisma.$disconnect();
}
