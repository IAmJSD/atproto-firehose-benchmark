export interface FirehoseEvent {
  seq: number;
  type: string;
  timestamp: number;
  raw: Record<string, unknown>;
}

export interface EventStats {
  type: string;
  count: number;
  ratePerSec: number;
}

export interface AnonymizedEvent {
  id: string;
  didhash: string;
  eventType: string;
  opAction: string;
  opPath: string;
  contentPreview: string;
  timestamp: number;
}
