import { type AnyColumn, type SQL, sql } from "drizzle-orm";

/**
 * A UTC `timestamp` column in local time. Throws a RangeError for a time zone
 * that `Intl` doesn't know.
 *
 * The zone goes into the SQL as a literal, so every use of the expression in a
 * query has the same text: with a parameter, Postgres wouldn't recognize the
 * expression in GROUP BY as the one in the select list. The check is what makes
 * the literal safe.
 */
export function localTime(column: AnyColumn, timeZone: string): SQL {
  new Intl.DateTimeFormat("en-CA", { timeZone });
  return sql`${column} AT TIME ZONE 'UTC' AT TIME ZONE ${sql.raw(`'${timeZone}'`)}`;
}
