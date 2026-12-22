import { compactJsonLiterals } from '../../helpers/jsonNumberSafety';
import { isLosslessJsonObject, parseLosslessJson, stringifyLosslessJson } from '../../helpers/losslessJson';
import { extractJsonObjects } from '../../helpers/siemj2EventsParser';

export interface NormalizationRpcInput { key: string; raw: string; }
export interface NormalizationRpcEvidence {
  /** Membership evidence only; numeric fields retain JsonNumberLiteral values. */
  events: readonly Record<string, unknown>[];
  eventJson: readonly string[];
  complete: boolean;
  error?: string;
}
export class NormalizationRpcBatchLimitError extends Error {
  public readonly fallback = true;
  constructor(message: string) { super(message); this.name = 'NormalizationRpcBatchLimitError'; }
}
export interface NormalizationRpcBatch {
  stdin: string;
  requestCount: number;
  parse(output: string): Map<string, NormalizationRpcEvidence>;
}
type Request = { id: string; method: 'reset' | 'event'; key: string };
type Group = { key: string; envelopes: string[]; error?: string };
const INPUT_LIMIT = 16 * 1024 * 1024;
const OUTPUT_LIMIT = 32 * 1024 * 1024;

/** Exact object JSONL only. Never repair/round or inject identity into a raw envelope. */
function inputEnvelopes(raw: string): string[] {
  const envelopes = extractJsonObjects(raw, undefined, true);
  let cursor = 0;
  for (const envelope of envelopes) {
    const start = raw.indexOf(envelope,cursor);
    if (start < 0 || raw.slice(cursor,start).trim()) throw new Error('Expected an object JSONL stream without extra instructions.');
    const value = JSON.parse(envelope);
    if (!value || typeof value !== 'object' || Array.isArray(value) ||
        typeof value.body !== 'string' || typeof value.mime !== 'string' || !value.mime.trim())
      throw new Error('Expected raw envelopes with string body and mime fields.');
    cursor = start + envelope.length;
  }
  if (!envelopes.length || raw.slice(cursor).trim()) throw new Error('Incomplete or unsupported raw JSONL input.');
  return envelopes.map(compactJsonLiterals);
}

/**
 * Finite native normalizer JSON-RPC stream: one process/graph load, reset per
 * original raw file. Notifications belong to the event request before its ack.
 * Caller must reject interrupted/nonzero execution before calling parse().
 */
export function prepareNormalizationRpcBatch(inputs: readonly NormalizationRpcInput[]): NormalizationRpcBatch {
  if (inputs.reduce((size,input)=>size+Buffer.byteLength(input.raw,'utf8'),0) > INPUT_LIMIT)
    throw new NormalizationRpcBatchLimitError('Normalization RPC input exceeds 16 MiB; use smaller batches or individual discovery.');
  const keys = new Set<string>();
  const groups: Group[] = inputs.map(input => {
    if (!input.key || keys.has(input.key)) throw new Error('Normalization RPC input keys must be nonempty and unique.');
    keys.add(input.key);
    try { return {key:input.key,envelopes:inputEnvelopes(input.raw)}; }
    catch (error) { return {key:input.key,envelopes:[],error:error.message}; }
  });
  const requests: Request[] = [], lines: string[] = [];
  const add = (key: string, method: Request['method'], envelope?: string) => {
    const id = 'xp-nf-' + requests.length;
    requests.push({id,method,key});
    lines.push('{"jsonrpc":"2.0","id":'+JSON.stringify(id)+',"method":'+JSON.stringify(method)+
      (envelope === undefined ? '' : ',"params":['+envelope+']')+'}\n');
  };
  for (const group of groups) if (!group.error) {
    add(group.key,'reset');
    for (const envelope of group.envelopes) add(group.key,'event',envelope);
  }
  const stdin = lines.join('');
  if (Buffer.byteLength(stdin,'utf8') > INPUT_LIMIT)
    throw new NormalizationRpcBatchLimitError('Normalization RPC wire exceeds 16 MiB; use smaller batches or individual discovery.');
  return {stdin,requestCount:requests.length,parse(output) {
    if (Buffer.byteLength(output,'utf8') > OUTPUT_LIMIT)
      throw new NormalizationRpcBatchLimitError('Normalization RPC output exceeds 32 MiB; use smaller batches or individual discovery.');
    const evidence = new Map<string,{events:Record<string,unknown>[];eventJson:string[];complete:boolean;error?:string}>();
    for (const group of groups) evidence.set(group.key,{events:[],eventJson:[],complete:!group.error,...group.error?{error:group.error}:{}});
    let cursor = 0, emitted = 0;
    for (const line of output.split(/\r?\n/)) {
      if (!line.trim()) continue;
      const value = parseLosslessJson(line);
      if (!isLosslessJsonObject(value) || value.jsonrpc !== '2.0') throw new Error('Invalid normalizer JSON-RPC response.');
      const request = requests[cursor];
      if (!request) throw new Error('Unexpected or duplicate normalizer JSON-RPC response.');
      const group = evidence.get(request.key);
      if (Object.prototype.hasOwnProperty.call(value,'method')) {
        if (request.method !== 'event' || value.method !== 'event' || Object.prototype.hasOwnProperty.call(value,'id') ||
            !Array.isArray(value.params) || value.params.length !== 1 || !isLosslessJsonObject(value.params[0]))
          throw new Error('Unbound normalizer JSON-RPC event notification.');
        const event = value.params[0];
        group.events.push(event);group.eventJson.push(stringifyLosslessJson(event));emitted++;
        if (event.normalized === false) group.complete = false;
        continue;
      }
      if (value.id !== request.id) throw new Error('Normalizer JSON-RPC response order/identity mismatch.');
      const hasError = Object.prototype.hasOwnProperty.call(value,'error');
      if (hasError) {
        if (Object.prototype.hasOwnProperty.call(value,'result') || !isLosslessJsonObject(value.error))
          throw new Error('Malformed normalizer JSON-RPC error response.');
        group.error = 'Normalizer JSON-RPC request failed: ' + stringifyLosslessJson(value.error);
        group.complete = false;
      } else if (!Object.prototype.hasOwnProperty.call(value,'result') || value.result !== null)
        throw new Error('Malformed normalizer JSON-RPC acknowledgement.');
      if (request.method === 'event' && emitted === 0) group.complete = false;
      emitted = 0;cursor++;
    }
    if (cursor !== requests.length) throw new Error('Normalizer JSON-RPC stream ended before every request was acknowledged.');
    return evidence;
  }};
}
