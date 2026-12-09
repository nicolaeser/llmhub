import { validateSeedTarget } from "./seed-dev.mjs";
import { insertDevelopmentFixtures } from "./seed-dev-fixtures.mjs";

validateSeedTarget(process.env, process.argv.slice(2));

const { default: db } = await import("../src/lib/db/prisma.ts");
try {
  await insertDevelopmentFixtures(db);
} finally {
  try {
    await db.close();
  } finally {
    await globalThis.pool?.end();
  }
}
