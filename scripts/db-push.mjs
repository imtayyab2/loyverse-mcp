/**
 * Applies db/schema.sql to the database in DATABASE_URL.
 *
 * Every statement is `create ... if not exists`, so running this repeatedly is
 * safe and it doubles as the migration story until there is something to
 * migrate.
 */
import { readFileSync } from "node:fs";
import { neon } from "@neondatabase/serverless";

for (const file of [".env.remote", ".env"]) {
  try {
    for (const line of readFileSync(file, "utf8").split("\n")) {
      const match = /^\s*([A-Z0-9_]+)\s*=\s*(.*)\s*$/.exec(line);
      if (match?.[1] && process.env[match[1]] === undefined) {
        process.env[match[1]] = match[2]?.replace(/^["']|["']$/g, "") ?? "";
      }
    }
  } catch {
    // No such file; environment may already carry the value.
  }
}

const url = process.env["DATABASE_URL"];
if (!url) {
  console.error("DATABASE_URL is not set. Put it in .env.remote (see .env.remote.example).");
  process.exit(1);
}

const sql = neon(url);
const statements = readFileSync("db/schema.sql", "utf8")
  .split(";")
  .map((s) => s.trim())
  .filter((s) => s.length > 0 && !s.split("\n").every((l) => l.trim().startsWith("--")));

let applied = 0;
for (const statement of statements) {
  try {
    await sql.query(statement);
    applied++;
  } catch (error) {
    console.error(`\nFailed on:\n${statement}\n`);
    throw error;
  }
}

const tables = await sql.query(
  `select table_name from information_schema.tables
   where table_schema = 'public' and table_name like 'oauth%'
   order by table_name`,
);

console.log(`Applied ${applied} statement(s).`);
console.log(`Tables present: ${tables.map((r) => r["table_name"]).join(", ")}`);
