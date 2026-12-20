/**
 * Schema generation, kept in `PRAGMA user_version` (worker-auto-upgrade-design
 * §6.3). Bump it with every migration an older build cannot run on (a table
 * rebuild, a dropped or repurposed column, changed semantics of existing
 * data); additive changes older builds tolerate need no bump. A build refuses
 * a database of a higher generation instead of running on a schema it does
 * not know.
 *
 *   1 — baseline: every migration up to the introduction of the generation.
 */
export const SCHEMA_GENERATION = 1;

/** Exit code of a worker that refused a database from a newer build. */
export const EXIT_DATABASE_TOO_NEW = 65; // EX_DATAERR

export class DatabaseTooNewError extends Error {
  readonly exitCode = EXIT_DATABASE_TOO_NEW;
  constructor(
    readonly dbPath: string,
    readonly generation: number,
    readonly supported: number,
  ) {
    super(
      `The database ${dbPath} comes from a newer version of vibedeckx (schema generation ${generation}; ` +
        `this build knows up to ${supported}). Upgrade vibedeckx (for a worker: \`vibedeckx connect upgrade\`); ` +
        "running an older build on it is not supported.",
    );
    this.name = "DatabaseTooNewError";
  }
}
