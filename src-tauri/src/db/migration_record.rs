//! Whether a migration that `PostgreSQL` has on record as applied was.
//!
//! A start goes by the table `_sqlx_migrations` for which migrations there
//! are to apply. Until the row-level security setup left that table to its
//! owner, every regular role could write to it, and could add the row of a
//! migration that a later release brings. Such a row cannot be told from one
//! the app wrote, and the migration would be taken for applied when its
//! release comes, with nothing of it in the database.
//!
//! What can be told is whether the migration did anything. The migrations
//! are shared with `SQLite`, so this build finds out what each of them makes
//! by applying them to an empty database in memory, and looks for that in
//! the shared one. Nothing has to be kept in step with them by hand.
//!
//! It is found by name, whoever made it. A role that may create tables where
//! the app has its own could make one of the name that a later release
//! brings; the migration then counts as applied, as `CREATE TABLE IF NOT
//! EXISTS` would pass it over. Holding a table to the owner of the others
//! would lock every user out of a database whose tables have come to belong
//! to more than one role, so it is not done.

use std::collections::{HashMap, HashSet};

use sqlx::migrate::Migrator;
use sqlx::{Connection, PgPool, SqliteConnection};

/// A column, as its table's name and its own, in the lower case that
/// `PostgreSQL` gives a name that is not quoted.
type Column = (String, String);

/// Which of the columns `$1` (tables) and `$2` (columns, in the same order)
/// the database has. A table is the one the app's own statements would find
/// by its name. The comparisons are ones `pg_catalog` has for exactly their
/// types, as in the row-level security setup.
const PRESENT: &str = "SELECT made.tbl, made.col \
       FROM ROWS FROM (pg_catalog.unnest($1::text[]), pg_catalog.unnest($2::text[])) \
            AS made (tbl, col) \
       JOIN pg_catalog.pg_attribute a \
         ON a.attrelid = pg_catalog.to_regclass(made.tbl)::pg_catalog.oid \
        AND a.attname = made.col::pg_catalog.name \
      WHERE NOT a.attisdropped";

/// For each migration of `migrator`, the columns it makes, a new table's
/// included, as far as they are still there after the last one. A migration
/// with none left is not among them, as one that only makes an index.
async fn columns_made(migrator: &Migrator) -> Result<HashMap<i64, Vec<Column>>, sqlx::Error> {
    let mut conn = SqliteConnection::connect("sqlite::memory:").await?;
    let mut made_by: HashMap<Column, i64> = HashMap::new();
    for migration in migrator.iter() {
        if migration.migration_type.is_down_migration() {
            continue;
        }
        sqlx::raw_sql(migration.sql.clone())
            .execute(&mut conn)
            .await?;
        let there: HashSet<Column> = sqlx::query_as::<_, Column>(
            "SELECT lower(t.name), lower(c.name) \
             FROM sqlite_master t JOIN pragma_table_info(t.name) c \
             WHERE t.type = 'table'",
        )
        .fetch_all(&mut conn)
        .await?
        .into_iter()
        .collect();
        made_by.retain(|column, _| there.contains(column));
        for column in there {
            made_by.entry(column).or_insert(migration.version);
        }
    }
    conn.close().await?;
    let mut made: HashMap<i64, Vec<Column>> = HashMap::new();
    for (column, version) in made_by {
        made.entry(version).or_default().push(column);
    }
    Ok(made)
}

/// Columns as the two lists that [`PRESENT`] takes.
fn as_lists(columns: &[Column]) -> (Vec<String>, Vec<String>) {
    columns.iter().cloned().unzip()
}

/// The migrations of `recorded` that were never applied, lowest first, each
/// with the columns it makes: none of them is in the database. A migration
/// is applied as one transaction, so one column that is there says that it
/// was; and one that leaves no column ([`columns_made`]) is taken at its
/// record.
async fn never_applied(
    pool: &PgPool,
    migrator: &Migrator,
    recorded: &HashSet<i64>,
) -> Result<Vec<(i64, Vec<Column>)>, sqlx::Error> {
    let mut made = columns_made(migrator).await?;
    made.retain(|version, _| recorded.contains(version));
    let all: Vec<Column> = made.values().flatten().cloned().collect();
    let (tables, columns) = as_lists(&all);
    let present: HashSet<Column> = sqlx::query_as::<_, Column>(PRESENT)
        .bind(tables)
        .bind(columns)
        .fetch_all(pool)
        .await?
        .into_iter()
        .collect();
    let mut missing: Vec<(i64, Vec<Column>)> = made
        .into_iter()
        .filter(|(_, columns)| !columns.iter().any(|column| present.contains(column)))
        .collect();
    missing.sort_unstable_by_key(|(version, _)| *version);
    Ok(missing)
}

