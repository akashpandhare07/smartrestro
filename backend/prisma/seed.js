import { seedSuperAdmin } from '../src/db.js';
const email = await seedSuperAdmin();
console.log(`Superadmin ready: ${email} (password from SUPERADMIN_PASSWORD env only). No demo data.`);
process.exit(0);
