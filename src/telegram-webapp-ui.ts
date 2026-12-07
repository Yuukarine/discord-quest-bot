const WEBAPP_CSP = [
  "default-src 'none'",
  "script-src 'unsafe-inline' https://telegram.org",
  "style-src 'unsafe-inline'",
  "connect-src 'self'",
  "img-src 'self' data:",
  "object-src 'none'",
  "base-uri 'none'",
  "form-action 'none'",
  "frame-ancestors 'self' https://web.telegram.org https://*.telegram.org",
].join("; ");

const HTML = `<!DOCTYPE html>
<html lang="vi">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1, maximum-scale=1, user-scalable=no, viewport-fit=cover" />
  <title>Yuuka · Quản lý Telegram</title>
  <script src="https://telegram.org/js/telegram-web-app.js"></script>
  <style>
    :root {
      --bg: var(--tg-theme-secondary-bg-color, #0f1117);
      --card: var(--tg-theme-section-bg-color, var(--tg-theme-bg-color, #181c26));
      --text: var(--tg-theme-text-color, #f1f5f9);
      --hint: var(--tg-theme-hint-color, #94a3b8);
      --accent: var(--tg-theme-button-color, #6366f1);
      --accent-text: var(--tg-theme-button-text-color, #ffffff);
      --danger: var(--tg-theme-destructive-text-color, #ef4444);
      --ok: #22c55e;
      --warn: #f59e0b;
      --border: rgba(148, 163, 184, 0.16);
      --radius: 14px;
    }
    * { box-sizing: border-box; -webkit-tap-highlight-color: transparent; }
    html, body {
      margin: 0; padding: 0;
      background: var(--bg); color: var(--text);
      font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, Inter, sans-serif;
      font-size: 14px; line-height: 1.45;
      min-height: 100vh;
    }
    body { padding-bottom: 84px; }
    .header {
      position: sticky; top: 0; z-index: 20;
      background: var(--card);
      border-bottom: 1px solid var(--border);
      padding: 12px 16px;
      display: flex; align-items: center; justify-content: space-between; gap: 10px;
    }
    .brand { display: flex; align-items: center; gap: 10px; min-width: 0; }
    .logo {
      width: 34px; height: 34px; border-radius: 10px;
      background: linear-gradient(135deg, #6366f1, #0ea5e9);
      display: flex; align-items: center; justify-content: center;
      font-size: 17px; flex-shrink: 0;
    }
    .brand-title { font-weight: 700; font-size: 15px; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
    .brand-sub { font-size: 12px; color: var(--hint); }
    .badge {
      display: inline-flex; align-items: center; gap: 4px;
      padding: 3px 9px; border-radius: 999px; font-size: 11px; font-weight: 600;
      background: rgba(99, 102, 241, 0.15); color: var(--accent);
      white-space: nowrap;
    }
    .badge.ok { background: rgba(34, 197, 94, 0.15); color: var(--ok); }
    .badge.danger { background: rgba(239, 68, 68, 0.16); color: var(--danger); }
    .badge.warn { background: rgba(245, 158, 11, 0.16); color: var(--warn); }
    .badge.muted { background: rgba(148, 163, 184, 0.14); color: var(--hint); }

    .container { padding: 14px 14px 24px; max-width: 680px; margin: 0 auto; }
    .card {
      background: var(--card);
      border: 1px solid var(--border);
      border-radius: var(--radius);
      padding: 14px;
      margin-bottom: 12px;
    }
    .card-title { font-size: 15px; font-weight: 700; margin: 0 0 6px; display: flex; align-items: center; justify-content: space-between; gap: 8px; }
    .muted { color: var(--hint); font-size: 12.5px; }
    .grid-2 { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 10px; margin-bottom: 12px; }
    .stat-card {
      background: var(--card); border: 1px solid var(--border); border-radius: var(--radius);
      padding: 12px;
    }
    .stat-val { font-size: 21px; font-weight: 800; margin-top: 2px; }
    .stat-label { font-size: 12px; color: var(--hint); }

    .btn {
      appearance: none; border: none; border-radius: 11px;
      padding: 10px 14px; font-size: 13.5px; font-weight: 600; cursor: pointer;
      display: inline-flex; align-items: center; justify-content: center; gap: 6px;
      background: var(--accent); color: var(--accent-text);
      transition: opacity 0.15s, transform 0.08s;
    }
    .btn:active { transform: scale(0.98); opacity: 0.9; }
    .btn:disabled { opacity: 0.45; cursor: not-allowed; }
    .btn.secondary { background: rgba(148, 163, 184, 0.14); color: var(--text); }
    .btn.danger { background: rgba(239, 68, 68, 0.16); color: var(--danger); }
    .btn.danger-solid { background: var(--danger); color: #fff; }
    .btn.ok { background: rgba(34, 197, 94, 0.18); color: var(--ok); }
    .btn.sm { padding: 7px 11px; font-size: 12.5px; border-radius: 9px; }
    .btn.full { width: 100%; }
    .btn-row { display: flex; flex-wrap: wrap; gap: 8px; }

    .input, .textarea, .select {
      width: 100%; padding: 10px 12px; border-radius: 10px;
      border: 1px solid var(--border); background: var(--bg); color: var(--text);
      font-size: 14px; font-family: inherit; outline: none;
    }
    .input:focus, .textarea:focus { border-color: var(--accent); }
    .textarea { min-height: 96px; resize: vertical; }
    .field { margin-bottom: 12px; }
    .field label { display: block; font-size: 12.5px; font-weight: 600; margin-bottom: 5px; color: var(--text); }

    .list-item {
      background: var(--card); border: 1px solid var(--border); border-radius: var(--radius);
      padding: 12px 14px; margin-bottom: 10px; cursor: pointer;
    }
    .list-item:active { opacity: 0.85; }
    .item-top { display: flex; align-items: center; justify-content: space-between; gap: 8px; }
    .item-name { font-weight: 700; font-size: 14.5px; word-break: break-word; }
    .item-meta { display: flex; flex-wrap: wrap; gap: 6px; margin-top: 6px; align-items: center; }

    .progress { height: 6px; border-radius: 999px; background: rgba(148, 163, 184, 0.16); overflow: hidden; margin-top: 8px; }
    .progress > div { height: 100%; background: var(--accent); border-radius: 999px; }

    .pills { display: flex; flex-wrap: wrap; gap: 6px; margin-bottom: 12px; }
    .pill {
      border: 1px solid var(--border); background: var(--card); color: var(--text);
      padding: 6px 11px; border-radius: 999px; font-size: 12.5px; font-weight: 600; cursor: pointer;
    }
    .pill.active { background: var(--accent); color: var(--accent-text); border-color: transparent; }

    .switch-row {
      display: flex; align-items: center; justify-content: space-between; gap: 12px;
      padding: 10px 0; border-bottom: 1px solid var(--border);
    }
    .switch-row:last-child { border-bottom: none; }
    .switch-label { font-weight: 600; font-size: 13.5px; }
    .switch-sub { font-size: 12px; color: var(--hint); }
    .toggle {
      position: relative; width: 44px; height: 26px; flex-shrink: 0;
    }
    .toggle input { opacity: 0; width: 0; height: 0; }
    .slider {
      position: absolute; inset: 0; border-radius: 999px; cursor: pointer;
      background: rgba(148, 163, 184, 0.35); transition: 0.2s;
    }
    .slider:before {
      content: ""; position: absolute; width: 20px; height: 20px; left: 3px; top: 3px;
      background: #fff; border-radius: 50%; transition: 0.2s;
    }
    .toggle input:checked + .slider { background: var(--ok); }
    .toggle input:checked + .slider:before { transform: translateX(18px); }
    .toggle input:disabled + .slider { opacity: 0.4; cursor: not-allowed; }

    .check-row {
      display: flex; align-items: center; gap: 10px;
      padding: 9px 10px; border-radius: 10px; border: 1px solid var(--border);
      margin-bottom: 6px; cursor: pointer; background: var(--bg);
    }
    .check-row input { width: 18px; height: 18px; accent-color: var(--accent); flex-shrink: 0; }

    .tabs {
      position: fixed; bottom: 0; left: 0; right: 0; z-index: 30;
      background: var(--card); border-top: 1px solid var(--border);
      display: flex; justify-content: space-around; align-items: center;
      padding: 6px 4px calc(6px + env(safe-area-inset-bottom));
    }
    .tab-btn {
      flex: 1; background: none; border: none; color: var(--hint);
      display: flex; flex-direction: column; align-items: center; gap: 2px;
      padding: 4px 2px; font-size: 10.5px; font-weight: 600; cursor: pointer;
    }
    .tab-btn .ico { font-size: 18px; line-height: 1.1; }
    .tab-btn.active { color: var(--accent); }

    .sheet-backdrop {
      position: fixed; inset: 0; z-index: 50;
      background: rgba(0, 0, 0, 0.58);
      display: flex; align-items: flex-end; justify-content: center;
    }
    .sheet {
      width: 100%; max-width: 680px; max-height: 90vh; overflow-y: auto;
      background: var(--card); border-radius: 18px 18px 0 0;
      padding: 16px 16px calc(20px + env(safe-area-inset-bottom));
      border-top: 1px solid var(--border);
    }
    .sheet-head {
      display: flex; align-items: center; justify-content: space-between; gap: 8px;
      margin-bottom: 12px; padding-bottom: 10px; border-bottom: 1px solid var(--border);
    }
    .sheet-title { font-size: 16px; font-weight: 800; }

    .toast {
      position: fixed; top: 64px; left: 50%; transform: translateX(-50%);
      z-index: 80; max-width: 92vw;
      background: #1e293b; color: #f8fafc; border: 1px solid var(--border);
      padding: 10px 14px; border-radius: 12px; font-size: 13px; font-weight: 600;
      box-shadow: 0 8px 24px rgba(0,0,0,0.35);
    }
    .toast.err { background: #7f1d1d; color: #fee2e2; }
    .toast.ok { background: #14532d; color: #dcfce7; }

    .preview-box {
      background: var(--bg); border: 1px dashed var(--border);
      border-radius: 12px; padding: 12px; white-space: pre-wrap; word-break: break-word;
      font-size: 13px;
    }
    .section-label { font-size: 12px; font-weight: 700; color: var(--hint); text-transform: uppercase; letter-spacing: 0.4px; margin: 14px 0 6px; }
    .center-box { text-align: center; padding: 48px 18px; }
    .empty { text-align: center; padding: 28px 12px; color: var(--hint); font-size: 13px; }
    .hidden { display: none !important; }
  </style>
</head>
<body>
  <header class="header">
    <div class="brand">
      <div class="logo">🤖</div>
      <div>
        <div class="brand-title">Yuuka · Quản lý Telegram</div>
        <div class="brand-sub" id="hdr-sub">Đang kết nối...</div>
      </div>
    </div>
    <div style="display:flex;align-items:center;gap:6px;">
      <span class="badge" id="hdr-role">...</span>
      <button class="btn secondary sm hidden" id="btn-homescreen" title="Ghim ra màn hình chính">📲</button>
      <button class="btn secondary sm hidden" id="btn-fullscreen" title="Toàn màn hình">⛶</button>
      <button class="btn secondary sm" id="btn-refresh" title="Tải lại">🔄</button>
    </div>
  </header>

  <main class="container" id="app">
    <div class="center-box">
      <div style="font-size:32px;margin-bottom:8px;">⏳</div>
      <div style="font-weight:700;font-size:15px;">Đang tải bảng quản lý Yuuka...</div>
      <div class="muted" style="margin-top:4px;">Đang xác thực tài khoản Telegram của bạn</div>
    </div>
  </main>

  <nav class="tabs hidden" id="tab-bar"></nav>
  <div id="sheet-root"></div>
  <div id="toast-root"></div>

<script>
(() => {
  const tg = window.Telegram && window.Telegram.WebApp ? window.Telegram.WebApp : null;
  if (tg) {
    tg.ready();
    tg.expand();
    const fsBtn = document.getElementById("btn-fullscreen");
    if (fsBtn && typeof tg.requestFullscreen === "function") {
      fsBtn.classList.remove("hidden");
      fsBtn.onclick = () => {
        try {
          if (tg.isFullscreen && typeof tg.exitFullscreen === "function") tg.exitFullscreen();
          else tg.requestFullscreen();
        } catch {}
      };
    }
    const hsBtn = document.getElementById("btn-homescreen");
    if (hsBtn && typeof tg.addToHomeScreen === "function") {
      const showHs = () => {
        hsBtn.classList.remove("hidden");
        hsBtn.onclick = () => { try { tg.addToHomeScreen(); } catch {} };
      };
      if (typeof tg.checkHomeScreenStatus === "function") {
        try {
          tg.checkHomeScreenStatus(status => {
            if (status === "missed" || status === "unknown") showHs();
          });
        } catch { showHs(); }
      } else {
        showHs();
      }
    }
  }

  let STATE = null;
  let ACTIVE_TAB = "overview";
  let GROUP_FILTER = "all";
  let GROUP_SEARCH = "";
  let BC_MODE = "selected";
  let BC_SELECTED = new Set();
  let BC_STYLE = "info";
  let BC_TITLE = "";
  let BC_BODY = "";
  let BC_MANUAL_ID = "";

  const TAB_META = {
    overview: { ico: "🏠", label: "Tổng quan" },
    admins: { ico: "👥", label: "Quản trị" },
    groups: { ico: "💬", label: "Nhóm chat" },
    broadcast: { ico: "📢", label: "Thông báo" },
    settings: { ico: "⚙️", label: "Cài đặt" },
    audit: { ico: "📋", label: "Lịch sử" },
  };

  function esc(s) {
    return String(s ?? "")
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;")
      .replace(/'/g, "&#39;");
  }

  function haptic(type) {
    try {
      if (!tg || !tg.HapticFeedback) return;
      if (type === "ok" || type === "err") tg.HapticFeedback.notificationOccurred(type === "ok" ? "success" : "error");
      else tg.HapticFeedback.impactOccurred("light");
    } catch {}
  }

  let toastTimer = null;
  function showToast(msg, kind = "ok") {
    const root = document.getElementById("toast-root");
    const safeKind = kind === "err" ? "err" : "ok";
    root.innerHTML = '<div class="toast ' + safeKind + '">' + esc(msg) + '</div>';
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => { root.innerHTML = ""; }, 3200);
  }

  function askConfirm(text) {
    return new Promise(resolve => {
      if (tg && typeof tg.showConfirm === "function") {
        tg.showConfirm(text, ok => resolve(Boolean(ok)));
      } else {
        resolve(window.confirm(text));
      }
    });
  }

  function fmtTime(ms) {
    if (!ms) return "";
    const d = new Date(ms);
    return d.toLocaleString("vi-VN", {
      timeZone: "Asia/Ho_Chi_Minh",
      day: "2-digit", month: "2-digit", hour: "2-digit", minute: "2-digit",
    });
  }

  function groupDisplayName(g) {
    return g.displayName ? g.displayName : ("Nhóm " + g.chatId);
  }

  async function apiFetch(path, options = {}) {
    const initData = tg && tg.initData ? tg.initData : "";
    const res = await fetch(path, {
      method: options.method || "GET",
      headers: {
        "Content-Type": "application/json",
        "X-Telegram-Init-Data": initData,
      },
      body: options.body ? JSON.stringify(options.body) : undefined,
    });
    const data = await res.json().catch(() => ({ ok: false, error: "Phản hồi máy chủ không hợp lệ." }));
    if (!res.ok || !data.ok) {
      throw new Error(data.error || "Thao tác thất bại.");
    }
    return data;
  }

  async function loadState(silent = false) {
    try {
      const data = await apiFetch("/telegram/app/api/state");
      STATE = data;
      if (!STATE.allowedTabs.includes(ACTIVE_TAB)) ACTIVE_TAB = "overview";
      document.getElementById("hdr-sub").textContent = STATE.user.name + " · Riêng Telegram";
      const roleEl = document.getElementById("hdr-role");
      roleEl.textContent = STATE.roleLabel;
      roleEl.className = "badge " + (STATE.role === "owner" ? "ok" : "");
      renderTabs();
      renderMain();
      if (!silent) haptic("tap");
    } catch (err) {
      document.getElementById("tab-bar").classList.add("hidden");
      document.getElementById("app").innerHTML =
        '<div class="center-box">' +
          '<div style="font-size:38px;margin-bottom:10px;">🔒</div>' +
          '<div style="font-weight:800;font-size:16px;margin-bottom:6px;">Không thể mở ứng dụng</div>' +
          '<div class="muted">' + esc(err.message) + '</div>' +
          '<div style="margin-top:16px;"><button class="btn secondary" id="btn-retry-init">Thử tải lại</button></div>' +
        '</div>';
      const retry = document.getElementById("btn-retry-init");
      if (retry) retry.onclick = () => loadState();
    }
  }

  function renderTabs() {
    const bar = document.getElementById("tab-bar");
    bar.classList.remove("hidden");
    bar.innerHTML = STATE.allowedTabs.map(t => {
      const m = TAB_META[t] || { ico: "•", label: t };
      return '<button class="tab-btn ' + (t === ACTIVE_TAB ? "active" : "") + '" data-tab="' + t + '">' +
        '<span class="ico">' + m.ico + '</span><span>' + esc(m.label) + '</span></button>';
    }).join("");
    bar.querySelectorAll(".tab-btn").forEach(btn => {
      btn.onclick = () => {
        haptic("tap");
        ACTIVE_TAB = btn.getAttribute("data-tab");
        renderTabs();
        renderMain();
        window.scrollTo({ top: 0, behavior: "smooth" });
      };
    });
  }

  function renderMain() {
    const root = document.getElementById("app");
    if (ACTIVE_TAB === "overview") root.innerHTML = viewOverview();
    else if (ACTIVE_TAB === "admins") root.innerHTML = viewAdmins();
    else if (ACTIVE_TAB === "groups") root.innerHTML = viewGroups();
    else if (ACTIVE_TAB === "broadcast") root.innerHTML = viewBroadcast();
    else if (ACTIVE_TAB === "settings") root.innerHTML = viewSettings();
    else if (ACTIVE_TAB === "audit") root.innerHTML = viewAudit();
    bindMainEvents();
  }

  function viewOverview() {
    const ov = STATE.overview;
    const isOwner = STATE.role === "owner";
    const statusHtml = ov.aiEnabled
      ? '<span class="badge ok">🟢 Đang hoạt động</span>'
      : '<span class="badge danger">🔴 Đang tạm dừng</span>';
    let toggleBtn = "";
    if (ov.aiEnabled && STATE.canPauseTelegram) {
      toggleBtn = '<button class="btn danger full" id="ov-pause-tg">⏸️ Tạm dừng AI trên Telegram</button>';
    } else if (!ov.aiEnabled && isOwner) {
      toggleBtn = '<button class="btn ok full" id="ov-resume-tg">▶️ Bật lại AI trên Telegram</button>';
    } else if (!ov.aiEnabled) {
      toggleBtn = '<div class="muted">AI đang tạm dừng. Chỉ Chủ bot mới có thể bật lại.</div>';
    }
    const masterNote = ov.masterPaused
      ? '<div class="badge warn" style="margin-top:8px;">⚠️ Công tắc tổng toàn hệ thống đang tạm dừng</div>'
      : "";

    return (
      '<div class="card">' +
        '<div class="card-title"><span>Trạng thái AI Telegram</span>' + statusHtml + '</div>' +
        '<div class="muted" style="margin-bottom:12px;">Bảng điều khiển này chỉ áp dụng cho Telegram, tách biệt hoàn toàn với Discord.</div>' +
        toggleBtn + masterNote +
      '</div>' +
      '<div class="grid-2">' +
        '<div class="stat-card"><div class="stat-label">Lượt hỏi hôm nay</div><div class="stat-val">' + ov.todayRequests.toLocaleString("vi-VN") + '</div><div class="muted">Ngày ' + esc(ov.todayDate) + '</div></div>' +
        '<div class="stat-card"><div class="stat-label">Nhóm hoạt động (48h)</div><div class="stat-val">' + ov.activeGroups48h + '</div><div class="muted">' + ov.jobs48h + ' câu hỏi / 48h</div></div>' +
        '<div class="stat-card"><div class="stat-label">Quản trị viên TG</div><div class="stat-val">' + ov.adminCount + '</div><div class="muted">Mở ' + ov.ceilingOpenCount + '/' + ov.ceilingTotal + ' quyền chung</div></div>' +
        '<div class="stat-card"><div class="stat-label">Sự cố 24h / Đang chờ</div><div class="stat-val">' + ov.errors24h + ' / ' + ov.pendingJobs + '</div><div class="muted">' + (ov.stuckJobs > 0 ? ("⚠️ " + ov.stuckJobs + " câu bị kẹt") : "Hoạt động ổn định") + '</div></div>' +
      '</div>' +
      '<div class="card">' +
        '<div class="card-title"><span>Lối tắt nhanh</span></div>' +
        '<div class="btn-row">' +
          (STATE.allowedTabs.includes("admins") ? '<button class="btn secondary sm" data-jump="admins">👥 Phân quyền Quản trị viên</button>' : "") +
          (STATE.allowedTabs.includes("groups") ? '<button class="btn secondary sm" data-jump="groups">💬 Quản lý từng nhóm</button>' : "") +
          (STATE.allowedTabs.includes("broadcast") ? '<button class="btn secondary sm" data-jump="broadcast">📢 Gửi thông báo</button>' : "") +
          (STATE.allowedTabs.includes("audit") ? '<button class="btn secondary sm" data-jump="audit">📋 Xem lịch sử</button>' : "") +
        '</div>' +
      '</div>' +
      (!isOwner ? (
        '<div class="card">' +
          '<div class="card-title"><span>Phạm vi được Chủ bot giao</span></div>' +
          '<div class="muted" style="margin-bottom:6px;">Nhóm được phép quản lý: <b>' + (STATE.allowedScopes === "*" ? "Tất cả nhóm Telegram" : (STATE.allowedScopes.length + " nhóm")) + '</b></div>' +
          '<div class="muted">Quyền đang mở: <b>' + STATE.effectiveCapabilities.length + '/' + ov.ceilingTotal + '</b></div>' +
        '</div>'
      ) : "")
    );
  }

  function viewAdmins() {
    const items = STATE.admins || [];
    const listHtml = items.length ? items.map(a => {
      const scopeText = a.allowedScopes === "*" ? "Tất cả nhóm" : (a.allowedScopes.length + " nhóm riêng");
      return (
        '<div class="list-item" data-admin="' + esc(a.managerKey) + '">' +
          '<div class="item-top">' +
            '<div class="item-name">' + esc(a.displayName || ("Quản trị viên #" + a.rawId)) + '</div>' +
            '<span class="badge">' + esc(a.presetLabel) + '</span>' +
          '</div>' +
          '<div class="muted">ID: ' + esc(a.rawId) + (a.note ? (" · " + esc(a.note)) : "") + '</div>' +
          '<div class="item-meta">' +
            '<span class="badge ok">' + a.effectiveCount + '/' + STATE.overview.ceilingTotal + ' quyền</span>' +
            '<span class="badge muted">💬 ' + esc(scopeText) + '</span>' +
          '</div>' +
        '</div>'
      );
    }).join("") : '<div class="empty">Chưa có quản trị viên Telegram nào.<br/>Bấm nút bên trên để thêm người phụ quản lý.</div>';

    return (
      '<div class="card">' +
        '<div class="card-title"><span>Đội ngũ quản trị viên Telegram</span></div>' +
        '<div class="muted" style="margin-bottom:10px;">Chỉ định ai được quản lý bot, mở từng quyền chi tiết và chọn nhóm cụ thể họ được phép thao tác.</div>' +
        '<div class="btn-row">' +
          '<button class="btn sm" id="btn-add-admin">➕ Thêm quản trị viên</button>' +
          '<button class="btn secondary sm" id="btn-open-ceiling">🔒 Giới hạn quyền chung (' + STATE.ceiling.length + '/' + STATE.overview.ceilingTotal + ')</button>' +
        '</div>' +
      '</div>' +
      listHtml
    );
  }

  function viewGroups() {
    let list = STATE.groups || [];
    if (GROUP_FILTER === "on") list = list.filter(g => g.aiEnabled && !g.blocked);
    else if (GROUP_FILTER === "off") list = list.filter(g => !g.aiEnabled || g.blocked);
    if (GROUP_SEARCH.trim()) {
      const q = GROUP_SEARCH.trim().toLowerCase();
      list = list.filter(g =>
        g.scopeId.toLowerCase().includes(q) ||
        g.displayName.toLowerCase().includes(q) ||
        g.note.toLowerCase().includes(q)
      );
    }

    const cards = list.length ? list.map(g => {
      const pct = Math.min(100, Math.round((g.usedToday / Math.max(1, g.dailyQuotaLimit)) * 100));
      const badge = g.blocked
        ? '<span class="badge danger">⛔ Đã chặn</span>'
        : g.aiEnabled
          ? '<span class="badge ok">🟢 AI Bật</span>'
          : '<span class="badge warn">⏸️ AI Tắt</span>';
      return (
        '<div class="list-item" data-group="' + esc(g.scopeId) + '">' +
          '<div class="item-top">' +
            '<div class="item-name">' + esc(groupDisplayName(g)) + '</div>' +
            badge +
          '</div>' +
          '<div class="muted">ID: ' + esc(g.chatId) + (g.note ? (" · " + esc(g.note)) : "") + '</div>' +
          '<div class="item-meta">' +
            '<span class="badge muted">📊 ' + g.usedToday + '/' + g.dailyQuotaLimit.toLocaleString("vi-VN") + ' lượt hôm nay</span>' +
            (g.memoryEnabled ? '<span class="badge muted">🧠 Trí nhớ</span>' : "") +
            (g.sharedContextMode === "reply_and_thread" ? '<span class="badge muted">👥 Nhiều người</span>' : "") +
            '<span class="badge muted">⏱️ ' + g.jobs48h + ' tin/48h</span>' +
          '</div>' +
          '<div class="progress"><div style="width:' + pct + '%"></div></div>' +
        '</div>'
      );
    }).join("") : '<div class="empty">Chưa có nhóm Telegram nào khớp bộ lọc.<br/>Khi bot được thêm vào nhóm và có người nhắn, nhóm sẽ tự hiện ở đây.</div>';

    return (
      '<div class="field">' +
        '<input class="input" id="grp-search" placeholder="🔍 Tìm theo tên nhóm, ghi chú hoặc ID..." value="' + esc(GROUP_SEARCH) + '" />' +
      '</div>' +
      '<div class="pills">' +
        '<button class="pill ' + (GROUP_FILTER === "all" ? "active" : "") + '" data-gfilter="all">Tất cả (' + (STATE.groups || []).length + ')</button>' +
        '<button class="pill ' + (GROUP_FILTER === "on" ? "active" : "") + '" data-gfilter="on">Đang bật AI</button>' +
        '<button class="pill ' + (GROUP_FILTER === "off" ? "active" : "") + '" data-gfilter="off">Đang tắt / Chặn</button>' +
      '</div>' +
      cards
    );
  }

  function viewBroadcast() {
    const isOwner = STATE.role === "owner";
    const styles = STATE.catalog.announcementStyles || [];
    const curStyle = styles.find(s => s.key === BC_STYLE) || styles[0] || { prefix: "📢 Thông báo từ Yuuka" };
    const groups = (STATE.groups || []).filter(g => g.canAnnounce);

    const groupChecks = groups.length ? groups.map(g => {
      const checked = BC_SELECTED.has(g.scopeId) ? "checked" : "";
      return (
        '<label class="check-row">' +
          '<input type="checkbox" class="bc-group-cb" value="' + esc(g.scopeId) + '" ' + checked + ' />' +
          '<div style="min-width:0;">' +
            '<div style="font-weight:600;word-break:break-word;">' + esc(groupDisplayName(g)) + '</div>' +
            '<div class="muted">ID: ' + esc(g.chatId) + '</div>' +
          '</div>' +
        '</label>'
      );
    }).join("") : '<div class="muted" style="margin-bottom:8px;">Chưa có nhóm nào trong danh sách. Bạn có thể nhập ID nhóm bên dưới.</div>';

    const previewHeader = BC_TITLE.trim() ? (curStyle.prefix + " · " + BC_TITLE.trim()) : curStyle.prefix;
    const previewBody = BC_BODY.trim() || "(Nội dung thông báo sẽ hiện ở đây...)";

    return (
      '<div class="card">' +
        '<div class="card-title"><span>1. Chọn nhóm nhận thông báo</span></div>' +
        '<div class="pills">' +
          '<button class="pill ' + (BC_MODE === "selected" ? "active" : "") + '" data-bcmode="selected">Chọn từng nhóm lẻ</button>' +
          (isOwner ? '<button class="pill ' + (BC_MODE === "all" ? "active" : "") + '" data-bcmode="all">Tất cả nhóm hoạt động (48h)</button>' : "") +
        '</div>' +
        (BC_MODE === "selected" ? (
          '<div>' +
            groupChecks +
            '<div class="field" style="margin-top:8px;">' +
              '<label>Hoặc thêm ID nhóm Telegram (tuỳ chọn)</label>' +
              '<input class="input" id="bc-manual-id" placeholder="Ví dụ: -1001234567890" value="' + esc(BC_MANUAL_ID) + '" />' +
            '</div>' +
          '</div>'
        ) : '<div class="muted">Sẽ gửi tới tất cả nhóm Telegram có hoạt động trong 48 giờ qua (' + STATE.overview.activeGroups48h + ' nhóm).</div>') +
      '</div>' +
      '<div class="card">' +
        '<div class="card-title"><span>2. Soạn nội dung</span></div>' +
        '<div class="pills">' +
          styles.map(s => '<button class="pill ' + (BC_STYLE === s.key ? "active" : "") + '" data-bcstyle="' + esc(s.key) + '">' + esc(s.label) + '</button>').join("") +
        '</div>' +
        '<div class="field">' +
          '<label>Tiêu đề ngắn (không bắt buộc)</label>' +
          '<input class="input" id="bc-title" maxlength="120" placeholder="Ví dụ: Nâng cấp máy chủ tối nay" value="' + esc(BC_TITLE) + '" />' +
        '</div>' +
        '<div class="field">' +
          '<label>Nội dung thông báo (' + BC_BODY.length + '/1500)</label>' +
          '<textarea class="textarea" id="bc-body" maxlength="1500" placeholder="Nhập lời nhắn muốn gửi tới các nhóm...">' + esc(BC_BODY) + '</textarea>' +
        '</div>' +
        '<div class="section-label">Xem trước tin nhắn</div>' +
        '<div class="preview-box" id="bc-preview">' + esc(previewHeader + "\\n\\n" + previewBody) + '</div>' +
        '<div style="margin-top:12px;">' +
          '<button class="btn full" id="btn-send-bc">📢 Gửi thông báo ngay</button>' +
        '</div>' +
      '</div>'
    );
  }

  function viewSettings() {
    const def = STATE.defaults || { sharedContextMode: "off", visionEnabled: true, codeFileEnabled: true };
    const sharedOn = def.sharedContextMode === "reply_and_thread";
    return (
      '<div class="card">' +
        '<div class="card-title"><span>Cài đặt mặc định cho nhóm mới</span></div>' +
        '<div class="muted" style="margin-bottom:8px;">Áp dụng tự động khi Yuuka được mời vào nhóm Telegram mới chưa chỉnh riêng.</div>' +
        '<div class="switch-row">' +
          '<div><div class="switch-label">Hiểu nhiều người cùng trò chuyện</div><div class="switch-sub">Tự nối ngữ cảnh khi nhiều người reply cùng chủ đề</div></div>' +
          '<label class="toggle"><input type="checkbox" id="def-shared" ' + (sharedOn ? "checked" : "") + ' /><span class="slider"></span></label>' +
        '</div>' +
        '<div class="switch-row">' +
          '<div><div class="switch-label">Đọc & phân tích hình ảnh</div><div class="switch-sub">Cho phép thành viên gửi ảnh để hỏi Yuuka</div></div>' +
          '<label class="toggle"><input type="checkbox" id="def-vision" ' + (def.visionEnabled ? "checked" : "") + ' /><span class="slider"></span></label>' +
        '</div>' +
        '<div class="switch-row">' +
          '<div><div class="switch-label">Tự gửi code dài thành tệp</div><div class="switch-sub">Đoạn mã dài được đóng gói thành tệp tải về cho gọn chat</div></div>' +
          '<label class="toggle"><input type="checkbox" id="def-code" ' + (def.codeFileEnabled ? "checked" : "") + ' /><span class="slider"></span></label>' +
        '</div>' +
        '<div style="margin-top:12px;"><button class="btn full" id="btn-save-defaults">💾 Lưu cài đặt mặc định</button></div>' +
      '</div>' +
      '<div class="card">' +
        '<div class="card-title"><span>Bảo trì & An toàn Telegram</span></div>' +
        '<div class="muted" style="margin-bottom:10px;">Gỡ các câu hỏi bị treo quá lâu do mạng chập chờn để thành viên hỏi tiếp bình thường. Không ảnh hưởng lượt hỏi hay lịch sử.</div>' +
        '<div class="btn-row">' +
          '<button class="btn secondary sm" id="btn-cleanup-stuck">🧹 Gỡ câu hỏi bị kẹt (' + STATE.overview.stuckJobs + ')</button>' +
          '<button class="btn secondary sm" id="btn-settings-ceiling">🔒 Giới hạn quyền chung</button>' +
        '</div>' +
      '</div>'
    );
  }

  function viewAudit() {
    const errs = STATE.errorBreakdown24h || [];
    const logs = STATE.audit || [];
    const errHtml = errs.length
      ? '<div class="pills" style="margin-bottom:0;">' + errs.map(e => '<span class="badge warn">' + esc(e.outcomeLabel) + ': ' + e.count + '</span>').join("") + '</div>'
      : '<div class="muted">Không ghi nhận sự cố nào trong 24 giờ qua.</div>';
    const logHtml = logs.length
      ? logs.map(l => (
        '<div class="switch-row" style="align-items:flex-start;">' +
          '<div style="min-width:0;">' +
            '<div class="switch-label">' + esc(l.actionLabel) + '</div>' +
            '<div class="muted">' + esc(l.actorLabel) + ' → ' + esc(l.targetLabel) + (l.detail ? (' · ' + esc(l.detail)) : '') + '</div>' +
          '</div>' +
          '<div class="muted" style="white-space:nowrap;font-size:11.5px;">' + esc(fmtTime(l.createdAt)) + '</div>' +
        '</div>'
      )).join("")
      : '<div class="empty">Chưa có lịch sử thao tác quản trị nào trên Telegram.</div>';

    return (
      '<div class="card">' +
        '<div class="card-title"><span>Tình trạng sự cố 24 giờ qua</span></div>' +
        errHtml +
      '</div>' +
      '<div class="card">' +
        '<div class="card-title"><span>Lịch sử thao tác gần đây</span></div>' +
        '<div class="muted" style="margin-bottom:6px;">Chỉ ghi nhận thao tác quản lý, không bao giờ lưu nội dung trò chuyện.</div>' +
        logHtml +
      '</div>'
    );
  }

  function bindMainEvents() {
    const pauseBtn = document.getElementById("ov-pause-tg");
    if (pauseBtn) pauseBtn.onclick = async () => {
      if (!await askConfirm("Tạm dừng AI trên toàn bộ Telegram ngay bây giờ? (Discord không bị ảnh hưởng)")) return;
      await runAction("/telegram/app/api/policy", { action: "pause_telegram" });
    };
    const resumeBtn = document.getElementById("ov-resume-tg");
    if (resumeBtn) resumeBtn.onclick = async () => {
      if (!await askConfirm("Bật lại AI trên toàn bộ Telegram?")) return;
      await runAction("/telegram/app/api/policy", { action: "resume_telegram" });
    };
    document.querySelectorAll("[data-jump]").forEach(b => {
      b.onclick = () => {
        haptic("tap");
        ACTIVE_TAB = b.getAttribute("data-jump");
        renderTabs();
        renderMain();
      };
    });

    // Admins tab
    const addAdmin = document.getElementById("btn-add-admin");
    if (addAdmin) addAdmin.onclick = () => openGrantAdminSheet();
    const openCeil = document.getElementById("btn-open-ceiling");
    if (openCeil) openCeil.onclick = () => openCeilingSheet();
    document.querySelectorAll("[data-admin]").forEach(el => {
      el.onclick = () => {
        const key = el.getAttribute("data-admin");
        const admin = (STATE.admins || []).find(a => a.managerKey === key);
        if (admin) openAdminEditorSheet(admin);
      };
    });

    // Groups tab
    const searchEl = document.getElementById("grp-search");
    if (searchEl) searchEl.oninput = e => { GROUP_SEARCH = e.target.value; renderMain(); document.getElementById("grp-search")?.focus(); };
    document.querySelectorAll("[data-gfilter]").forEach(p => {
      p.onclick = () => { haptic("tap"); GROUP_FILTER = p.getAttribute("data-gfilter"); renderMain(); };
    });
    document.querySelectorAll("[data-group]").forEach(el => {
      el.onclick = () => {
        const id = el.getAttribute("data-group");
        const group = (STATE.groups || []).find(g => g.scopeId === id);
        if (group) openGroupEditorSheet(group);
      };
    });

    // Broadcast tab
    document.querySelectorAll("[data-bcmode]").forEach(p => {
      p.onclick = () => { haptic("tap"); BC_MODE = p.getAttribute("data-bcmode"); renderMain(); };
    });
    document.querySelectorAll("[data-bcstyle]").forEach(p => {
      p.onclick = () => { haptic("tap"); BC_STYLE = p.getAttribute("data-bcstyle"); renderMain(); };
    });
    document.querySelectorAll(".bc-group-cb").forEach(cb => {
      cb.onchange = () => {
        if (cb.checked) BC_SELECTED.add(cb.value);
        else BC_SELECTED.delete(cb.value);
      };
    });
    const bcManual = document.getElementById("bc-manual-id");
    if (bcManual) bcManual.oninput = e => { BC_MANUAL_ID = e.target.value; };
    const bcTitle = document.getElementById("bc-title");
    if (bcTitle) bcTitle.oninput = e => { BC_TITLE = e.target.value; updateBcPreview(); };
    const bcBody = document.getElementById("bc-body");
    if (bcBody) bcBody.oninput = e => { BC_BODY = e.target.value; updateBcPreview(); };
    const sendBc = document.getElementById("btn-send-bc");
    if (sendBc) sendBc.onclick = async () => {
      const targets = [...BC_SELECTED];
      if (BC_MODE === "selected" && BC_MANUAL_ID.trim()) {
        targets.push(BC_MANUAL_ID.trim());
      }
      if (!BC_BODY.trim()) { showToast("Vui lòng nhập nội dung thông báo.", "err"); return; }
      if (BC_MODE === "selected" && !targets.length) { showToast("Hãy chọn ít nhất 1 nhóm để gửi.", "err"); return; }
      const targetDesc = BC_MODE === "all" ? "TẤT CẢ nhóm hoạt động trong 48 giờ qua" : (targets.length + " nhóm đã chọn");
      if (!await askConfirm("Xác nhận gửi thông báo tới " + targetDesc + "?")) return;
      const ok = await runAction("/telegram/app/api/broadcast", {
        mode: BC_MODE,
        targetIds: targets,
        style: BC_STYLE,
        title: BC_TITLE,
        body: BC_BODY,
      });
      if (ok) { BC_TITLE = ""; BC_BODY = ""; BC_MANUAL_ID = ""; renderMain(); }
    };

    // Settings tab
    const saveDef = document.getElementById("btn-save-defaults");
    if (saveDef) saveDef.onclick = async () => {
      await runAction("/telegram/app/api/policy", {
        action: "set_defaults",
        sharedContextMode: document.getElementById("def-shared").checked ? "reply_and_thread" : "off",
        visionEnabled: document.getElementById("def-vision").checked,
        codeFileEnabled: document.getElementById("def-code").checked,
      });
    };
    const cleanupBtn = document.getElementById("btn-cleanup-stuck");
    if (cleanupBtn) cleanupBtn.onclick = async () => {
      if (!await askConfirm("Gỡ các câu hỏi đang bị kẹt trên Telegram?")) return;
      await runAction("/telegram/app/api/policy", { action: "cleanup_stuck" });
    };
    const settingsCeil = document.getElementById("btn-settings-ceiling");
    if (settingsCeil) settingsCeil.onclick = () => openCeilingSheet();
  }

  function updateBcPreview() {
    const styles = STATE.catalog.announcementStyles || [];
    const curStyle = styles.find(s => s.key === BC_STYLE) || styles[0] || { prefix: "📢 Thông báo từ Yuuka" };
    const header = BC_TITLE.trim() ? (curStyle.prefix + " · " + BC_TITLE.trim()) : curStyle.prefix;
    const el = document.getElementById("bc-preview");
    if (el) el.textContent = header + "\\n\\n" + (BC_BODY.trim() || "(Nội dung thông báo sẽ hiện ở đây...)");
  }

  async function runAction(path, body) {
    try {
      const res = await apiFetch(path, { method: "POST", body });
      haptic("ok");
      showToast(res.message || "Đã lưu thành công!", "ok");
      await loadState(true);
      return true;
    } catch (err) {
      haptic("err");
      showToast(err.message || "Có lỗi xảy ra.", "err");
      return false;
    }
  }

  function openSheet(title, innerHtml, onBind) {
    const root = document.getElementById("sheet-root");
    root.innerHTML =
      '<div class="sheet-backdrop" id="sheet-bg">' +
        '<div class="sheet">' +
          '<div class="sheet-head">' +
            '<div class="sheet-title">' + esc(title) + '</div>' +
            '<button class="btn secondary sm" id="sheet-close">Đóng</button>' +
          '</div>' +
          innerHtml +
        '</div>' +
      '</div>';
    const close = () => { root.innerHTML = ""; };
    document.getElementById("sheet-close").onclick = close;
    document.getElementById("sheet-bg").onclick = e => { if (e.target.id === "sheet-bg") close(); };
    onBind(close);
  }

  function openGrantAdminSheet() {
    const presets = STATE.catalog.presets || [];
    const html =
      '<div class="field"><label>ID Telegram của người được thêm</label><input class="input" id="ga-id" inputmode="numeric" placeholder="Ví dụ: 123456789 (chỉ nhập số)" /></div>' +
      '<div class="field"><label>Tên gợi nhớ (tuỳ chọn)</label><input class="input" id="ga-name" maxlength="60" placeholder="Ví dụ: Minh - Phụ trách hỗ trợ" /></div>' +
      '<div class="field"><label>Ghi chú (tuỳ chọn)</label><input class="input" id="ga-note" maxlength="160" placeholder="Ví dụ: Quản lý nhóm khách hàng" /></div>' +
      '<div class="field"><label>Chọn mức quyền ban đầu</label>' +
        presets.map((p, idx) => (
          '<label class="check-row">' +
            '<input type="radio" name="ga-preset" value="' + esc(p.key) + '" ' + (idx === 1 ? "checked" : "") + ' />' +
            '<div><div style="font-weight:700;">' + esc(p.label) + '</div><div class="muted">' + esc(p.description) + '</div></div>' +
          '</label>'
        )).join("") +
      '</div>' +
      '<button class="btn full" id="ga-submit">✅ Thêm quản trị viên</button>';

    openSheet("➕ Thêm quản trị viên Telegram", html, close => {
      document.getElementById("ga-submit").onclick = async () => {
        const tgUserId = document.getElementById("ga-id").value.trim();
        const displayName = document.getElementById("ga-name").value.trim();
        const note = document.getElementById("ga-note").value.trim();
        const preset = document.querySelector('input[name="ga-preset"]:checked')?.value || "operator";
        if (!/^\\d{1,20}$/.test(tgUserId)) { showToast("ID Telegram chỉ gồm chữ số.", "err"); return; }
        const ok = await runAction("/telegram/app/api/admins/grant", { tgUserId, displayName, note, preset });
        if (ok) close();
      };
    });
  }

  function openAdminEditorSheet(admin) {
    let selectedCaps = new Set(admin.capabilities);
    let allGroups = admin.allowedScopes === "*";
    let selectedScopes = new Set(allGroups ? [] : admin.allowedScopes);
    const ceilingSet = new Set(STATE.ceiling || []);
    const groups = STATE.groups || [];
    const presets = STATE.catalog.presets || [];

    const renderBody = () => {
      const presetPills = presets.map(p =>
        '<button class="pill" data-ed-preset="' + esc(p.key) + '">' + esc(p.label) + '</button>'
      ).join("");

      const capSections = (STATE.catalog.groups || []).map(sec => (
        '<div class="section-label">' + esc(sec.title) + '</div>' +
        sec.items.map(item => {
          const on = selectedCaps.has(item.key);
          const locked = !ceilingSet.has(item.key);
          return (
            '<div class="switch-row">' +
              '<div>' +
                '<div class="switch-label">' + esc(item.label) + '</div>' +
                (locked ? '<div class="switch-sub" style="color:var(--warn);">⚠️ Đang bị khóa bởi Giới hạn quyền chung</div>' : '') +
              '</div>' +
              '<label class="toggle"><input type="checkbox" class="ed-cap" data-cap="' + esc(item.key) + '" ' + (on ? "checked" : "") + ' /><span class="slider"></span></label>' +
            '</div>'
          );
        }).join("")
      )).join("");

      const scopePicker = allGroups
        ? '<div class="muted" style="margin-bottom:8px;">Người này được phép thao tác trên mọi nhóm Telegram mà bot tham gia.</div>'
        : (
          (groups.length ? groups.map(g => (
            '<label class="check-row">' +
              '<input type="checkbox" class="ed-scope" value="' + esc(g.scopeId) + '" ' + (selectedScopes.has(g.scopeId) ? "checked" : "") + ' />' +
              '<div><div style="font-weight:600;">' + esc(groupDisplayName(g)) + '</div><div class="muted">ID: ' + esc(g.chatId) + '</div></div>' +
            '</label>'
          )).join("") : '<div class="muted">Chưa có nhóm nào trong danh sách.</div>') +
          '<div class="field" style="margin-top:8px;"><label>Thêm ID nhóm khác (cách nhau dấu phẩy, tuỳ chọn)</label><input class="input" id="ed-extra-scopes" placeholder="-1001234567890" /></div>'
        );

      return (
        '<div class="field"><label>Tên gợi nhớ</label><input class="input" id="ed-name" maxlength="60" value="' + esc(admin.displayName) + '" placeholder="Nhập tên dễ nhớ..." /></div>' +
        '<div class="field"><label>Ghi chú</label><input class="input" id="ed-note" maxlength="160" value="' + esc(admin.note) + '" placeholder="Vai trò hoặc ghi chú..." /></div>' +
        '<div class="section-label">Chọn nhanh mức quyền</div>' +
        '<div class="pills">' + presetPills + '</div>' +
        capSections +
        '<div class="section-label">Phạm vi nhóm được quản lý</div>' +
        '<div class="pills">' +
          '<button class="pill ' + (allGroups ? "active" : "") + '" id="ed-scope-all">Tất cả nhóm</button>' +
          '<button class="pill ' + (!allGroups ? "active" : "") + '" id="ed-scope-pick">Chỉ nhóm được chọn</button>' +
        '</div>' +
        '<div id="ed-scope-box">' + scopePicker + '</div>' +
        '<div class="btn-row" style="margin-top:16px;">' +
          '<button class="btn full" id="ed-save">💾 Lưu quyền cho quản trị viên</button>' +
          '<button class="btn danger full" id="ed-revoke">🗑️ Gỡ tư cách quản trị viên</button>' +
        '</div>'
      );
    };

    const mount = (close) => {
      const container = document.getElementById("ed-wrap");
      container.innerHTML = renderBody();
      container.querySelectorAll("[data-ed-preset]").forEach(btn => {
        btn.onclick = () => {
          const p = presets.find(x => x.key === btn.getAttribute("data-ed-preset"));
          if (!p) return;
          selectedCaps = new Set(p.capabilities);
          haptic("tap");
          mount(close);
        };
      });
      container.querySelectorAll(".ed-cap").forEach(cb => {
        cb.onchange = () => {
          const cap = cb.getAttribute("data-cap");
          if (cb.checked) selectedCaps.add(cap); else selectedCaps.delete(cap);
        };
      });
      document.getElementById("ed-scope-all").onclick = () => { allGroups = true; mount(close); };
      document.getElementById("ed-scope-pick").onclick = () => { allGroups = false; mount(close); };
      container.querySelectorAll(".ed-scope").forEach(cb => {
        cb.onchange = () => {
          if (cb.checked) selectedScopes.add(cb.value); else selectedScopes.delete(cb.value);
        };
      });
      document.getElementById("ed-save").onclick = async () => {
        let finalScopes = "*";
        if (!allGroups) {
          const extra = (document.getElementById("ed-extra-scopes")?.value || "").split(/[\\s,]+/).filter(Boolean);
          const merged = [...selectedScopes, ...extra];
          if (!merged.length) { showToast("Hãy chọn ít nhất 1 nhóm hoặc chuyển sang Tất cả nhóm.", "err"); return; }
          finalScopes = merged;
        }
        const ok = await runAction("/telegram/app/api/admins/update", {
          targetId: admin.managerKey,
          capabilities: [...selectedCaps],
          allowedScopes: finalScopes,
          displayName: document.getElementById("ed-name").value.trim(),
          note: document.getElementById("ed-note").value.trim(),
        });
        if (ok) close();
      };
      document.getElementById("ed-revoke").onclick = async () => {
        if (!await askConfirm("Gỡ hoàn toàn quyền quản trị viên của " + (admin.displayName || admin.rawId) + "?")) return;
        const ok = await runAction("/telegram/app/api/admins/revoke", { targetId: admin.managerKey });
        if (ok) close();
      };
    };

    openSheet("👤 " + (admin.displayName || ("Quản trị viên #" + admin.rawId)), '<div id="ed-wrap"></div>', mount);
  }

  function openCeilingSheet() {
    const selected = new Set(STATE.ceiling || []);
    const html =
      '<div class="muted" style="margin-bottom:10px;">Tắt một quyền ở đây sẽ khóa ngay lập tức quyền đó trên TẤT CẢ quản trị viên Telegram (Chủ bot không bị ảnh hưởng).</div>' +
      (STATE.catalog.groups || []).map(sec => (
        '<div class="section-label">' + esc(sec.title) + '</div>' +
        sec.items.map(item => (
          '<div class="switch-row">' +
            '<div class="switch-label">' + esc(item.label) + '</div>' +
            '<label class="toggle"><input type="checkbox" class="ceil-cb" data-cap="' + esc(item.key) + '" ' + (selected.has(item.key) ? "checked" : "") + ' /><span class="slider"></span></label>' +
          '</div>'
        )).join("")
      )).join("") +
      '<div style="margin-top:14px;"><button class="btn full" id="ceil-save">💾 Lưu giới hạn quyền chung</button></div>';

    openSheet("🔒 Giới hạn quyền chung cho mọi Admin", html, close => {
      document.querySelectorAll(".ceil-cb").forEach(cb => {
        cb.onchange = () => {
          const cap = cb.getAttribute("data-cap");
          if (cb.checked) selected.add(cap); else selected.delete(cap);
        };
      });
      document.getElementById("ceil-save").onclick = async () => {
        if (!await askConfirm("Áp dụng giới hạn quyền chung (" + selected.size + "/" + STATE.overview.ceilingTotal + " quyền mở) cho mọi quản trị viên Telegram?")) return;
        const ok = await runAction("/telegram/app/api/ceiling", { capabilities: [...selected] });
        if (ok) close();
      };
    });
  }

  function openGroupEditorSheet(group) {
    const html =
      '<div class="muted" style="margin-bottom:10px;">ID nhóm: <b>' + esc(group.chatId) + '</b> · Đã dùng hôm nay: <b>' + group.usedToday + '/' + group.dailyQuotaLimit.toLocaleString("vi-VN") + ' lượt</b></div>' +
      '<div class="field"><label>Tên gợi nhớ của nhóm</label><input class="input" id="ge-name" maxlength="60" value="' + esc(group.displayName) + '" ' + (!group.canAi ? "disabled" : "") + ' placeholder="Ví dụ: Nhóm Hỗ trợ Khách hàng" /></div>' +
      '<div class="field"><label>Ghi chú nhóm</label><input class="input" id="ge-note" maxlength="160" value="' + esc(group.note) + '" ' + (!group.canAi ? "disabled" : "") + ' placeholder="Ghi chú nội bộ..." /></div>' +
      '<div class="section-label">Tính năng AI trong nhóm</div>' +
      '<div class="switch-row">' +
        '<div><div class="switch-label">Trả lời AI trong nhóm</div><div class="switch-sub">Tắt để bot ngừng trả lời tại nhóm này</div></div>' +
        '<label class="toggle"><input type="checkbox" id="ge-ai" ' + (group.aiEnabled ? "checked" : "") + ' ' + (!group.canAi ? "disabled" : "") + ' /><span class="slider"></span></label>' +
      '</div>' +
      '<div class="switch-row">' +
        '<div><div class="switch-label">Trí nhớ cuộc trò chuyện (24 giờ)</div><div class="switch-sub">Thành viên có thể dùng /memory on để bot nhớ ngữ cảnh</div></div>' +
        '<label class="toggle"><input type="checkbox" id="ge-mem" ' + (group.memoryEnabled ? "checked" : "") + ' ' + (!group.canMemory ? "disabled" : "") + ' /><span class="slider"></span></label>' +
      '</div>' +
      '<div class="switch-row">' +
        '<div><div class="switch-label">Hiểu nhiều người cùng trò chuyện</div><div class="switch-sub">Tự theo dõi mạch trả lời khi nhiều thành viên reply nhau</div></div>' +
        '<label class="toggle"><input type="checkbox" id="ge-shared" ' + (group.sharedContextMode === "reply_and_thread" ? "checked" : "") + ' ' + (!group.canMemory ? "disabled" : "") + ' /><span class="slider"></span></label>' +
      '</div>' +
      '<div class="switch-row">' +
        '<div><div class="switch-label">Đọc & phân tích hình ảnh</div><div class="switch-sub">Cho phép thành viên gửi ảnh để Yuuka đọc hiểu</div></div>' +
        '<label class="toggle"><input type="checkbox" id="ge-vision" ' + (group.visionEnabled ? "checked" : "") + ' ' + (!group.canFeatures ? "disabled" : "") + ' /><span class="slider"></span></label>' +
      '</div>' +
      '<div class="switch-row">' +
        '<div><div class="switch-label">Tự gửi code dài thành tệp</div><div class="switch-sub">Đóng gói đoạn mã dài thành tệp cho dễ đọc</div></div>' +
        '<label class="toggle"><input type="checkbox" id="ge-code" ' + (group.codeFileEnabled ? "checked" : "") + ' ' + (!group.canFeatures ? "disabled" : "") + ' /><span class="slider"></span></label>' +
      '</div>' +
      '<div class="switch-row">' +
        '<div><div class="switch-label">Quản lý nhóm bằng chat tự nhiên (AI)</div><div class="switch-sub">Cho phép Admin chat tự nhiên để mute/kick/ban/đổi tên nhóm/ghim tin...</div></div>' +
        '<label class="toggle"><input type="checkbox" id="ge-nlmod" ' + (group.nlModerationEnabled ? "checked" : "") + ' ' + (!group.canFeatures ? "disabled" : "") + ' /><span class="slider"></span></label>' +
      '</div>' +
      '<div class="switch-row">' +
        '<div><div class="switch-label">Chống spam tự động</div><div class="switch-sub">Tự phát hiện & xóa link rác hoặc tin nhắn gửi dồn dập</div></div>' +
        '<label class="toggle"><input type="checkbox" id="ge-antispam" ' + (group.antispamEnabled ? "checked" : "") + ' ' + (!group.canFeatures ? "disabled" : "") + ' /><span class="slider"></span></label>' +
      '</div>' +
      '<div class="section-label">Giới hạn lượt hỏi mỗi ngày (1 – 2.000)</div>' +
      '<div class="pills">' +
        [100, 500, 1000, 2000].map(n => '<button class="pill" data-qpreset="' + n + '" ' + (!group.canQuota ? "disabled" : "") + '>' + n.toLocaleString("vi-VN") + '</button>').join("") +
      '</div>' +
      '<div class="field"><input class="input" id="ge-quota" type="number" min="1" max="2000" value="' + group.dailyQuotaLimit + '" ' + (!group.canQuota ? "disabled" : "") + ' /></div>' +
      '<button class="btn full" id="ge-save">💾 Lưu cài đặt nhóm</button>' +
      '<div class="section-label">Thao tác nhanh cho nhóm này</div>' +
      '<div class="btn-row">' +
        '<button class="btn secondary sm" id="ge-kb">📚 Kho kiến thức / FAQ</button>' +
        (group.canAnnounce ? '<button class="btn secondary sm" id="ge-announce">📢 Gửi thông báo riêng nhóm này</button>' : "") +
        (group.canClean ? '<button class="btn secondary sm" id="ge-clean">🧹 Dọn 10 tin gần nhất của bot</button>' : "") +
        (group.canBlock ? ('<button class="btn ' + (group.blocked ? "ok" : "danger") + ' sm" id="ge-block">' + (group.blocked ? "🔓 Bỏ chặn nhóm" : "⛔ Chặn nhóm") + '</button>') : "") +
      '</div>';

    openSheet("💬 " + groupDisplayName(group), html, close => {
      document.querySelectorAll("[data-qpreset]").forEach(btn => {
        btn.onclick = () => { document.getElementById("ge-quota").value = btn.getAttribute("data-qpreset"); haptic("tap"); };
      });
      document.getElementById("ge-save").onclick = async () => {
        const payload = { scopeId: group.scopeId };
        if (group.canAi) {
          payload.aiEnabled = document.getElementById("ge-ai").checked;
          payload.displayName = document.getElementById("ge-name").value.trim();
          payload.note = document.getElementById("ge-note").value.trim();
        }
        if (group.canMemory) {
          payload.memoryEnabled = document.getElementById("ge-mem").checked;
          payload.sharedContextMode = document.getElementById("ge-shared").checked ? "reply_and_thread" : "off";
        }
        if (group.canFeatures) {
          payload.visionEnabled = document.getElementById("ge-vision").checked;
          payload.codeFileEnabled = document.getElementById("ge-code").checked;
          payload.nlModerationEnabled = document.getElementById("ge-nlmod").checked;
          payload.antispamEnabled = document.getElementById("ge-antispam").checked;
        }
        if (group.canQuota) {
          payload.dailyQuotaLimit = Number(document.getElementById("ge-quota").value);
        }
        const ok = await runAction("/telegram/app/api/groups/update", payload);
        if (ok) close();
      };
      const kbBtn = document.getElementById("ge-kb");
      if (kbBtn) kbBtn.onclick = () => openGroupKbSheet(group);
      const annBtn = document.getElementById("ge-announce");
      if (annBtn) annBtn.onclick = () => {
        BC_MODE = "selected";
        BC_SELECTED = new Set([group.scopeId]);
        ACTIVE_TAB = "broadcast";
        close();
        renderTabs();
        renderMain();
      };
      const cleanBtn = document.getElementById("ge-clean");
      if (cleanBtn) cleanBtn.onclick = async () => {
        if (!await askConfirm("Xóa tối đa 10 tin nhắn gần nhất do chính bot gửi trong " + groupDisplayName(group) + "? (Không xóa tin nhắn thành viên)")) return;
        const ok = await runAction("/telegram/app/api/groups/clean", { scopeId: group.scopeId, amount: 10 });
        if (ok) close();
      };
      const blkBtn = document.getElementById("ge-block");
      if (blkBtn) blkBtn.onclick = async () => {
        const nextBlock = !group.blocked;
        if (!await askConfirm((nextBlock ? "CHẶN hoàn toàn nhóm " : "BỎ CHẶN nhóm ") + groupDisplayName(group) + "?")) return;
        const ok = await runAction("/telegram/app/api/groups/block", { scopeId: group.scopeId, blocked: nextBlock });
        if (ok) close();
      };
    });
  }

  async function openGroupKbSheet(group) {
    const loadEntries = async () => {
      const res = await apiFetch("/telegram/app/api/kb/list", { method: "POST", body: { scopeId: group.scopeId } });
      return res.entries || [];
    };
    const renderKb = (entries) => {
      const listHtml = entries.length ? entries.map(e => (
        '<div class="card" style="margin-bottom:8px;">' +
          '<div class="item-top">' +
            '<div class="item-name">#' + e.id + ' · ' + esc(e.title) + '</div>' +
            (group.canFeatures ? '<button class="btn danger sm kb-del-btn" data-kbid="' + e.id + '">Xóa</button>' : '') +
          '</div>' +
          '<div class="muted" style="margin-top:6px;white-space:pre-wrap;">' + esc(e.content) + '</div>' +
        '</div>'
      )).join("") : '<div class="empty">Chưa có mục kiến thức/FAQ nào cho nhóm này.<br/>Khi thêm vào đây, Yuuka sẽ tự động tra cứu để trả lời thành viên.</div>';

      const formHtml = group.canFeatures ? (
        '<div class="section-label">Thêm kiến thức mới (tối đa 30 mục)</div>' +
        '<div class="field"><label>Tiêu đề ngắn</label><input class="input" id="kb-title" maxlength="80" placeholder="Ví dụ: Nội quy nhóm / Lịch hỗ trợ" /></div>' +
        '<div class="field"><label>Nội dung chi tiết</label><textarea class="textarea" id="kb-content" maxlength="1000" placeholder="Nhập thông tin để Yuuka tự tra cứu khi thành viên hỏi..."></textarea></div>' +
        '<button class="btn full" id="kb-add-btn">➕ Lưu vào kho kiến thức</button>'
      ) : '<div class="muted">Bạn chỉ có quyền xem kho kiến thức của nhóm này.</div>';

      return '<div class="muted" style="margin-bottom:10px;">Nhóm: <b>' + esc(groupDisplayName(group)) + '</b> (' + entries.length + '/30 mục)</div>' + listHtml + formHtml;
    };

    openSheet("📚 Kho kiến thức · " + groupDisplayName(group), '<div id="kb-wrap"><div class="empty">Đang tải...</div></div>', async () => {
      const refreshKb = async () => {
        const wrap = document.getElementById("kb-wrap");
        if (!wrap) return;
        try {
          const entries = await loadEntries();
          wrap.innerHTML = renderKb(entries);
          wrap.querySelectorAll(".kb-del-btn").forEach(btn => {
            btn.onclick = async () => {
              const id = Number(btn.getAttribute("data-kbid"));
              if (!await askConfirm("Xóa mục kiến thức #" + id + "?")) return;
              try {
                const res = await apiFetch("/telegram/app/api/kb/delete", { method: "POST", body: { scopeId: group.scopeId, id } });
                haptic("ok");
                showToast(res.message || "Đã xóa.", "ok");
                await refreshKb();
              } catch (err) { haptic("err"); showToast(err.message, "err"); }
            };
          });
          const addBtn = document.getElementById("kb-add-btn");
          if (addBtn) addBtn.onclick = async () => {
            const title = document.getElementById("kb-title").value.trim();
            const content = document.getElementById("kb-content").value.trim();
            if (!title || !content) { showToast("Nhập đủ tiêu đề và nội dung.", "err"); return; }
            try {
              const res = await apiFetch("/telegram/app/api/kb/upsert", { method: "POST", body: { scopeId: group.scopeId, title, content } });
              haptic("ok");
              showToast(res.message || "Đã lưu.", "ok");
              await refreshKb();
            } catch (err) { haptic("err"); showToast(err.message, "err"); }
          };
        } catch (err) {
          wrap.innerHTML = '<div class="empty">' + esc(err.message) + '</div>';
        }
      };
      await refreshKb();
    });
  }

  document.getElementById("btn-refresh").onclick = () => loadState();
  loadState(true);
})();
</script>
</body>
</html>`;

export function renderTelegramWebAppResponse(): Response {
  return new Response(HTML, {
    status: 200,
    headers: {
      "Content-Type": "text/html; charset=utf-8",
      "Content-Security-Policy": WEBAPP_CSP,
      "Permissions-Policy": "camera=(), microphone=(), geolocation=(), payment=()",
      "X-Content-Type-Options": "nosniff",
      "Referrer-Policy": "no-referrer",
      "Cache-Control": "no-store",
    },
  });
}
