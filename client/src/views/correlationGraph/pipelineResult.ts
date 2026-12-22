import { extractJsonObjects, parseSiemj2Events } from '../../helpers/siemj2EventsParser';

export interface PipelineStageResult {
  stage: 'normalization' | 'enrichment' | 'correlation';
  events: string[];
  ru: string[];
  en: string[];
}

export interface PipelineChainEntry {
  stage: PipelineStageResult['stage'];
  eventNumber: number;
  eventId?: string;
  sourceEventIds: string[];
  normalization?: string;
  enrichments?: string[];
  correlation?: string;
  ru?: string;
  en?: string;
}

export interface PipelineRunResult {
  stages: PipelineStageResult[];
  chain: PipelineChainEntry[];
  warnings: string[];
  notNormalized: string[];
  trace?: string;
}

/** Show only SDK evidence; do not infer missing enrichments or causal links from order. */
export function buildPipelineChain(stages: PipelineStageResult[]): PipelineChainEntry[] {
  return stages.flatMap((stage) => {
    const ruEvents = stage.ru.map((value) => JSON.parse(value));
    const enEvents = stage.en.map((value) => JSON.parse(value));
    const ruByUuid = new Map(
      ruEvents.filter((value) => value.uuid).map((value) => [value.uuid, value])
    );
    const enByUuid = new Map(
      enEvents.filter((value) => value.uuid).map((value) => [value.uuid, value])
    );
    return stage.events.map((raw, index) => {
      const event = JSON.parse(raw);
      const applied = event._applied_enrichment_rules;
      const subevents = event.subevents;
      const entry: PipelineChainEntry = {
        stage: stage.stage,
        eventNumber: index + 1,
        eventId: typeof event.uuid === 'string' ? event.uuid : undefined,
        sourceEventIds: Array.isArray(subevents)
          ? subevents.flatMap((item) => {
              if (typeof item === 'string') return [item];
              return typeof item?.uuid === 'string' ? [item.uuid] : [];
            })
          : [],
        normalization: typeof event.id === 'string' ? event.id : undefined,
        enrichments: Array.isArray(applied)
          ? applied.filter((item) => typeof item === 'string')
          : undefined,
        correlation: typeof event.correlation_name === 'string' ? event.correlation_name : undefined
      };
      const ru = event.uuid ? ruByUuid.get(event.uuid) : ruEvents[index];
      const en = event.uuid ? enByUuid.get(event.uuid) : enEvents[index];
      if (ru?.text && (!event.uuid || !ru.uuid || ru.uuid === event.uuid)) entry.ru = ru.text;
      if (en?.text && (!event.uuid || !en.uuid || en.uuid === event.uuid)) entry.en = en.text;
      return entry;
    });
  });
}

export function readPipelineEvents(content: string): string[] {
  return parseSiemj2Events(content).map((raw) => JSON.stringify(JSON.parse(raw)));
}

export function readPipelineReport(report: string): {
  stages: PipelineStageResult[];
  notNormalized: string[];
  trace: string;
} {
  const stages: PipelineStageResult[] = ['normalization', 'enrichment', 'correlation'].map(
    (stage) => ({
      stage: stage as PipelineStageResult['stage'],
      events: [],
      ru: [],
      en: []
    })
  );
  const names = { Normalizer: 'normalization', Enricher: 'enrichment', Correlator: 'correlation' };
  const markers = [...report.matchAll(/^[^\S\r\n]*\[From([A-Za-z]+)\][^\S\r\n]*/gm)];
  const notNormalized: string[] = [];
  for (const [index, marker] of markers.entries()) {
    const name = names[marker[1]];
    if (!name) continue;
    const payload = report.slice(
      marker.index + marker[0].length,
      markers[index + 1]?.index ?? report.length
    );
    const event = extractJsonObjects(payload, 1)[0];
    if (!event) continue;
    if (name === 'normalization' && JSON.parse(event).normalized === false)
      notNormalized.push(event);
    else stages.find((stage) => stage.stage === name).events.push(event);
  }
  const traceStart = report.indexOf('Events pipeline:');
  const traceEnd = report.indexOf('Contents of the table lists', traceStart);
  const trace =
    traceStart >= 0 ? report.slice(traceStart, traceEnd >= 0 ? traceEnd : undefined).trim() : '';
  return { stages, notNormalized, trace };
}
