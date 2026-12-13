/**
 * Safety checks for `npm run db:reset` (reset-db.ts), which drops a whole
 * database and seeds a demo school. reset-db.ts runs them before it drops
 * anything:
 *
 * - the operator names the database to drop: --confirm-drop=<name>, and the
 *   name must be the one the connection actually opened;
 * - it never runs with NODE_ENV=production;
 * - the seeded passwords come from the environment. There are no defaults
 *   written in the code.
 *
 * Pure functions, so the rules can be tested without a database.
 */

export const CONFIRM_DROP_FLAG = '--confirm-drop';

export const RESET_DB_USAGE = `npm run db:reset -- ${CONFIRM_DROP_FLAG}=<database name>`;

/** The seed's credentials. None of them has a default. */
export const REQUIRED_SEED_ENV = ['SUPER_ADMIN_EMAIL', 'SUPER_ADMIN_PASSWORD', 'DEFAULT_TEST_PASSWORD'] as const;

export interface ResetDbSettings {
  mongoUri: string;
  /** The database name the operator confirmed; compared with the connection's. */
  confirmDrop: string;
  superAdminEmail: string;
  superAdminPassword: string;
  superAdminName: string;
  defaultPassword: string;
}

export type ResetDbPreconditions = { ok: true; settings: ResetDbSettings } | { ok: false; errors: string[] };

type Env = Record<string, string | undefined>;

/** A blank value counts as missing. The value itself is kept as given. */
function present(value: string | undefined): string | undefined {
  return value && value.trim() ? value : undefined;
}

/**
 * Everything that can be checked before connecting. Collects every problem, so
 * the operator sees them all at once.
 */
export function checkResetPreconditions(argv: readonly string[], env: Env): ResetDbPreconditions {
  const errors: string[] = [];

  if (env.NODE_ENV?.trim().toLowerCase() === 'production') {
    errors.push(
      'Refusing to run: NODE_ENV is "production". db:reset drops the whole database and must never run against production.',
    );
  }

  const mongoUri = present(env.MONGODB_URI);
  if (!mongoUri) {
    errors.push('Error: MONGODB_URI is not set in environment variables.');
  }

  const confirmDrops = argv
    .filter((arg) => arg === CONFIRM_DROP_FLAG || arg.startsWith(`${CONFIRM_DROP_FLAG}=`))
    .map((arg) => arg.slice(CONFIRM_DROP_FLAG.length + 1));
  const confirmDrop = confirmDrops.length === 1 ? confirmDrops[0] : '';
  if (!confirmDrop) {
    errors.push(
      `Refusing to drop: name the database to drop, once. Usage: ${RESET_DB_USAGE}`,
    );
  }

  const missing = REQUIRED_SEED_ENV.filter((name) => !present(env[name]));
  if (missing.length > 0) {
    errors.push(
      `Missing environment variables: ${missing.join(', ')}. The script has no default credentials; set them before running db:reset.`,
    );
  }

  if (errors.length > 0) {
    return { ok: false, errors };
  }

  return {
    ok: true,
    settings: {
      mongoUri,
      confirmDrop,
      superAdminEmail: env.SUPER_ADMIN_EMAIL,
      superAdminPassword: env.SUPER_ADMIN_PASSWORD,
      superAdminName: env.SUPER_ADMIN_NAME || 'Super Admin',
      defaultPassword: env.DEFAULT_TEST_PASSWORD,
    },
  };
}

/**
 * Checked once connected: the database the connection opened must be the one
 * the operator named. Returns the error, or null when they match exactly.
 */
export function checkDatabaseName(connectedTo: string, confirmed: string): string | null {
  if (connectedTo === confirmed) {
    return null;
  }
  return `Refusing to drop: connected to database "${connectedTo}", but ${CONFIRM_DROP_FLAG} names "${confirmed}". Nothing was dropped.`;
}
