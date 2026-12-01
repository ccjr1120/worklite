import { Injectable, Logger, type OnModuleDestroy } from '@nestjs/common';
import { STATUS_ITEM_STATUSES, type StatusHighlightTone, type StatusItem, type StatusPanelListView, type StatusPanelSnapshot, type StatusPanelSummary } from '@worklite/contracts';
import { runtimeAdmissionClosed } from '../../infrastructure/runtime-upgrade-state';
import { HostNotificationsService } from '../notifications/host-notifications.service';
import { loadStatusProviders } from './provider-plugins';
import { loadStatusPanels, saveChatStatusPanel, ruleMatches, statusPanelsDirectory, type StatusPanelConfig } from './status-panel-config';
import type { StatusFetch, StatusProvider } from './status-provider';

type PanelState = {
  config: StatusPanelConfig;
  items: Map<string, StatusItem>;
  /** `${ruleId}:${itemId}` -> matched at the last successful refresh. Absent = never evaluated since start. */
  matched: Map<string, boolean>;
  nextRefreshAt: number;
  refreshedAt?: number;
};

function errorText(error: unknown, token?: string): string {
  const message = error instanceof Error ? error.message : 'refresh failed';
  return (token ? message.replaceAll(token, '[redacted]') : message).slice(0, 200);
}

/**
 * Deterministic `kind: status` task handler. `AgentSchedulesService.tick()` drives it, so it shares the
 * 10 s ticker and the runtime admission gate; it never creates Chat or Agent runs.
 * State is in memory: after a restart panels are `pending` until the first refresh, and that first
 * refresh only records the baseline, so it never raises notifications.
 */
@Injectable()
export class StatusPanelsService implements OnModuleDestroy {
  private readonly logger = new Logger(StatusPanelsService.name);
  private readonly states = new Map<string, PanelState>();
  private readonly inFlight = new Set<string>();
  private invalid: StatusPanelListView['invalid'] = [];
  private providers?: Promise<Map<string, StatusProvider>>;
  private readonly abort = new AbortController();

  /** Overridable seams for tests; production uses the defaults. */
  readonly options: { directory: string; fetch: StatusFetch; now: () => number } = {
    directory: statusPanelsDirectory(), fetch: (url, init) => fetch(url, init), now: Date.now,
  };

  constructor(private readonly notifications: HostNotificationsService) {}

  onModuleDestroy(): void { this.abort.abort(); }

  async scheduleFromChat(panel: unknown, intervalSeconds: unknown) {
    this.providers ??= loadStatusProviders(this.options.directory, this.logger);
    const receipt = saveChatStatusPanel(panel, intervalSeconds, this.options.directory, await this.providers);
    await this.tick();
    return receipt;
  }

  /**
   * Re-reads panel files (edits apply within one tick) and starts a background refresh for every due panel.
   * Returns once refreshes are started; slow providers never delay the caller.
   */
  async tick(): Promise<void> {
    if (this.abort.signal.aborted || runtimeAdmissionClosed()) return;
    this.providers ??= loadStatusProviders(this.options.directory, this.logger);
    const loaded = loadStatusPanels(this.options.directory, await this.providers);
    this.invalid = loaded.invalid;
    const ids = new Set(loaded.panels.map((panel) => panel.id));
    for (const id of [...this.states.keys()]) if (!ids.has(id)) this.states.delete(id);
    for (const config of loaded.panels) {
      const existing = this.states.get(config.id);
      if (!existing || existing.config.fingerprint !== config.fingerprint) {
        // An edited panel starts over: no stale items and no baseline, so edits never notify.
        this.states.set(config.id, { config, items: new Map(), matched: new Map(), nextRefreshAt: 0 });
      }
    }
    for (const state of this.states.values()) {
      const id = state.config.id;
      if (this.inFlight.has(id) || this.options.now() < state.nextRefreshAt || this.abort.signal.aborted || runtimeAdmissionClosed()) continue;
      this.inFlight.add(id);
      void this.refresh(state).catch(() => this.logger.warn(`Status panel ${id} refresh failed`))
        .finally(() => { this.inFlight.delete(id); });
    }
  }

  private async refresh(state: PanelState): Promise<void> {
    const { config } = state;
    const token = config.tokenEnv ? process.env[config.tokenEnv]?.trim() || undefined : undefined;
    const results = await Promise.all(config.items.map(async (item): Promise<{ item: StatusItem; ok: boolean }> => {
      const previous = state.items.get(item.id);
      try {
        const result = await config.provider.fetchItem(item, { token, statusMap: config.statusMap, signal: this.abort.signal, fetch: this.options.fetch });
        if (result.id !== item.id || result.title !== item.title || !STATUS_ITEM_STATUSES.includes(result.status)) {
          throw new Error('Provider returned an invalid item identity or status');
        }
        return { ok: true, item: { id: item.id, title: item.title, status: result.status, timestamps: result.timestamps, fields: result.fields, links: result.links } };
      } catch (error) {
        return { ok: false, item: {
          id: item.id, title: item.title, status: 'unknown',
          timestamps: previous?.timestamps ?? {}, fields: previous?.fields ?? {}, links: previous?.links ?? {},
          error: errorText(error, token),
        } };
      }
    }));
    if (this.abort.signal.aborted || this.states.get(config.id) !== state) return;

    const notices: StatusItem[] = [];
    for (const { item, ok } of results) {
      let highlight: StatusHighlightTone | undefined;
      for (const rule of config.rules) {
        const key = `${rule.id}:${item.id}`;
        const matches = ruleMatches(rule, item);
        if (matches && !highlight && rule.highlight) highlight = rule.highlight;
        if (!ok) continue; // a failed fetch proves nothing about the item's state
        if (rule.notify && matches && state.matched.get(key) === false) notices.push(item);
        state.matched.set(key, matches);
      }
      state.items.set(item.id, { ...item, highlight });
    }
    state.refreshedAt = this.options.now();
    state.nextRefreshAt = state.refreshedAt + config.refreshSeconds * 1000;
    if (runtimeAdmissionClosed()) return;
    for (const item of notices) {
      this.notifications.notify({ title: config.title, subtitle: item.title, body: `Status: ${item.status}` });
    }
  }

  list(): StatusPanelListView {
    return { panels: [...this.states.values()].map((state) => this.snapshot(state)), invalid: this.invalid };
  }

  get(id: string): StatusPanelSnapshot | undefined {
    const state = this.states.get(id);
    return state ? this.snapshot(state) : undefined;
  }

  private snapshot(state: PanelState): StatusPanelSnapshot {
    const { config } = state;
    const items = config.items.flatMap((item) => state.items.get(item.id) ?? []);
    const counts = Object.fromEntries(STATUS_ITEM_STATUSES.map((status) => [status, 0])) as StatusPanelSummary['counts'];
    for (const item of items) counts[item.status] += 1;
    return {
      kind: 'status', id: config.id, title: config.title, layout: config.layout, columns: config.columns, refreshSeconds: config.refreshSeconds, items,
      summary: { total: config.items.length, finished: counts.success + counts.failed, counts },
      state: state.refreshedAt === undefined ? 'pending' : 'ready', refreshing: this.inFlight.has(config.id),
      refreshedAt: state.refreshedAt === undefined ? undefined : new Date(state.refreshedAt).toISOString(),
    };
  }
}
