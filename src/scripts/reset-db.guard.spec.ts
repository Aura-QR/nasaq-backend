import { spawnSync } from 'child_process';
import { mkdtempSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import * as path from 'path';
import * as mongoose from 'mongoose';
import { REQUIRED_SEED_ENV, RESET_DB_USAGE, checkDatabaseName, checkResetPreconditions } from './reset-db.guard';

// Spec-only values, not real credentials.
const seedEnv = {
  SUPER_ADMIN_EMAIL: 'Spec-Admin@Example.test',
  SUPER_ADMIN_PASSWORD: 'spec-only-super-admin-password',
  DEFAULT_TEST_PASSWORD: 'spec-only-default-password',
};

describe('db:reset guard: before connecting', () => {
  const env = { MONGODB_URI: 'mongodb://127.0.0.1:27017/nasaq-db', ...seedEnv };

  it('accepts a named database and takes every credential from the environment', () => {
    const result = checkResetPreconditions(['--confirm-drop=nasaq-db'], env);

    expect(result).toEqual({
      ok: true,
      settings: {
        mongoUri: env.MONGODB_URI,
        confirmDrop: 'nasaq-db',
        superAdminEmail: seedEnv.SUPER_ADMIN_EMAIL,
        superAdminPassword: seedEnv.SUPER_ADMIN_PASSWORD,
        superAdminName: 'Super Admin',
        defaultPassword: seedEnv.DEFAULT_TEST_PASSWORD,
      },
    });
    expect(checkResetPreconditions(['--confirm-drop=nasaq-db'], { ...env, SUPER_ADMIN_NAME: 'مشرف' })).toMatchObject({
      settings: { superAdminName: 'مشرف' },
    });
  });

  it.each([
    [[]],
    [['--confirm-drop']],
    [['--confirm-drop=']],
    [['--confirm-drop', 'nasaq-db']],
    [['--confirm-drop=nasaq-db', '--confirm-drop=other-db']],
  ])('refuses unless exactly one database is named: %j', (argv) => {
    expect(checkResetPreconditions(argv, env)).toEqual({
      ok: false,
      errors: [`Refusing to drop: name the database to drop, once. Usage: ${RESET_DB_USAGE}`],
    });
  });

  it.each(['production', 'Production', ' production '])('refuses when NODE_ENV is %j, even with a named database', (nodeEnv) => {
    const result = checkResetPreconditions(['--confirm-drop=nasaq-db'], { ...env, NODE_ENV: nodeEnv });

    expect(result.ok).toBe(false);
    expect(result.ok === false && result.errors.join('\n')).toContain('NODE_ENV is "production"');
  });

  it.each(['development', 'test', undefined])('runs when NODE_ENV is %j', (nodeEnv) => {
    expect(checkResetPreconditions(['--confirm-drop=nasaq-db'], { ...env, NODE_ENV: nodeEnv }).ok).toBe(true);
  });

  it('keeps the old message when MONGODB_URI is missing', () => {
    expect(checkResetPreconditions(['--confirm-drop=nasaq-db'], { ...seedEnv })).toEqual({
      ok: false,
      errors: ['Error: MONGODB_URI is not set in environment variables.'],
    });
  });

  it.each(REQUIRED_SEED_ENV.flatMap((name) => [[name, undefined], [name, ''], [name, '   ']]))(
    'has no default for %s: refuses when it is %j',
    (name, value) => {
      const result = checkResetPreconditions(['--confirm-drop=nasaq-db'], { ...env, [name]: value });

      expect(result).toEqual({
        ok: false,
        errors: [
          `Missing environment variables: ${name}. The script has no default credentials; set them before running db:reset.`,
        ],
      });
    },
  );

  it('reports every problem at once', () => {
    const result = checkResetPreconditions([], { NODE_ENV: 'production' });

    expect(result.ok === false && result.errors).toEqual([
      expect.stringContaining('NODE_ENV is "production"'),
      'Error: MONGODB_URI is not set in environment variables.',
      expect.stringContaining('name the database to drop'),
      expect.stringContaining('SUPER_ADMIN_EMAIL, SUPER_ADMIN_PASSWORD, DEFAULT_TEST_PASSWORD'),
    ]);
  });
});

describe('db:reset guard: once connected', () => {
  it('lets the drop go ahead only when the connected database is the one named', () => {
    expect(checkDatabaseName('nasaq-db', 'nasaq-db')).toBeNull();
  });

  it.each([
    ['nasaq-db', 'test'],
    ['test', 'nasaq-db'],
    ['nasaq-db', 'Nasaq-DB'],
  ])('refuses when connected to %j but %j is named', (connectedTo, confirmed) => {
    expect(checkDatabaseName(connectedTo, confirmed)).toBe(
      `Refusing to drop: connected to database "${connectedTo}", but --confirm-drop names "${confirmed}". Nothing was dropped.`,
    );
  });
});

describe('reset-db.ts, run as `npm run db:reset` runs it', () => {
  const script = path.join(__dirname, 'reset-db.ts');
  const tsconfig = path.resolve(__dirname, '../../tsconfig.json');
  const tsNode = require.resolve('ts-node/register/transpile-only');
  // Nothing listens here: if a guard let the script through, it could not reach a database.
  const unreachable = 'mongodb://127.0.0.1:1/nasaq-reset-guard-unreachable?serverSelectionTimeoutMS=1000';
  const dbName = `nasaq-reset-guard-${Date.now()}`;
  const scratchUri = `mongodb://127.0.0.1:27017/${dbName}`;
  // Run from an empty folder, so dotenv finds no .env to fill in what a test leaves out.
  let cwd: string;
  let client: mongoose.mongo.MongoClient;
  let db: mongoose.mongo.Db;

  function run(args: string[], env: Record<string, string>) {
    const baseEnv = { ...process.env };
    for (const name of ['NODE_ENV', 'MONGODB_URI', 'SUPER_ADMIN_NAME', ...REQUIRED_SEED_ENV]) {
      delete baseEnv[name];
    }
    const result = spawnSync(process.execPath, ['-r', tsNode, script, ...args], {
      cwd,
      env: { ...baseEnv, TS_NODE_PROJECT: tsconfig, ...env },
      encoding: 'utf8',
      timeout: 45_000,
    });
    return { status: result.status, stdout: result.stdout, stderr: result.stderr };
  }

  beforeAll(async () => {
    cwd = mkdtempSync(path.join(tmpdir(), 'nasaq-reset-guard-'));
    client = await mongoose.mongo.MongoClient.connect('mongodb://127.0.0.1:27017');
    db = client.db(dbName);
  });

  beforeEach(async () => {
    await db.dropDatabase();
    await db.collection('sentinel').insertOne({ keep: true });
  });

  afterAll(async () => {
    await db.dropDatabase();
    await client.close();
    rmSync(cwd, { recursive: true, force: true });
  });

  it('exits non-zero without --confirm-drop, before connecting', () => {
    const result = run([], { MONGODB_URI: unreachable, ...seedEnv });

    expect(result).toMatchObject({ status: 1, stderr: expect.stringContaining('name the database to drop') });
    expect(result.stdout).not.toContain('Connecting');
  }, 60_000);

  it('exits non-zero with NODE_ENV=production, before connecting', () => {
    const result = run(['--confirm-drop=nasaq-reset-guard-unreachable'], {
      NODE_ENV: 'production',
      MONGODB_URI: unreachable,
      ...seedEnv,
    });

    expect(result).toMatchObject({ status: 1, stderr: expect.stringContaining('NODE_ENV is "production"') });
    expect(result.stdout).not.toContain('Connecting');
  }, 60_000);

  it('exits non-zero without the seed credentials, before connecting', () => {
    const result = run(['--confirm-drop=nasaq-reset-guard-unreachable'], { MONGODB_URI: unreachable });

    expect(result).toMatchObject({
      status: 1,
      stderr: expect.stringContaining('Missing environment variables: SUPER_ADMIN_EMAIL, SUPER_ADMIN_PASSWORD, DEFAULT_TEST_PASSWORD.'),
    });
    expect(result.stdout).not.toContain('Connecting');
  }, 60_000);

  it('exits non-zero when the named database is not the one connected to, and drops nothing', async () => {
    const result = run(['--confirm-drop=nasaq-db'], { MONGODB_URI: scratchUri, ...seedEnv });

    expect(result).toMatchObject({
      status: 1,
      stdout: expect.stringContaining('Connecting'),
      stderr: expect.stringContaining(`connected to database "${dbName}", but --confirm-drop names "nasaq-db"`),
    });
    expect(result.stdout).not.toContain('Dropping');
    expect(await db.collection('sentinel').countDocuments()).toBe(1);
  }, 60_000);

  it('drops and seeds the named database when the name matches', async () => {
    const result = run([`--confirm-drop=${dbName}`], { MONGODB_URI: scratchUri, ...seedEnv });

    expect(result).toMatchObject({ status: 0, stdout: expect.stringContaining('Reset and seeding complete') });
    expect(await db.collection('sentinel').countDocuments()).toBe(0);
    expect(await db.collection('schools').findOne({ slug: 'nasaq-demo' })).toBeTruthy();
    expect(await db.collection('platformadmins').find().toArray()).toEqual([
      expect.objectContaining({ email: 'spec-admin@example.test', role: 'SUPER_ADMIN', name: 'Super Admin' }),
    ]);
  }, 60_000);
});
