const { Pool, types } = require('pg');
require('dotenv').config();

// a DATE column comes back as "2026-12-20", not as a Date at midnight in the server's
// timezone, which turned into the day before in the JSON for anyone west of UTC
types.setTypeParser(1082, (value) => value);

// the connection only opens on the first query
const pool = new Pool({
  host: process.env.DB_HOST,
  port: process.env.DB_PORT,
  database: process.env.DB_NAME,
  user: process.env.DB_USER,
  password: process.env.DB_PASSWORD,
});

module.exports = pool;
