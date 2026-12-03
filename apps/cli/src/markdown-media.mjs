import { BoxRenderable, ImageRenderable } from '@opentui/core';
import { existsSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { marked } from 'marked';

const artifactContent = /^\/artifacts\/[^/]+\/content$/;
const svgPath = /\.svg$/i;
const maxSvgBytes = 512 * 1024;

// Local attachments: file:// URLs, Windows drive paths and absolute paths that exist on this machine.
function localFileUrl(href) {
  try {
    if (/^file:/i.test(href)) {
      const url = new URL(href);
      return !url.host || url.hostname === 'localhost' ? url : null;
    }
    if (/^[a-z]:[\\/]/i.test(href)) return new URL(`file:///${href.replace(/\\/g, '/')}`);
    if (href.startsWith('/') && !href.startsWith('/api/') && existsSync(href)) return pathToFileURL(href);
  } catch { /* Not a local path. */ }
  return null;
}

export function markdownLink(href, apiBase) {
  // eslint-disable-next-line no-control-regex
  if (!href || /[\x00-\x1f\x7f-\x9f]/.test(href)) return null;
  const local = localFileUrl(href);
  if (local) return { url: local, artifact: false, local: true };
  try {
    const base = apiBase && new URL(apiBase);
    const root = base && base.href.slice(0, -base.pathname.length) + base.pathname.replace(/\/api$/, '') + '/';
    const url = href.startsWith('/api/') && base
      ? new URL(base.href + href.slice(4))
      : new URL(href, root || undefined);
    if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) return null;
    const artifact = base && url.origin === base.origin && url.pathname.startsWith(base.pathname)
      && artifactContent.test(url.pathname.slice(base.pathname.length));
    if (artifact) {
      url.searchParams.delete('download');
      url.searchParams.set('preview', 'true');
    }
    return { url, artifact };
  } catch {
    return null;
  }
}

// Match literal HTTP(S) URLs while keeping surrounding prose out of the target.
const plainHttpUrl = /https?:\/\/(?:[^\s<>"'“”‘’「」『』，。！？；：、（）【】《》()[\]]|\([^\s<>"'“”‘’「」『』，。！？；：、（）【】《》()]*\)|\[[^\s[\]]*\])+/gi;

export function linkPlainText(span, apiBase) {
  const chunks = [];
  let end = 0;
  for (const match of span.text.matchAll(plainHttpUrl)) {
    const text = match[0].replace(/[.,!?;:]+$/, '');
    const url = markdownLink(text, apiBase)?.url.href;
    if (!url) continue;
    if (match.index > end) chunks.push({ ...span, text: span.text.slice(end, match.index) });
    chunks.push({ ...span, text, link: { url } });
    end = match.index + text.length;
  }
  if (!end) return [span];
  if (end < span.text.length) chunks.push({ ...span, text: span.text.slice(end) });
  return chunks;
}

export function markdownLinks(content) {
  if (!/[[<]|https?:/i.test(content)) return [];
  return marked.walkTokens(marked.lexer(content), (token) =>
    ['link', 'image'].includes(token.type) ? token : []).flat();
}

async function svgThumbnail(url, signal) {
  const response = await fetch(url, { signal: AbortSignal.any([signal, AbortSignal.timeout(8000)]), redirect: 'error' });
  if (!response.ok || !response.body || Number(response.headers.get('content-length')) > maxSvgBytes) {
    await response.body?.cancel();
    return null;
  }
  const reader = response.body.getReader();
  const chunks = [];
  let bytes = 0;
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      bytes += value.length;
      if (bytes > maxSvgBytes) return null;
      chunks.push(value);
    }
  } finally {
    await reader.cancel();
  }

  // Use only the SVG bytes. External SVG assets are never resolved by the preview.
  const { Resvg, renderAsync } = await import('@resvg/resvg-js');
  if (signal.aborted) return null;
  const svg = Buffer.concat(chunks, bytes);
  const options = { logLevel: 'off' };
  const { width, height } = new Resvg(svg, options);
  const zoom = Math.min(1, 240 / width, 120 / height);
  if (!Number.isFinite(zoom) || Math.min(width, height) * zoom < 1) return null;
  const rendered = await renderAsync(svg, { ...options, fitTo: { mode: 'zoom', value: zoom } });
  return rendered.asPng();
}

export class SvgPreviews extends BoxRenderable {
  constructor(renderer, apiBase) {
    super(renderer, { width: '100%', flexDirection: 'column', flexShrink: 0 });
    this.apiBase = apiBase;
    this.previews = new Map();
  }

  update(links) {
    const urls = new Set();
    for (const { href, text } of links) {
      const link = markdownLink(href, this.apiBase);
      if (!link || link.local || !(svgPath.test(link.url.pathname) || (link.artifact && svgPath.test(text.trim())))) continue;
      link.url.hash = '';
      urls.add(link.url.href);
      if (urls.size >= 4) break;
    }

    for (const [url, preview] of this.previews) {
      if (urls.has(url)) continue;
      preview.controller.abort();
      this.remove(preview.image);
      preview.image.destroy();
      this.previews.delete(url);
    }
    for (const url of urls) {
      if (this.previews.has(url)) continue;
      const controller = new AbortController();
      const image = new ImageRenderable(this.ctx, {
        fit: 'fit', width: '100%', maxWidth: 40, height: 8, flexShrink: 0, visible: false,
        onLoad: () => { image.visible = true; },
      });
      this.previews.set(url, { image, controller });
      this.add(image);
      void svgThumbnail(url, controller.signal).then((png) => {
        if (png && !controller.signal.aborted) image.source = png;
      }).catch(() => { /* Keep the original browser link when no preview can be shown. */ });
    }
  }

  destroySelf() {
    for (const { controller } of this.previews.values()) controller.abort();
    this.previews.clear();
    super.destroySelf();
  }
}
