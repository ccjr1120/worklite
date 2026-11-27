export const STATUS_ITEM_STATUSES = ['success', 'failed', 'running', 'queued', 'unknown'] as const;
export type StatusItemStatus = (typeof STATUS_ITEM_STATUSES)[number];

export type StatusPanelLayout = 'table' | 'cards' | 'timeline' | 'metrics';
export type StatusColumnDisplay = 'text' | 'badge' | 'relativeTime' | 'shortSha';
export type StatusHighlightTone = 'success' | 'info' | 'warning' | 'danger';

export type StatusItemField = string | number | boolean | null;

export type StatusItemLink = { label: string; url: string };

export type StatusItemTimestamps = {
  startedAt?: string;
  updatedAt?: string;
  /** Completion proxy: terminal runs report their last update time. */
  completedAt?: string;
};

export type StatusItem = {
  id: string;
  title: string;
  status: StatusItemStatus;
  timestamps: StatusItemTimestamps;
  fields: Record<string, StatusItemField>;
  links: Record<string, string>;
  /** Set when the rule engine matched this item; never carries raw provider data. */
  highlight?: StatusHighlightTone;
  /** Last refresh failure for this item; the previous data stays visible. */
  error?: string;
};

export type StatusColumn = {
  field: string;
  label: string;
  display: StatusColumnDisplay;
  /** Name of an entry in `StatusItem.links` that wraps the cell. */
  link?: string;
};

export type StatusPanelSummary = {
  total: number;
  /** Items that reached a terminal state (success or failed). */
  finished: number;
  counts: Record<StatusItemStatus, number>;
};

export type StatusPanelSnapshot = {
  id: string;
  title: string;
  layout: StatusPanelLayout;
  columns: StatusColumn[];
  refreshSeconds: number;
  items: StatusItem[];
  summary: StatusPanelSummary;
  /** `pending` until the first refresh finishes after the API process starts. */
  state: 'pending' | 'ready';
  refreshing: boolean;
  refreshedAt?: string;
};

export type StatusPanelConfigIssue = { file: string; message: string };

export type StatusPanelListView = {
  panels: StatusPanelSnapshot[];
  invalid: StatusPanelConfigIssue[];
};
