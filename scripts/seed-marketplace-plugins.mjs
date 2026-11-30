import { seedMarketplacePlugins } from "../packages/db/dist/index.js";

const count = await seedMarketplacePlugins();
console.log(`marketplace plugins seeded: ${count}`);
process.exit(0);
