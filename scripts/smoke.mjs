import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { AppServerClient } from '../lib/app-server-client.mjs';
import { loadHosts } from '../lib/hosts.mjs';

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const hostsFile = process.env.CODEX_PANEL_HOSTS_FILE || path.join(root, 'config', 'hosts.json');
const hosts = await loadHosts(hostsFile);

for (const host of hosts) {
  const client = new AppServerClient(host);
  try {
    const [models, threads] = await Promise.all([
      client.rpc('model/list', {}),
      client.rpc('thread/list', { limit: 5, sortKey: 'updated_at', sortDirection: 'desc' }),
    ]);
    console.log(`${host.id}: connected; ${models.data?.length || 0} models; ${threads.data?.length || 0} recent threads`);
  } finally {
    client.close();
  }
}
