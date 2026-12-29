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
  function addTab(id, label, load) {
    const tab = document.createElement('div');
    tab.className = 'tab';
    tab.textContent = label;
    tab.onclick = () => { switchTab(id, tab); load(); };
    tabs.appendChild(tab);
    const page = document.createElement('div');
    page.id = 'tab-' + id;
    page.className = 'hidden';
    document.body.insertBefore(page, document.getElementById('user-modal'));
    return page;
  }

  function el(tag, text, cls) {
    const e = document.createElement(tag);
    if (text) e.textContent = text;
    if (cls) e.className = cls;
    return e;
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

  const orders = addTab('orders', 'Orders', loadOrders);
  const chats = addTab('invites', 'Invite Links', loadChats);

  async function loadOrders() {
    orders.textContent = 'Loading...';
    try {
      const d = await api('/admin-api/orders');
      orders.textContent = d.results.length ? '' : 'No active group, channel or view orders.';
      for (const o of d.results) {
        const card = el('div', '', 'card');
        card.appendChild(el('div', `#${o.id} · ${o.campaign_type} · ${o.first_name || o.advertiser_id}${o.username ? ' @' + o.username : ''}`, 'user-name'));
        card.appendChild(el('div', o.destination, 'user-meta'));
        card.appendChild(el('div', `Ordered ${o.quantity} · Delivered ${o.delivered} (by admin ${o.byAdmin}) · Remaining ${o.remaining}` +
          (o.joins === null ? '' : ` · Verified joins ${o.joins}`), 'user-meta'));
        const row = el('div', '', 'flex');
        row.appendChild(button('📋 Copy link', 'btn-blue', async () => {
          if (o.campaign_type === 'views') return copy(o.destination);
          if (o.campaign_type.startsWith('premium')) return copy(o.destination + '?boost');
          const r = await api('/admin-api/orders/link', { id: o.id });
          await copy(r.link);
        }));
        if (!o.campaign_type.startsWith('premium')) row.appendChild(button('➕ Add delivered', 'btn-green', async () => {
          const quantity = Number(prompt(`How many delivered? (remaining ${o.remaining})`));
          if (!quantity) return;
          const note = prompt('Where did they come from? (website or source)');
          if (!note) return;
          if (!confirm(`Deduct ${(quantity * o.unit_price).toLocaleString()} DRAGON from this order to your balance?`)) return;
          await api('/admin-api/orders/deliver', { id: o.id, quantity, note });
          await loadOrders();
        }));
        card.appendChild(row);
        orders.appendChild(card);
      }
    } catch (e) { orders.textContent = 'Error: ' + e.message; }
  }

  async function loadChats() {
    chats.textContent = 'Loading...';
    try {
      const d = await api('/admin-api/chats');
      chats.textContent = d.results.length ? '' : 'The bot is not in any group or channel yet.';
      for (const c of d.results) {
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
