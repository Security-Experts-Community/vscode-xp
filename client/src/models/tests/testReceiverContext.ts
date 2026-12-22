import * as fs from 'fs';

/** The receiver address the extension's own test envelopes use (see Enveloper). */
export const TEST_RECEIVER_IPV4 = '127.0.0.1';

const ENVELOPE_FIELDS = ['recv_ipv4', 'recv_ipv6', 'recv_host'];
const HOST_INPUTS = ['event_src.fqdn', 'event_src.hostname', 'event_src.ip', ...ENVELOPE_FIELDS];

const present = (event: Record<string, unknown>, field: string) =>
  Object.prototype.hasOwnProperty.call(event, field) && event[field] !== undefined && event[field] !== null;

/** True when the unit raw is (or contains) a JSON envelope that carries receiver fields itself. */
function rawHasEnvelope(raw: string): boolean {
  const records: unknown[] = [];
  try {
    records.push(JSON.parse(raw));
  } catch {
    for (const line of raw.split(/\r?\n/)) {
      if (!line.trim()) continue;
      try { records.push(JSON.parse(line)); } catch { /* plain text line */ }
    }
  }
  return records.some(record => !!record && typeof record === 'object' && !Array.isArray(record) &&
    ENVELOPE_FIELDS.some(field => present(record as Record<string, unknown>, field)));
}

/**
 * In the KB pipeline every raw event arrives in an envelope, and the appendix sets
 * `event_src.host = coalesce(event_src.fqdn, event_src.hostname, event_src.ip, recv_ipv4, ...)`.
 * A normalization unit raw has no envelope, so SDK leaves event_src.host empty and a localization
 * with {event_src.host} was reported as broken. For localization checks only, give the event the
 * same receiver the integration-test envelope uses and apply the appendix rule. Returns undefined
 * when the event needs nothing: the formula already set a host input, or the raw has an envelope.
 */
export function withTestReceiverContext(
  event: Record<string, unknown>, raw: string | undefined
): Record<string, unknown> | undefined {
  if (raw === undefined || present(event, 'event_src.host') || HOST_INPUTS.some(field => present(event, field)))
    return undefined;
  if (rawHasEnvelope(raw)) return undefined;
  // Appendix: event_src.ip = recv_ipv4 when event_src.host came from recv_ipv4 and ip was empty.
  return { ...event, recv_ipv4: TEST_RECEIVER_IPV4, 'event_src.host': TEST_RECEIVER_IPV4, 'event_src.ip': TEST_RECEIVER_IPV4 };
}

/** Applies {@link withTestReceiverContext} to every event of one normalization unit test. */
export async function withTestReceiverContextFromFile(
  events: Record<string, unknown>[], rawPath: string | undefined
): Promise<{ events: Record<string, unknown>[]; substituted: number }> {
  let raw: string | undefined;
  if (rawPath) {
    try { raw = await fs.promises.readFile(rawPath, 'utf8'); } catch { raw = undefined; }
  }
  let substituted = 0;
  const result = events.map(event => {
    const next = withTestReceiverContext(event, raw);
    if (!next) return event;
    substituted++;
    return next;
  });
  return { events: result, substituted };
}