/// Whether every migration of `migrator` is applied: it is in `recorded`,
/// the versions on record as applied, and what it makes is there.
///
/// A build that is behind the database goes by this as well. Where a later
/// version has removed all that a migration of this build makes, this build
/// does not start with the database, which lacks what its statements name.
pub async fn all_applied(
    pool: &PgPool,
    migrator: &Migrator,
    recorded: &HashSet<i64>,
) -> Result<bool, sqlx::Error> {
    let on_record = migrator
        .iter()
        .filter(|m| !m.migration_type.is_down_migration())
        .all(|m| recorded.contains(&m.version));
    Ok(on_record && never_applied(pool, migrator, recorded).await?.is_empty())
}

/// Take the migrations that were never applied off the record, so that they
/// are applied now. That is the owning role's to do; any other is refused.
///
/// It is left undone where the record has a migration that `migrator` does
/// not: a later version may have removed what a migration of this build
/// makes, and this build must not bring it back. Applying migrations then
/// stops at that row, before it changes anything.
///
/// Both are asked again in the statement that deletes, so that of two starts
/// at the same moment the second does not take away what the first has just
/// applied and recorded. A start that ends between the two, or before the
/// migration is applied, leaves a record that says what is so.
pub async fn forget_never_applied(
    pool: &PgPool,
    migrator: &Migrator,
    recorded: &HashSet<i64>,
) -> Result<(), sqlx::Error> {
    let known: Vec<i64> = migrator.iter().map(|m| m.version).collect();
    if recorded.iter().any(|version| !known.contains(version)) {
        return Ok(());
    }
    for (version, made) in never_applied(pool, migrator, recorded).await? {
        tracing::warn!(
            version,
            "A migration is on record as applied, but nothing that it makes is in the database. It has to be applied, which takes a start of the role that owns the tables (ADMIN_GUIDE.md §5)"
        );
        let (tables, columns) = as_lists(&made);
        let deleted = sqlx::query(sqlx::AssertSqlSafe(format!(
            "DELETE FROM _sqlx_migrations WHERE version = $3 \
                AND NOT EXISTS ({PRESENT}) \
                AND NOT EXISTS (SELECT 1 FROM _sqlx_migrations other \
                                WHERE other.version <> ALL ($4::bigint[]))"
        )))
        .bind(tables)
        .bind(columns)
        .bind(version)
        .bind(&known)
        .execute(pool)
        .await?;
        if deleted.rows_affected() > 0 {
            tracing::warn!(
                version,
                "Took that migration off the record, to apply it now"
            );
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Every migration there is leaves a column, so every one of them is
    /// looked for. One added later that leaves none, as one that only makes
    /// an index, is taken at its record, which is then to be written down
    /// here and in `KNOWN_ISSUES.md`.
    #[tokio::test]
    async fn every_migration_makes_something_to_look_for() {
        let migrator = sqlx::migrate!();
        let made = columns_made(&migrator).await.unwrap();
        for migration in migrator.iter() {
            assert!(made.contains_key(&migration.version), "{migration:?}");
        }
        let column = |table: &str, column: &str| (table.to_string(), column.to_string());
        // A new table's columns, a column added to a table there was, and
        // each with the migration it came with.
        assert!(made[&20_260_324_000_001].contains(&column("folders", "parent_id")));
        assert!(!made[&20_260_324_000_001].contains(&column("folders", "owner")));
        assert!(made[&20_260_416_000_001].contains(&column("folders", "owner")));
        let mut last = made[&20_261_111_000_001].clone();
        last.sort_unstable();
        assert_eq!(
            last,
            [
                column("session_credentials", "owner"),
                column("session_login_sequences", "owner"),
            ]
        );
    }

    /// A column counts for the migration that made it last, and not at all
    /// once it is gone; a migration that leaves none is not there.
    #[tokio::test]
    async fn a_column_is_of_the_migration_that_made_it_last() {
        let mut migrator = sqlx::migrate!();
        migrator.migrations = [
            "CREATE TABLE Item (id TEXT, note TEXT, old TEXT)",
            "ALTER TABLE item DROP COLUMN note; ALTER TABLE item DROP COLUMN old;",
            "ALTER TABLE item ADD COLUMN Note TEXT",
            "CREATE INDEX item_note ON item (note)",
        ]
        .into_iter()
        .zip(1..)
        .map(|(sql, version)| {
            sqlx::migrate::Migration::new(
                version,
                "test".into(),
                sqlx::migrate::MigrationType::Simple,
                sqlx::SqlSafeStr::into_sql_str(sql),
                false,
            )
        })
        .collect::<Vec<_>>()
        .into();
        let column = |name: &str| vec![("item".to_string(), name.to_string())];
        assert_eq!(
            columns_made(&migrator).await.unwrap(),
            HashMap::from([(1, column("id")), (3, column("note"))])
        );
    }
}
