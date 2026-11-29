// Test-only worker process: no HTTP listener, no Docker, real PostgreSQL admission.
import { fixtureSchema } from '@/lib/ai/fixture-database.mjs';

const schema = fixtureSchema(process.env.DATABASE_URL);
if (
  process.env.ANALYST_QUEUE_DB_TEST !== '1' ||
  !process.send ||
  !schema?.startsWith('analyst_fixture_') ||
  process.env.PGOPTIONS !== `-c search_path=${schema}`
) {
  throw new Error('Queue worker requires the isolated synthetic schema');
}

const { claimRender } = await import('./store');
const send = process.send.bind(process);
process.on('message', async message => {
  if (message !== 'claim' && message !== 'claim-platform') return;
  try {
    send({ job: await claimRender({ platformManaged: message === 'claim-platform' }) });
  } catch {
    send({ error: 'Fixture worker claim failed' });
  }
});
send('ready');
