import { connectors } from '@/lib/api';

/**
 * Saves the workspace's connectors and tools as one file and returns what the
 * server sent. The server decides what the file holds (secrets only for an
 * administrator of a running workspace).
 */
export async function downloadConnectors(token: string) {
  const data = await connectors.exportAll(token);
  const blob = new Blob([JSON.stringify(data, null, 2)], { type: 'application/json' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = `anythingmcp-backup-${new Date().toISOString().slice(0, 10)}.json`;
  a.click();
  // Revoke later: some browsers start the download after click() returns.
  setTimeout(() => URL.revokeObjectURL(url), 5000);
  return data;
}
