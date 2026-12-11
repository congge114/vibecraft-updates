// Runs in the Antigravity renderer. Keep the payload as plain text in the DOM.
export function renderOverviewCard(conversationId, review, update) {
  const selector = '[data-vibecraft-overview]';
  const currentId = () => location.pathname.split('/')[1] === 'c' ? location.pathname.split('/')[2] : '';
  const panel = document.querySelector('[data-testid="overview-panel"]');
  let card = document.querySelector(selector);
  if (conversationId !== currentId() || !panel || (!review && !update)) {
    card?.remove();
    globalThis.__vibecraftOverviewObserver?.disconnect();
    delete globalThis.__vibecraftOverviewObserver;
    return { overview: Boolean(panel), rendered: false };
  }

  const row = panel.querySelector('[data-testid^="overview-panel-row-"]');
  let host = panel;
  for (let node = row?.parentElement; node && node !== panel; node = node.parentElement) {
    if (/^(auto|scroll|overlay)$/.test(getComputedStyle(node).overflowY)) {
      host = node;
      break;
    }
  }

  if (!card) {
    card = document.createElement('section');
    card.dataset.vibecraftOverview = '';
    card.setAttribute('aria-label', 'VibeCraft 改动解释');
    Object.assign(card.style, {
      padding: '12px 14px',
      borderTop: '1px solid var(--border, color-mix(in srgb, currentColor 15%, transparent))',
      color: 'inherit',
      minWidth: '0',
      overflowWrap: 'anywhere',
      display: 'block',
      flex: '0 0 auto',
      // Display below the native and PowerTools sections without moving their DOM nodes.
      order: '1',
    });
  }
  // PowerTools reorders its progress, quota and worker roots. Mount only when
  // the native container changes so we never contest that ordering.
  if (card.parentElement !== host) host.append(card);
  if (!card.shadowRoot) {
    card.replaceChildren();
    delete card.dataset.signature;
    card.attachShadow({ mode: 'open' });
  }
  const view = card.shadowRoot;

  const action = update ? card.dataset.updateAction : undefined;
  delete card.dataset.updateAction;
  const signature = JSON.stringify([conversationId, review, update]);
  if (card.dataset.signature !== signature) {
    const expanded = new Map(Array.from(view.querySelectorAll('details'), element => [element.dataset.section, element.open]));
    function paragraph(text, style) {
      const node = document.createElement('p');
      node.textContent = text;
      node.style.cssText = style;
      return node;
    }
    function section(label, items, { count = items.length, open = true } = {}) {
      if (!items.length) return null;
      const group = document.createElement('details');
      group.dataset.section = label;
      group.open = expanded.get(label) ?? open;
      group.style.marginTop = '9px';
      const heading = document.createElement('summary');
      heading.textContent = `${label} · ${count}`;
      heading.style.cssText = 'cursor:pointer;font-size:12px;font-weight:600';
      const list = document.createElement('ul');
      list.style.cssText = 'margin:5px 0 0;padding-inline-start:16px;font-size:12px';
      for (const { title, body } of items) {
        const item = document.createElement('li');
        item.style.marginBottom = '5px';
        item.append(document.createTextNode(title));
        if (body) item.append(paragraph(body, 'margin:2px 0 0;opacity:.78;white-space:pre-line'));
        list.append(item);
      }
      if (count > items.length) list.append(paragraph(`总览显示前 ${items.length} 个文件`, 'margin:4px 0;opacity:.75'));
      group.append(heading, list);
      return group;
    }

    const title = document.createElement('h3');
    title.textContent = 'VibeCraft 改动解释';
    title.style.cssText = 'margin:0 0 6px;font-size:13px;font-weight:600';
    const styles = document.createElement('style');
    styles.textContent = 'button { font: inherit; cursor: pointer; } button:disabled { cursor: default; opacity: .55; }';
    view.replaceChildren(styles, title);
    if (review) {
      view.append(
        paragraph(review.headline, 'margin:0 0 5px;font-size:13px'),
        paragraph(review.scores, 'margin:0 0 5px;font-size:12px;opacity:.85'),
        paragraph(review.details, 'margin:0;font-size:12px;opacity:.75'),
      );
      if (review.summary) view.append(paragraph(review.summary, 'margin:8px 0 0;font-size:12px;line-height:1.5'));
      const groups = [
        section('改动要点', review.highlights),
        section('审查建议', review.findings),
        section('涉及文件', review.files, { count: review.fileCount, open: review.fileCount <= 6 }),
        section('评分依据', review.notes.map(title => ({ title })), { open: false }),
      ];
      view.append(...groups.filter(Boolean));
    } else {
      view.append(paragraph('本会话暂无代码改动。', 'margin:0;font-size:12px;opacity:.75'));
    }
    if (update) {
      const controls = document.createElement('div');
      controls.style.cssText = 'margin-top:10px;display:flex;align-items:center;gap:6px;flex-wrap:wrap';
      const status = document.createElement('span');
      status.setAttribute('role', 'status');
      status.style.cssText = 'font-size:12px;opacity:.8';
      status.textContent = update.message;
      function button(label, request) {
        const node = document.createElement('button');
        node.type = 'button';
        node.textContent = label;
        node.disabled = update.busy;
        node.style.cssText = 'border:1px solid currentColor;border-radius:5px;padding:3px 7px;color:inherit;background:transparent;font-size:12px';
        node.addEventListener('click', event => {
          if (!event.isTrusted) return;
          if (request === 'install' && node.dataset.confirm !== 'yes') {
            node.dataset.confirm = 'yes';
            node.textContent = `确认安装 ${update.tag}`;
            status.textContent = '将更新本机已安装的 VibeCraft 插件。';
            return;
          }
          card.dataset.updateAction = request === 'install' ? `install:${update.tag}` : request;
          for (const control of controls.querySelectorAll('button')) control.disabled = true;
          status.textContent = request === 'install' ? '正在准备安装…' : '正在检查更新…';
        });
        return node;
      }
      controls.append(button('检查更新', 'check'));
      if (update.tag) controls.append(button(`安装 ${update.tag}`, 'install'));
      controls.append(status);
      view.append(controls);
    }
    card.dataset.signature = signature;
    card.dataset.conversationId = conversationId;
  }

  // The app can change conversations before the next local refresh.
  if (!globalThis.__vibecraftOverviewObserver) {
    globalThis.__vibecraftOverviewObserver = new MutationObserver(() => {
      const mounted = document.querySelector(selector);
      if (mounted && mounted.dataset.conversationId !== currentId()) mounted.remove();
    });
    globalThis.__vibecraftOverviewObserver.observe(document.body, { childList: true, subtree: true });
  }
  return { overview: true, rendered: true, action };
}
