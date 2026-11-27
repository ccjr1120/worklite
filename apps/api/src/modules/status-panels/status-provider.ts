import type { StatusItemField, StatusItemStatus, StatusItemTimestamps } from '@worklite/contracts';

export type StatusFetch = (url: string, init: RequestInit) => Promise<Response>;

export type StatusFetchContext = {
  /** Token read from the backend process environment; never log or return it. */
  token?: string;
  /** Raw provider status/conclusion -> normalized status overrides from the panel file. */
  statusMap: Readonly<Record<string, StatusItemStatus>>;
  signal: AbortSignal;
  fetch: StatusFetch;
};

export type StatusFetchResult = {
  status: StatusItemStatus;
  timestamps: StatusItemTimestamps;
  fields: Record<string, StatusItemField>;
  links: Record<string, string>;
};

/**
 * A status provider turns one configured source into one normalized item.
 * Built-ins live in `providers/`; trusted local plugins are `.mjs` files in
 * `<panels dir>/providers/` exporting a default object of this shape.
 */
export type StatusProvider = {
  type: string;
  /** Validate and normalize the item's `source` block. Throw an Error with a short message when invalid. */
  validateSource(raw: unknown): unknown;
  fetchItem(source: unknown, context: StatusFetchContext): Promise<StatusFetchResult>;
};
