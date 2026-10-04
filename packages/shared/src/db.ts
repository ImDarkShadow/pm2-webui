import type { DatabaseSync, SQLInputValue } from 'node:sqlite';

export type { DatabaseSync, SQLInputValue };

export const withTransaction = <T>(db: DatabaseSync, fn: () => T): T => {
  db.exec('BEGIN');
  try {
    const result = fn();
    db.exec('COMMIT');
    return result;
  } catch (error) {
    try {
      db.exec('ROLLBACK');
    } catch {
      // Ignore rollback errors if connection already closed or not in tx
    }
    throw error;
  }
};
