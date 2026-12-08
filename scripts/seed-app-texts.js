// Loads the bundled app text translations (db/seed-data/app-texts.<app>.<lang>.json) for
// languages that exist. Existing translations are kept. Also part of `npm run db:seed`.
require("../src/config/env");
const { pool, withTransaction } = require("../src/config/db");
const { seedAppTexts } = require("../src/modules/apptexts/apptexts.service");

withTransaction(seedAppTexts)
  .then((n) => console.log(`app text translations added: ${n}`))
  .catch((err) => {
    console.error(err);
    process.exitCode = 1;
  })
  .finally(() => pool.end());
