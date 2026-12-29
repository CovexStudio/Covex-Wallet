import { publicApiBaseFor } from '../../lib/kaspaPublicApi.js';
import { readIndexedSpendJson } from '../../lib/spendJson.js';

// A user-initiated read by public ID only. No account data, cached reply,
// alternate service or redirect can stand in for the selected indexer.
export async function readIndexedTransaction(id, signal, fetchImpl=fetch) {
  if (typeof id !== 'string' || !/^[0-9a-f]{64}$/.test(id)) throw new Error('Invalid transaction ID.');
  signal?.throwIfAborted();
  const url = publicApiBaseFor('mainnet')+'/transactions/'+id+'?inputs=true&outputs=true';
  const reply = await fetchImpl(url,{
    signal,cache:'no-store',credentials:'omit',referrerPolicy:'no-referrer',redirect:'error',
  });
  if (!reply.ok || reply.status !== 200 || reply.redirected) throw new Error('No current transaction record.');
  const raw = await reply.text();
  signal?.throwIfAborted();
  return readIndexedSpendJson(raw);
}
