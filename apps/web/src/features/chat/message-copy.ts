export const messageClipboardType = 'application/x-worklite-message';

function selectedBody(selection: Selection) {
  const node = selection.anchorNode;
  const body = (node instanceof Element ? node : node?.parentElement)?.closest('[data-message-body]');
  return body?.contains(selection.focusNode) ? body : null;
}

function plainText(node: Node): string {
  if (node.nodeType === Node.TEXT_NODE) return node.textContent ?? '';
  if (node instanceof Element) {
    if (node.matches('button, [hidden], [aria-hidden="true"], [data-streamdown="code-block-header"], [data-streamdown="code-block-actions"]')) return '';
    if (node.matches('pre')) return node.textContent ?? '';
    if (node.matches('br')) return '\n';
  }
  const lines: string[] = [];
  let inline = '';
  for (const child of node.childNodes) {
    const text = plainText(child);
    if (!text) continue;
    if (child instanceof Element && child.matches('div, p, pre, li, ul, ol, blockquote, h1, h2, h3, h4, h5, h6, table, tr, thead, tbody')) {
      if (inline.trim()) lines.push(inline);
      inline = '';
      lines.push(text);
    } else {
      if (child instanceof Element && child.matches('td, th') && inline) inline += '\t';
      inline += text;
    }
  }
  if (inline) lines.push(inline);
  return lines.join('\n');
}

export function listenForMessageCopy() {
  function selectionFor(event: Event) {
    if (event.target instanceof Element && event.target.closest('input, textarea, [contenteditable="true"]')) return null;
    const selection = window.getSelection();
    return selection?.rangeCount && !selection.isCollapsed && selectedBody(selection) ? selection : null;
  }
  function selectAll(event: KeyboardEvent) {
    if (!(event.ctrlKey || event.metaKey) || event.altKey || event.shiftKey || event.key.toLowerCase() !== 'a') return;
    const selection = selectionFor(event);
    const body = selection && selectedBody(selection);
    if (!body) return;
    event.preventDefault();
    selection.selectAllChildren(body);
  }
  function copy(event: ClipboardEvent) {
    const selection = selectionFor(event);
    if (!selection || !event.clipboardData) return;
    const range = selection.getRangeAt(0);
    event.clipboardData.setData('text/plain', plainText(range.cloneContents()));
    event.clipboardData.setData(messageClipboardType, '1');
    event.preventDefault();
  }
  document.addEventListener('keydown', selectAll);
  document.addEventListener('copy', copy);
  return () => {
    document.removeEventListener('keydown', selectAll);
    document.removeEventListener('copy', copy);
  };
}
