import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, expect, it } from 'vitest';
import '@/i18n/config';
import { ArtifactMarkdown } from './artifact-markdown';

afterEach(cleanup);

it('renders resolved images and keeps the default URL handling in lazy Markdown', async () => {
  render(<ArtifactMarkdown
    content={'![Resolved](worklite-image:ready)\n\n![Missing](worklite-image:missing)\n\n[Documentation](https://example.com/docs)'}
    images={[{ key: 'ready', alt: 'Resolved', url: '/api/artifacts/art_one/content' }]}
  />);

  expect(await screen.findByRole('img', { name: 'Resolved' }, { timeout: 5000 })).toHaveAttribute('src', '/api/artifacts/art_one/content');
  expect(screen.getByText('[Image blocked: Missing]')).toBeInTheDocument();
  expect(screen.getByRole('button', { name: 'Documentation' })).toHaveAttribute('data-streamdown', 'link');
});
