import { DatabaseSync as SQLiteDatabase } from 'node:sqlite';
import {
  LogGranularity,
  LogSummaryBucket,
  Result,
  ok,
  err,
  createAppError,
  withTransaction,
} from '@pm2-webui/shared';

export interface AgentLogsRepoDeps {
  readonly db: SQLiteDatabase;
}

export interface StoredLogSegment {
  readonly id?: number;
  readonly processName: string;
  readonly stream: 'stdout' | 'stderr';
  readonly startTimestamp: number;
  readonly endTimestamp: number;
  readonly lineCount: number;
  readonly byteOffset: number;
  readonly compressedFilePath?: string;
}

export interface StoredLogSummary extends LogSummaryBucket {
  readonly processName: string;
}

export interface AgentLogsRepo {
  readonly insertSummary: (summary: StoredLogSummary) => Result<void>;
  readonly insertSummariesBatch: (summaries: readonly StoredLogSummary[]) => Result<void>;
  readonly querySummaries: (
    processName: string,
    granularity: LogGranularity,
    from: number,
    to: number,
  ) => Result<readonly LogSummaryBucket[]>;
  readonly purgeOlderThan: (
    timestamp: number,
  ) => Result<{ summariesPurged: number; segmentsPurged: number }>;
}

export const createAgentLogsRepo = (deps: AgentLogsRepoDeps): AgentLogsRepo => {
  const { db } = deps;

  const insertSummaryStmt = db.prepare(`
    INSERT INTO log_summaries (process_name, granularity, bucket_timestamp, line_count, error_count, warn_count, sample_text)
    VALUES (?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(process_name, granularity, bucket_timestamp) DO UPDATE SET
      line_count = log_summaries.line_count + excluded.line_count,
      error_count = log_summaries.error_count + excluded.error_count,
      warn_count = log_summaries.warn_count + excluded.warn_count,
      sample_text = COALESCE(log_summaries.sample_text, excluded.sample_text)
  `);

  const querySummariesStmt = db.prepare(`
    SELECT bucket_timestamp as bucketTimestamp, granularity, line_count as lineCount,
           error_count as errorCount, warn_count as warnCount, sample_text as sampleText
    FROM log_summaries
    WHERE process_name = ? AND granularity = ? AND bucket_timestamp >= ? AND bucket_timestamp <= ?
    ORDER BY bucket_timestamp ASC
  `);

  const purgeSummariesStmt = db.prepare('DELETE FROM log_summaries WHERE bucket_timestamp < ?');
  const purgeSegmentsStmt = db.prepare('DELETE FROM log_segments WHERE end_timestamp < ?');

  const insertSummary = (summary: StoredLogSummary): Result<void> => {
    try {
      insertSummaryStmt.run(
        summary.processName,
        summary.granularity,
        summary.bucketTimestamp,
        summary.lineCount,
        summary.errorCount,
        summary.warnCount,
        summary.sampleText ?? null,
      );
      return ok(undefined);
    } catch (error) {
      return err(
        createAppError('INTERNAL_ERROR', 'Failed to insert log summary', undefined, error),
      );
    }
  };

  const querySummaries = (
    processName: string,
    granularity: LogGranularity,
    from: number,
    to: number,
  ): Result<readonly LogSummaryBucket[]> => {
    try {
      const rows = querySummariesStmt.all(processName, granularity, from, to) as unknown as LogSummaryBucket[];
      return ok(rows);
    } catch (error) {
      return err(
        createAppError('INTERNAL_ERROR', 'Failed to query log summaries', undefined, error),
      );
    }
  };

  const purgeOlderThan = (
    timestamp: number,
  ): Result<{ summariesPurged: number; segmentsPurged: number }> => {
    try {
      const summariesInfo = purgeSummariesStmt.run(timestamp);
      const segmentsInfo = purgeSegmentsStmt.run(timestamp);
      return ok({
        summariesPurged: Number(summariesInfo.changes),
        segmentsPurged: Number(segmentsInfo.changes),
      });
    } catch (error) {
      return err(createAppError('INTERNAL_ERROR', 'Failed to purge logs', undefined, error));
    }
  };

  const insertSummariesBatch = (summaries: readonly StoredLogSummary[]): Result<void> => {
    try {
      withTransaction(db, () => {
        for (const s of summaries) {
          insertSummaryStmt.run(
            s.processName,
            s.granularity,
            s.bucketTimestamp,
            s.lineCount,
            s.errorCount,
            s.warnCount,
            s.sampleText ?? null,
          );
        }
      });
      return ok(undefined);
    } catch (error) {
      return err(
        createAppError('INTERNAL_ERROR', 'Failed to batch insert log summaries', undefined, error),
      );
    }
  };

  return {
    insertSummary,
    insertSummariesBatch,
    querySummaries,
    purgeOlderThan,
  };
};
