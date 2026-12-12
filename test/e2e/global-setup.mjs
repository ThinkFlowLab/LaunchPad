import { testRunDatabase } from '../framework/postgres.mjs';

// One PostgreSQL server and template databases for the whole browser run, as npm test has (test/framework/test-sets.mjs).
// Without it every worker process started a server of its own the first time a test asked for a database (about 5 s
// with the templates' migrations), and again after each worker restart that a failed test causes. The workers inherit
// the environment set here; test/fixtures/postgres.mjs drops each test's databases once the worker moves on.
export default async function globalSetup() {
  const database = await testRunDatabase();
  Object.assign(process.env, database.env);
  // Teardown removes the server; an interrupted or crashed run removes its container here.
  process.once('exit', () => database.stopSync());
  for (const signal of ['SIGINT', 'SIGTERM']) process.once(signal, () => database.stopSync());
  return () => database.stop();
}
