// @ts-check
(function () {
  // eslint-disable-next-line no-undef
  const vscode = acquireVsCodeApi();
  const root = document.getElementById('root');
  /** @type {any} */
  let state = null;

  const send = (msg) => vscode.postMessage(msg);

  function el(tag, attrs, ...children) {
    const e = document.createElement(tag);
    for (const [k, v] of Object.entries(attrs || {})) {
      if (v == null || v === false) continue;
      if (k === 'class') e.className = v;
      else if (k.startsWith('on')) e.addEventListener(k.slice(2), v);
      else e.setAttribute(k, v === true ? '' : String(v));
    }
    for (const c of children.flat()) {
      if (c == null || c === false) continue;
      e.appendChild(typeof c === 'string' || typeof c === 'number' ? document.createTextNode(String(c)) : c);
    }
    return e;
  }

  const S = (k, ...args) => {
    const s = (state && state.strings && state.strings[k]) || k;
    return s.replace(/\{(\d+)\}/g, (_, i) => String(args[Number(i)] ?? ''));
  };

  const round = (n) => (n == null ? '–' : String(Math.round(n)));
  const level = (p) => (p == null ? 'none' : p >= 90 ? 'bad' : p >= 70 ? 'warn' : 'ok');

  /** `inline`: the note goes next to the percentage instead of on a line below. */
  function bar(label, pct, note, inline) {
    const w = pct == null ? 0 : Math.max(0, Math.min(100, pct));
    const fill = el('div', { class: `bar-fill ${level(pct)}` });
    fill.style.width = `${w}%`; // CSSOM, not a style attribute: the CSP blocks inline styles
    const pctText = pct == null ? '–' : `${round(pct)}%`;
    return el('div', { class: `bar-row${inline ? ' inline' : ''}` },
      el('span', { class: 'bar-label' }, label),
      el('div', { class: 'bar' }, fill),
      el('span', { class: 'bar-pct' }, inline && note ? `${pctText} · ${note}` : pctText),
      note && !inline ? el('span', { class: 'bar-note' }, note) : null,
    );
  }

  // Cards whose messages are open; kept here because every render rebuilds the DOM.
  const expanded = new Set();

  function toggle(key) {
    if (expanded.has(key)) expanded.delete(key);
    else expanded.add(key);
    render();
  }

  /** Card title: the conversation's name, with an arrow that opens its messages. */
  function convoTitle(key, c, fallback, tooltip) {
    const has = !!(c.firstPrompt || c.lastPrompt);
    const open = has && expanded.has(key);
    return el('span', {
      class: `title${has ? ' clickable' : ''}`,
      title: [c.title, tooltip, has ? S('expandHint') : null].filter(Boolean).join('\n'),
      onclick: has ? () => toggle(key) : null,
    },
    has ? el('span', { class: 'arrow' }, open ? '▾ ' : '▸ ') : null,
    c.title || fallback);
  }

  /** Last message on one line; opened, the first and last messages in full. */
  function convoBody(key, c) {
    if (!c.firstPrompt && !c.lastPrompt) return null;
    if (!expanded.has(key)) {
      return c.lastPrompt ? el('div', { class: 'last-prompt', title: c.lastPrompt }, '› ' + c.lastPrompt.replace(/\s+/g, ' ')) : null;
    }
    const same = c.firstPrompt === c.lastPrompt;
    return el('div', { class: 'messages' },
      c.firstPrompt ? el('div', { class: 'msg-label' }, same ? S('lastPrompt') : S('firstPrompt')) : null,
      c.firstPrompt ? el('div', { class: 'msg' }, c.firstPrompt) : null,
      !same && c.lastPrompt ? el('div', { class: 'msg-label' }, S('lastPrompt')) : null,
      !same && c.lastPrompt ? el('div', { class: 'msg' }, c.lastPrompt) : null,
    );
  }

  function relTime(ms) {
    if (!ms) return '';
    const s = Math.max(0, Math.round((Date.now() - ms) / 1000));
    if (s < 60) return `${s}s`;
    if (s < 3600) return `${Math.round(s / 60)}min`;
    return `${Math.round(s / 3600)}h`;
  }

  function accountName(slot) {
    const a = state.accounts.find((x) => x.number === slot);
    return a ? `#${slot} ${a.label}` : (slot != null ? `#${slot}` : '?');
  }

  function accountCard(a) {
    const isBest = state.bestNumber === a.number;
    const tags = [
      a.plan,
      a.active ? S('defaultLogin') : null,
      a.disabled ? S('disabled') : null,
      a.stale ? S('stale') : null,
      a.openTerminals ? S('terminalsOnAccount', a.openTerminals) : null,
    ].filter(Boolean);
    return el('div', { class: `card account${isBest ? ' best' : ''}${a.disabled ? ' muted' : ''}` },
      el('div', { class: 'card-head' },
        el('span', { class: 'title' }, `#${a.number} ${a.label}`, isBest ? el('span', { class: 'star', title: 'best' }, ' ★') : null),
        el('button', { class: 'small', onclick: () => send({ type: 'new', slot: a.number }) }, S('open')),
      ),
      tags.length || a.live ? el('div', { class: 'tags' },
        tags.map((t) => el('span', { class: 'tag' }, t)),
        a.live ? el('span', { class: 'tag live', title: S('liveHint') }, S('live')) : null) : null,
      bar('5h', a.fiveHour && a.fiveHour.pct, a.fiveHour && a.fiveHour.clock ? S('resets', a.fiveHour.clock) : null),
      bar('7d', a.sevenDay && a.sevenDay.pct, a.sevenDay && a.sevenDay.clock ? S('resets', a.sevenDay.clock) : null),
      a.usableAt ? el('div', { class: 'note' }, S('usableAt', new Date(a.usableAt).toLocaleString())) : null,
    );
  }

  function moveSelect(t) {
    const sel = el('select', {
      class: 'small',
      onchange: (e) => {
        const v = Number(e.target.value);
        e.target.value = '';
        if (v) send({ type: 'move', termId: t.termId, slot: v });
      },
    },
    el('option', { value: '' }, S('move')),
    state.accounts.filter((a) => a.number !== t.slot).map((a) =>
      el('option', { value: a.number }, `#${a.number} ${a.label} · 5h ${round(a.fiveHour && a.fiveHour.pct)}%`)));
    return sel;
  }

  function terminalCard(t) {
    const st = t.state || 'idle';
    return el('div', { class: `card term${t.active ? ' active' : ''}` },
      el('div', { class: 'card-head' },
        convoTitle('t:' + t.termId, t, t.name, t.name),
        el('span', { class: `state ${st}` }, t.state ? S(`state_${t.state}`) : S('noData')),
      ),
      convoBody('t:' + t.termId, t),
      el('div', { class: 'tags' },
        el('span', { class: 'tag' }, accountName(t.slot)),
        t.cwd ? el('span', { class: 'tag' }, t.cwd) : null,
        t.model ? el('span', { class: 'tag' }, t.model) : null,
      ),
      bar(S('context'), t.contextPct, t.contextTokens ? `${Math.round(t.contextTokens / 1000)}k` : null, true),
      el('div', { class: 'actions' },
        el('button', { class: 'small secondary', onclick: () => send({ type: 'focus', termId: t.termId }) }, S('focus')),
        el('button', { class: 'small secondary', onclick: () => send({ type: 'compact', termId: t.termId }) }, S('compact')),
        moveSelect(t),
      ),
    );
  }

  function otherCard(s) {
    return el('div', { class: 'card other' },
      el('div', { class: 'card-head' },
        convoTitle('s:' + s.sessionId, s, s.cwd || s.sessionId.slice(0, 8), null),
        el('span', { class: `state ${s.state}` }, S(`state_${s.state}`)),
      ),
      convoBody('s:' + s.sessionId, s),
      el('div', { class: 'tags' },
        el('span', { class: 'tag' }, accountName(s.slot)),
        s.title && s.cwd ? el('span', { class: 'tag' }, s.cwd) : null,
        s.model ? el('span', { class: 'tag' }, s.model) : null,
      ),
      bar(S('context'), s.contextPct, null),
      s.termId ? el('div', { class: 'actions' },
        el('button', { class: 'small secondary', title: S('linkHint'), onclick: () => send({ type: 'link', termId: s.termId, slot: s.slot }) }, S('link'))) : null,
    );
  }

  function render() {
    if (!state) return;
    root.replaceChildren();

    if (state.cswapMissing) root.appendChild(el('div', { class: 'banner bad' }, S('cswapMissing')));
    if (state.error) root.appendChild(el('div', { class: 'banner warn' }, S('cswapError', state.error)));
    if (state.setup && !state.setup.hooksInstalled) {
      root.appendChild(el('div', { class: 'banner warn' },
        el('div', {}, S('setupMissing')),
        el('button', { class: 'small', onclick: () => send({ type: 'setup' }) }, S('setupButton'))));
    } else if (state.setup && state.setup.statusLine === 'other') {
      root.appendChild(el('div', { class: 'banner' },
        el('div', {}, S('setupOtherStatusLine')),
        el('button', { class: 'small secondary', onclick: () => send({ type: 'setup' }) }, S('setupButton'))));
    }

    root.appendChild(el('div', { class: 'section-head' },
      el('h3', {}, S('accounts')),
      el('span', { class: 'muted-text' }, state.fetchedAt ? S('updated', relTime(state.fetchedAt)) : ''),
      el('button', { class: 'icon', title: S('refresh'), onclick: () => send({ type: 'refresh' }) }, '⟳'),
    ));
    if (!state.accounts.length) root.appendChild(el('p', { class: 'empty' }, S('noAccounts')));
    state.accounts.forEach((a) => root.appendChild(accountCard(a)));
    root.appendChild(el('div', { class: 'row-buttons' },
      el('button', { onclick: () => send({ type: 'newBest' }), disabled: !state.accounts.length }, S('openBest')),
      el('button', { class: 'secondary', onclick: () => send({ type: 'addAccount' }) }, S('addAccount')),
    ));

    root.appendChild(el('div', { class: 'section-head' }, el('h3', {}, S('terminals'))));
    if (!state.terminals.length) root.appendChild(el('p', { class: 'empty' }, S('noTerminals')));
    state.terminals.forEach((t) => root.appendChild(terminalCard(t)));

    if (state.others.length) {
      root.appendChild(el('div', { class: 'section-head' }, el('h3', {}, S('otherSessions'))));
      root.appendChild(el('p', { class: 'muted-text' }, S('otherSessionsHint')));
      state.others.forEach((s) => root.appendChild(otherCard(s)));
    }
  }

  window.addEventListener('message', (e) => {
    state = e.data;
    render();
  });
  // Refresh relative times without waiting for new data.
  setInterval(render, 15000);
  send({ type: 'ready' });
})();
