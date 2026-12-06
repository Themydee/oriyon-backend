// DEP-06: stop tests from touching a real database.
//
// Tests that import ../src/index connect to DATABASE_URL (and lms-service
// also runs its start-up SQL). Import this file FIRST in every such test so
// it runs before anything connects. It refuses to continue unless the
// database name ends in "_test", e.g. lms_db_test.
import "dotenv/config";

let dbName = "";
try {
  dbName = decodeURIComponent(new URL(process.env.DATABASE_URL ?? "").pathname.replace(/^\//, ""));
} catch {
  dbName = "";
}

if (!dbName.endsWith("_test")) {
  // Only the database name is printed — never the URL, which holds the password.
  console.error(
    `[tests] Refusing to run: DATABASE_URL must point at a database whose name ends in "_test" ` +
      `(found "${dbName || "unset or unreadable"}").`
  );
  process.exit(1);
}
