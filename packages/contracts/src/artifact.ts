export type LocalImageArtifactView = {
  id: string;
  name: string;
  mimeType: string;
  sizeBytes: number;
  width: number;
  height: number;
  contentUrl: string;
  markdown: string;
};

export type ArtifactFormat = 'json' | 'text' | 'markdown' | 'image' | 'unsupported';

export type ArtifactPlacement = 'inline' | 'asset';

export type ArtifactView = {
  id: string;
  workspaceSlug: string;
  name: string;
  format: ArtifactFormat;
  placement: ArtifactPlacement | null;
  workflowId: string | null;
  workflowName: string;
  runId: string;
  size: string;
  mimeType?: string | null;
  width?: number | null;
  height?: number | null;
  sizeBytes?: number | null;
  contentUrl?: string | null;
  createdAt: string;
  supersededAt: string | null;
  supersededByNodeRunId: string | null;
  content: string;
};

/** A list row keeps only what the reading page needs; the full content stays in the detail call. */
export type ArtifactListItemView = {
  id: string;
  workspaceSlug: string;
  name: string;
  format: ArtifactFormat;
  placement: ArtifactPlacement | null;
  workflowId: string | null;
  workflowName: string;
  runId: string;
  size: string;
  mimeType?: string | null;
  width?: number | null;
  height?: number | null;
  sizeBytes?: number | null;
  contentUrl?: string | null;
  createdAt: string;
  supersededAt: string | null;
  supersededByNodeRunId: string | null;
  contentLength: number;
  summary: string;
};

export type ArtifactListPageView = {
  items: ArtifactListItemView[];
  page: number;
  pageSize: number;
  total: number;
  totalPages: number;
};

export type ArtifactListQuery = {
  search?: string;
  workflowId?: string;
  page?: number;
  pageSize?: number;
};

/**
 * A `worklite-image:<key>` reference and the URL resolved from the run, when one
 * exists. `url` stays null when only the WeChat draft holds the uploaded image.
 */
export type ArtifactInlineImageView = {
  key: string;
  alt: string;
  url: string | null;
};

export type ArtifactDetailView = ArtifactView & {
  contentLength: number;
  inlineImages: ArtifactInlineImageView[];
};
