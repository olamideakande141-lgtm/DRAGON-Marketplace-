// orders-panel.js - adds the Orders and Invite Links tabs to admin.html
(() => {
  // Escape names and text typed by users before the old tabs put them into HTML
  const clean = v => typeof v === 'string' ? v.replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;').replace(/"/g,'&quot;')
    : Array.isArray(v) ? v.map(clean)
    : v && typeof v === 'object' ? Object.fromEntries(Object.entries(v).map(([k, x]) => [k, clean(x)])) : v;
  const rawApi = window.api;
  window.api = async (path, body) => {
    const data = await rawApi(path, body);
    return /^\/admin-api\/(users|user|reports|support\/tickets)(\?|$)/.test(path) ? clean(data) : data;
  };

  const tabs = document.querySelector('.tabs');
  function el(tag, text, cls) {
    const e = document.createElement(tag);
    if (text) e.textContent = text;
    if (cls) e.className = cls;
    return e;
  }

  function addTab(id, label, load) {
    const tab = el('div', label, 'tab');
    tab.onclick = () => { switchTab(id, tab); load(); };
    tabs.appendChild(tab);
    const page = el('div', '', 'hidden');
    page.id = 'tab-' + id;
    document.body.insertBefore(page, document.getElementById('user-modal'));
    return page;
  }

  const style = document.createElement('style');
  style.textContent = `
    .tabs { display:none; }
    .bar { display:flex; align-items:center; gap:12px; margin-bottom:14px; }
    .bar button { width:44px; height:44px; padding:0; font-size:22px; background:var(--card); color:var(--text); }
    .bar b { font-size:17px; }
    .drawer-bg { position:fixed; inset:0; background:rgba(0,0,0,.6); z-index:900; }
    .drawer { width:250px; max-width:80%; height:100%; background:var(--card); padding:16px; overflow-y:auto; }
    .drawer button { display:block; text-align:left; margin-bottom:4px; background:none; color:var(--text); font-size:15px; }
    .drawer button.on { background:var(--primary); }
    .chips { display:flex; flex-wrap:wrap; gap:8px; margin-bottom:12px; }
    .chips button { flex:1; padding:8px 4px; font-size:12px; background:var(--card); color:var(--muted); }
    .chips button.on { background:var(--primary); color:#fff; }
    .line { display:flex; justify-content:space-between; gap:10px; padding:7px 0; border-bottom:1px solid var(--border); font-size:14px; }
    .line:last-child { border-bottom:none; }
    details { margin-bottom:10px; }
    summary { font-weight:700; padding:12px; background:var(--card2); border-radius:12px; margin-bottom:8px; cursor:pointer; }
    #tab-dash > .grid { display:none; }
  `;
  document.head.appendChild(style);

  function chips(options, current, pick) {
    const row = el('div', '', 'chips');
    for (const [label, value] of options) {
      const b = el('button', label, value === current ? 'on' : '');
      b.onclick = () => pick(value);
      row.appendChild(b);
    }
    return row;
  }

  function button(label, cls, run) {
    const b = el('button', label, cls + ' btn-sm');
    b.onclick = async () => {
      b.disabled = true;
      try { await run(); } catch (e) { alert(e.message); }
      b.disabled = false;
    };
    return b;
  }

  async function copy(text) {
    try { await navigator.clipboard.writeText(text); alert('Copied'); }
    catch { prompt('Copy this link:', text); }
  }

  const orders = addTab('orders', 'Orders', () => loadOrders());
  const chats = addTab('invites', 'Invite Links', () => loadChats());

  // Hamburger menu
  const bar = el('div', '', 'bar');
  const burger = el('button', '☰');
  const title = el('b', 'Dashboard');
  bar.append(burger, title);
  tabs.before(bar);
  const icons = ['📊', '🧾', '🚩', '🎧', '👥', '📢', '📣', '📦', '🔗'];
  burger.onclick = () => {
    const bg = el('div', '', 'drawer-bg');
    const drawer = el('div', '', 'drawer');
    tabs.querySelectorAll('.tab').forEach((tab, i) => {
      const item = el('button', `${icons[i] || '⚙️'}  ${tab.textContent}`, tab.classList.contains('active') ? 'on' : '');
      item.onclick = () => { bg.remove(); title.textContent = tab.textContent; tab.click(); };
      drawer.appendChild(item);
    });
    bg.onclick = e => { if (e.target === bg) bg.remove(); };
    bg.appendChild(drawer);
    document.body.appendChild(bg);
  };

  // Dashboard
  const extra = el('div');
  document.getElementById('tab-dash').appendChild(extra);
  tabs.firstElementChild.addEventListener('click', () => loadStats());
  let statDays = 1, statRange = '', orderRange = '';

  // From / To picker. Returns a row that calls pick with a query string
  function datePicker(current, pick) {
    const saved = new URLSearchParams(current);
    const row = el('div', '', 'flex');
    const inputs = ['from', 'to'].map(name => {
      const input = el('input');
      input.type = 'date';
      input.title = name;
      input.value = saved.get(name) || '';
      input.style.flex = '1';
      input.style.minWidth = '0';
      row.appendChild(input);
      return input;
    });
    row.appendChild(button('Show', 'btn-blue', async () => {
      const [from, to] = inputs.map(i => i.value);
      if (!from || !to || from > to) return alert('Choose a From date and a later To date.');
      pick(`&from=${from}&to=${to}`);
    }));
    return row;
  }

  async function loadStats() {
    try {
      const d = await api('/admin-api/orders/stats?days=' + statDays + statRange);
      extra.textContent = '';
      extra.appendChild(chips([['Today', 1], ['7 days', 7], ['30 days', 30], ['All', 0]], statRange ? null : statDays, v => { statDays = v; statRange = ''; loadStats(); }));
      extra.appendChild(datePicker(statRange, q => { statRange = q; loadStats(); }));
      const section = (name, rows) => {
        const card = el('div', '', 'card');
        card.appendChild(el('div', name, 'user-name'));
        for (const [label, value] of rows) {
          const line = el('div', '', 'line');
          line.append(el('span', label), el('b', value));
          card.appendChild(line);
        }
        extra.appendChild(card);
      };
      for (const [name, rows] of d.groups) section(name, rows.map(([l, v]) => [l, Number(v).toLocaleString()]));
      section('🏆 Top earners', d.top.length
        ? d.top.map((u, i) => [`${i + 1}. ${u.first_name || u.telegram_id}`, Number(u.earned).toLocaleString()])
        : [['No earnings in this period', '']]);
    } catch (e) { extra.textContent = 'Error: ' + e.message; }
  }
  loadStats();

  // Ban button in the user window
  const banButton = el('button', '⛔ Ban user', 'btn-red');
  banButton.style.marginBottom = '12px';
  document.querySelector('#user-modal .action-grid').after(banButton);
  let banned = false;
  const showBan = value => { banned = value; banButton.textContent = value ? '♻️ Unban user' : '⛔ Ban user'; };

  const openUser = window.openUserModal;
  window.openUserModal = async id => {
    showBan(false);
    await openUser(id);
    try { showBan((await api('/admin-api/orders/ban?id=' + id)).banned); } catch {}
  };
  banButton.onclick = async () => {
    const reason = document.getElementById('modal-reason').value.trim();
    if (!banned && reason.length < 3) return alert('Type the reason in the Reason box first.');
    if (!confirm(banned ? 'Unban this user?' : 'Ban this user from the whole bot?')) return;
    try { showBan((await api('/admin-api/orders/ban', { id: currentUserId, ban: !banned, reason })).banned); }
    catch (e) { alert(e.message); }
  };

  // Proofs: the advertiser's examples next to the earner's screenshot
  const status = document.getElementById('proof-status');
  status.innerHTML = '';
  [['both', 'Submitted and escalated'], ['pending_admin', 'Submitted by advertiser'], ['escalated', 'Escalated']]
    .forEach(([value, label]) => status.add(new Option(label, value)));

  // Tap a screenshot to see it full screen, tap again to close
  function zoom(src) {
    const bg = el('div', '', 'drawer-bg');
    bg.style.zIndex = 2000;
    const big = el('img');
    big.src = src;
    big.style.cssText = 'width:100%;height:100%;object-fit:contain';
    bg.appendChild(big);
    bg.onclick = () => bg.remove();
    document.body.appendChild(bg);
  }

  // Screenshots need the admin login header, so they are fetched and then shown
  async function picture(box, label, fileId) {
    box.appendChild(el('div', label, 'proof-label'));
    const img = el('img', '', 'proof-img');
    box.appendChild(img);
    try {
      const res = await fetch('/admin-api/orders/file?id=' + encodeURIComponent(fileId), { headers: { 'X-Telegram-Init-Data': initData } });
      if (!res.ok) throw new Error();
      img.src = URL.createObjectURL(await res.blob());
      img.onclick = () => zoom(img.src);
    } catch { img.replaceWith(el('div', 'Could not load this image.', 'user-meta')); }
  }

  window.loadSubmissions = async () => {
    const box = document.getElementById('submissions-list');
    box.textContent = 'Loading...';
    try {
      const d = await api('/admin-api/orders/proofs?status=' + status.value);
      box.textContent = d.results.length ? '' : 'No proofs in this list.';
      for (const s of d.results) {
        const card = el('div', '', 'card');
        card.appendChild(el('div', `Task #${s.task_id}: ${s.title} (${Number(s.reward).toLocaleString()} DRAGON)`, 'user-name'));
        card.appendChild(el('div', `${s.status} · Advertiser ${s.advertiser_id} · Earner ${s.telegram_id}`, 'user-meta'));
        if (s.instructions) card.appendChild(el('div', s.instructions, 'user-meta'));
        let examples = [];
        try { examples = JSON.parse(s.reference_screenshots || '[]'); } catch {}
        if (Array.isArray(examples)) examples.forEach((id, i) => picture(card, `Advertiser example ${i + 1}`, id));
        picture(card, 'Earner screenshot', s.proof_file_id);
        if (['pending', 'pending_admin', 'escalated'].includes(s.status)) {
          const row = el('div', '', 'flex');
          row.appendChild(button('Approve & Pay', 'btn-green', () => approveSub(s.id)));
          row.appendChild(button('Reject', 'btn-red', () => rejectSub(s.id)));
          card.appendChild(row);
        }
        box.appendChild(card);
      }
    } catch (e) { box.textContent = 'Error: ' + e.message; }
  };

  // Orders, grouped by category
  let orderDays = 30, orderType = 'All';
  const CATEGORIES = [['📢 Channels', ['channel']], ['👥 Groups', ['group']], ['👁 Views', ['views']],
    ['❤️ Reactions', ['reactions']], ['🤖 Bots and Mini Apps', ['bot', 'miniapp']], ['⚡ Boost', ['premium7', 'premium30']]];

  function orderCard(o) {
    const card = el('div', '', 'card');
    card.appendChild(el('div', `#${o.id} · ${o.first_name || o.advertiser_id}${o.username ? ' @' + o.username : ''}`, 'user-name'));
    card.appendChild(el('div', o.destination, 'user-meta'));
    card.appendChild(el('div', `${o.status} · Ordered ${o.quantity} · Delivered ${o.delivered} · Remaining ${o.remaining}` +
      (o.joins === null ? '' : ` · Link joins ${o.joins}`), 'user-meta'));
    card.appendChild(button('📋 Copy link', 'btn-blue', async () => {
      if (o.status !== 'active') return copy(o.destination);
      if (['channel', 'group'].includes(o.campaign_type)) return copy((await api('/admin-api/orders/link', { id: o.id })).link);
      return copy(o.campaign_type.startsWith('premium') ? o.destination + '?boost' : o.destination);
    }));
    if (o.status === 'active' && ['channel', 'group'].includes(o.campaign_type)) {
      card.appendChild(button('➕ Add delivered', 'btn-green', async () => {
        const quantity = Number(prompt(`How many delivered? (remaining ${o.remaining})`));
        if (!quantity) return;
        if (!confirm(`Move ${(quantity * o.unit_price).toLocaleString()} DRAGON from this order to your balance?`)) return;
        await api('/admin-api/orders/deliver', { id: o.id, quantity });
        await loadOrders();
      }));
    }
    return card;
  }

  async function loadOrders() {
    orders.textContent = 'Loading...';
    try {
      const d = await api('/admin-api/orders?days=' + orderDays + orderRange);
      orders.textContent = '';
      orders.appendChild(chips([['Today', 1], ['Last 7 days', 7], ['Last 30 days', 30]], orderRange ? null : orderDays, v => { orderDays = v; orderRange = ''; loadOrders(); }));
      orders.appendChild(datePicker(orderRange, q => { orderRange = q; loadOrders(); }));
      if (!d.results.length) orders.appendChild(el('div', 'No orders in this period.', 'card'));
      orders.appendChild(chips([['All', 'All'], ...CATEGORIES.map(([name]) => [name, name])], orderType, v => { orderType = v; loadOrders(); }));
      const shown = CATEGORIES.filter(([name]) => orderType === 'All' || name === orderType);
      if (d.results.length && !d.results.some(o => shown.some(([, types]) => types.includes(o.campaign_type)))) {
        orders.appendChild(el('div', 'No orders in this category.', 'card'));
      }
      for (const [name, types] of shown) {
        const list = d.results.filter(o => types.includes(o.campaign_type));
        if (!list.length) continue;
        const group = el('details');
        group.open = orderType !== 'All';
        group.appendChild(el('summary', `${name} (${list.length})`));
        list.forEach(o => group.appendChild(orderCard(o)));
        orders.appendChild(group);
      }
    } catch (e) { orders.textContent = 'Error: ' + e.message; }
  }

  let chatType = 'all', chatDays = 0;
  // Link dates are stored in UTC
  function inPeriod(created) {
    if (!chatDays) return true;
    if (!created) return false;
    if (chatDays === 1) return created.slice(0, 10) === new Date().toISOString().slice(0, 10);
    return Date.now() - Date.parse(created.replace(' ', 'T') + 'Z') <= chatDays * 86400000;
  }

  async function loadChats() {
    chats.textContent = 'Loading...';
    try {
      const d = await api('/admin-api/chats');
      chats.textContent = '';
      chats.appendChild(chips([['All', 'all'], ['📢 Channels', 'channel'], ['👥 Groups', 'group']], chatType, v => { chatType = v; loadChats(); }));
      chats.appendChild(chips([['Any date', 0], ['Today', 1], ['Last 7 days', 7], ['Last 30 days', 30]], chatDays, v => { chatDays = v; loadChats(); }));
      const list = d.results.filter(c => (chatType === 'all' || (chatType === 'channel' ? c.type === 'channel' : c.type !== 'channel')) && inPeriod(c.created_at));
      if (!list.length) chats.appendChild(el('div', 'Nothing matches these filters.', 'card'));
      for (const c of list) {
        const card = el('div', '', 'card');
        card.appendChild(el('div', `${c.title} (${c.type})`, 'user-name'));
        card.appendChild(el('div', c.link || 'No active link', 'user-meta'));
        const row = el('div', '', 'flex');
        row.appendChild(button(c.link ? '🔁 New link' : '➕ Create', 'btn-green', async () => {
          await api('/admin-api/chats/create', { chat_id: c.chat_id });
          await loadChats();
        }));
        if (c.link) {
          row.appendChild(button('📋 Copy', 'btn-blue', () => copy(c.link)));
          row.appendChild(button('🗑 Revoke', 'btn-red', async () => {
            if (!confirm('Revoke this link?')) return;
            await api('/admin-api/chats/revoke', { chat_id: c.chat_id });
            await loadChats();
          }));
        }
        card.appendChild(row);
        chats.appendChild(card);
      }
    } catch (e) { chats.textContent = 'Error: ' + e.message; }
  }
})();
