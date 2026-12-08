// V2 Native Level A activity timeline & gap detection helpers (PTT-64..PTT-69).

export type ActivityPrivacySettings = {
  enabled: boolean;
  retentionDays: number;
  minGapMinutes: number;
};

export type ActivityBlock = {
  id: number;
  state: 'active' | 'idle' | 'locked' | 'sleep';
  source: string;
  startedMs: number;
  endedMs: number;
};

export type ActivityGapDraft = {
  startedMs: number;
  endedMs: number;
  durationSeconds: number;
};

export type ActivityTimelineDay = {
  date: string;
  enabled: boolean;
  blocks: ActivityBlock[];
  gaps: ActivityGapDraft[];
  activeSeconds: number;
  gapSeconds: number;
};

export function gapDraftRange(gap: ActivityGapDraft): { startedAt: string; endedAt: string; minutes: number } {
  return {
    startedAt: new Date(gap.startedMs).toISOString(),
    endedAt: new Date(gap.endedMs).toISOString(),
    minutes: Math.max(1, Math.round(gap.durationSeconds / 60)),
  };
}

export function privacyGateSummary(settings: ActivityPrivacySettings): string {
  if (!settings.enabled) {
    return 'Wyłączone (Privacy Gate): brak zapisu zdarzeń sesji.';
  }
  return `Poziom A aktywny (tylko sesja/bezczynność/uśpienie, retencja ${settings.retentionDays} dni, luki ≥ ${settings.minGapMinutes} min).`;
}
