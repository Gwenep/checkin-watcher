// Checkin Watcher - Cloudflare Workers 签到监控看板 (v2.0)

async function getTasks(KV) {
  const data = await KV.get("tasks_list");
  return data ? JSON.parse(data) : [];
}

async function saveTasks(KV, tasks) {
  await KV.put("tasks_list", JSON.stringify(tasks));
}

async function getEmailSettings(KV) {
  const data = await KV.get("email_settings");
  return data ? JSON.parse(data) : {
    recipients: [],
    triggers: [24, 12, 6, 1],
    sendMode: 'important',
    fromEmail: 'onboarding@resend.dev',
    channels: { email: true, wechat: false },
    wxUids: [],
    wxTopicIds: [],
    sentNotifications: {}
  };
}

// 签到权限开关：页面配置优先，未设置时回退到环境变量 REQUIRE_AUTH_FOR_CHECKIN
function isCheckinAuthRequired(env, settings) {
  if (settings && typeof settings.requireAuthForCheckin === 'boolean') {
    return settings.requireAuthForCheckin;
  }
  return String(env.REQUIRE_AUTH_FOR_CHECKIN || '').toLowerCase() === 'true';
}

function normalizeTags(input) {
  const rawList = Array.isArray(input)
    ? input
    : String(input || '').split(/[,，\n]+/);
  return [...new Set(rawList.map((t) => String(t).trim().slice(0, 24)).filter(Boolean))].slice(0, 8);
}

function normalizeNote(input) {
  return typeof input === 'string' ? input.trim().slice(0, 500) : '';
}

function normalizeTask(raw, fallbackId) {
  const now = Date.now();
  const countdownHours = parseFloat(raw.countdownHours);
  const safeHours = isFinite(countdownHours) && countdownHours > 0 ? countdownHours : 24;
  const lastCheckIn = typeof raw.lastCheckIn === 'number' && isFinite(raw.lastCheckIn) ? raw.lastCheckIn : now;
  const cycleBase = typeof raw.cycleBase === 'number' && isFinite(raw.cycleBase) ? raw.cycleBase : lastCheckIn;
  const count = parseInt(raw.checkInCount, 10);
  let unit = raw.unit;
  if (unit !== 'hours' && unit !== 'days' && unit !== 'months') {
    if (safeHours % 720 === 0) unit = 'months';
    else if (safeHours % 24 === 0) unit = 'days';
    else unit = 'hours';
  }
  return {
    id: (typeof raw.id === 'string' && raw.id.trim()) ? raw.id.trim().slice(0, 64) : fallbackId,
    name: (typeof raw.name === 'string' && raw.name.trim()) ? raw.name.trim().slice(0, 120) : '未命名任务',
    targetUrl: typeof raw.targetUrl === 'string' ? raw.targetUrl.trim().slice(0, 500) : '',
    countdownHours: safeHours,
    priority: Math.min(100, Math.max(0, parseInt(raw.priority, 10) || 0)),
    importance: raw.importance === 'important' ? 'important' : 'normal',
    unit,
    lastCheckIn,
    cycleBase,
    checkedDate: typeof raw.checkedDate === 'string' && raw.checkedDate ? raw.checkedDate.slice(0, 20) : null,
    includeToday: raw.includeToday === true,
    tags: normalizeTags(raw.tags),
    note: normalizeNote(raw.note),
    paused: raw.paused === true,
    checkInCount: isFinite(count) && count >= 0 ? count : 0,
    createdAt: typeof raw.createdAt === 'number' && isFinite(raw.createdAt) ? raw.createdAt : lastCheckIn
  };
}

async function sendEmail(env, settings, subject, htmlContent) {
  if (!env.RESEND_API) return false;
  if (!settings.recipients || settings.recipients.length === 0) return false;
  try {
    const res = await fetch('https://api.resend.com/emails', {
      method: 'POST',
      headers: {
        'Authorization': `Bearer ${env.RESEND_API}`,
        'Content-Type': 'application/json'
      },
      body: JSON.stringify({
        from: settings.fromEmail || 'onboarding@resend.dev',
        to: settings.recipients,
        subject: subject,
        html: htmlContent
      })
    });
    return res.ok;
  } catch (e) {
    console.error('Send email error:', e);
    return false;
  }
}

// 微信推送（WxPusher）是可选的第二通道。AppToken 只从环境变量读取；
// UID / Topic 优先使用页面保存到 KV 的配置，留空时回退到环境变量。
function wxList(value) {
  if (Array.isArray(value)) return value.map((v) => String(v).trim()).filter(Boolean);
  return String(value || '').split(/[\s,，]+/).filter(Boolean);
}

function wxTopicIds(value) {
  const nums = wxList(value).map(Number).filter((n) => Number.isInteger(n) && n > 0);
  return [...new Set(nums)].slice(0, 5);
}

function getWxTargets(env, settings) {
  settings = settings || {};
  const uiUids = wxList(settings.wxUids);
  const uiTopics = wxTopicIds(settings.wxTopicIds);
  return {
    appToken: env.WXPUSHER_APP_TOKEN || '',
    uids: uiUids.length > 0 ? uiUids : wxList(env.WXPUSHER_UIDS),
    topicIds: uiTopics.length > 0 ? uiTopics : wxTopicIds(env.WXPUSHER_TOPIC_IDS)
  };
}

function wxConfigured(env, settings) {
  const targets = getWxTargets(env, settings);
  return !!targets.appToken && (targets.uids.length > 0 || targets.topicIds.length > 0);
}

async function sendWxPusher(env, content, summary, settings) {
  const targets = getWxTargets(env, settings);
  if (!targets.appToken) return { ok: false, error: '未配置 WXPUSHER_APP_TOKEN 环境变量' };
  if (targets.uids.length === 0 && targets.topicIds.length === 0) {
    return { ok: false, error: '未配置微信接收人：请在通知设置中填写 UID/Topic，或配置环境变量' };
  }
  const body = {
    appToken: targets.appToken,
    content,
    contentType: 2,
    summary: String(summary || '').slice(0, 100),
    verifyPayType: 0
  };
  if (targets.uids.length > 0) body.uids = targets.uids;
  if (targets.topicIds.length > 0) body.topicIds = targets.topicIds;
  if (env.APP_URL) body.url = env.APP_URL;
  try {
    const res = await fetch('https://wxpusher.zjiecode.com/api/send/message', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body)
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok || data.code !== 1000) {
      return { ok: false, error: data.msg || ('WxPusher 返回异常（HTTP ' + res.status + '）') };
    }
    return { ok: true };
  } catch (e) {
    console.error('Send WxPusher error:', e);
    return { ok: false, error: '调用 WxPusher 失败' };
  }
}

function getChannels(settings) {
  if (!settings.channels) return { email: true, wechat: false };
  return {
    email: settings.channels.email !== false,
    wechat: settings.channels.wechat === true
  };
}

function sentEntry(value) {
  if (value && typeof value === 'object') return value;
  return value ? { email: value } : {};
}

function formatRemainingTime(ms) {
  if (ms <= 0) return '已超时';
  const days = Math.floor(ms / (1000 * 60 * 60 * 24));
  const hrs = Math.floor((ms % (1000 * 60 * 60 * 24)) / (1000 * 60 * 60));
  const mins = Math.floor((ms % (1000 * 60 * 60)) / (1000 * 60));
  let str = '';
  if (days > 0) str += days + '天 ';
  str += hrs + '小时 ' + mins + '分钟';
  return str;
}

function escapeHtml(value) {
  return String(value == null ? '' : value)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function safeHttpUrl(value) {
  const raw = typeof value === 'string' ? value.trim() : '';
  if (!raw) return '';
  const withScheme = /^[a-z][a-z0-9+.-]*:/i.test(raw) ? raw : 'http://' + raw;
  try {
    const parsed = new URL(withScheme);
    return (parsed.protocol === 'http:' || parsed.protocol === 'https:') ? parsed.href : '';
  } catch (e) {
    return '';
  }
}

function safeEqual(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string' || a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

function taskDeadline(task) {
  const base = typeof task.cycleBase === 'number' ? task.cycleBase : task.lastCheckIn;
  return base + task.countdownHours * 60 * 60 * 1000;
}

function createEmailHtml(task, remainingMs) {
  const deadline = new Date(taskDeadline(task));
  const remaining = formatRemainingTime(remainingMs);
  const isImportant = task.importance === 'important';
  const taskName = escapeHtml(task.name);
  const taskNote = task.note ? `<p style="margin: 0 0 14px; font-size: 13px; color: #475569; background: #f8fafc; padding: 10px 12px; border-radius: 8px; border: 1px solid #e2e8f0;">备注：${escapeHtml(task.note)}</p>` : '';
  const targetUrl = safeHttpUrl(task.targetUrl);
  const button = targetUrl
    ? `<a href="${escapeHtml(targetUrl)}" target="_blank" style="display: inline-block; background: #16a34a; color: #ffffff; padding: 11px 22px; border-radius: 8px; text-decoration: none; font-size: 15px; font-weight: 600;">去签到 →</a>`
    : '';
  return `
    <div style="margin: 0; padding: 24px 12px; background: #f6f7f9; font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', 'Microsoft YaHei', sans-serif;">
      <div style="max-width: 560px; margin: 0 auto; background: #ffffff; border: 1px solid #e5e7eb; border-radius: 14px; overflow: hidden;">
        <div style="background: linear-gradient(135deg, #2563eb, #1d4ed8); padding: 22px 26px; color: #ffffff;">
          <div style="font-size: 11px; letter-spacing: 0.14em; opacity: 0.85;">CHECKIN WATCHER</div>
          <div style="font-size: 20px; font-weight: 700; margin-top: 6px;">⏰ 签到到期提醒</div>
        </div>
        <div style="padding: 24px 26px;">
          <p style="margin: 0 0 6px; font-size: 12px; color: #64748b; text-transform: uppercase; letter-spacing: 0.06em;">任务名称</p>
          <p style="margin: 0 0 16px; font-size: 18px; font-weight: 600; color: #0f172a;">
            ${taskName}${isImportant ? ' ⭐' : ''}
          </p>
          ${taskNote}
          <div style="background: #fffbeb; border: 1px solid #fde68a; border-radius: 10px; padding: 14px 16px; margin-bottom: 18px;">
            <p style="margin: 0; font-size: 15px; color: #b45309;">剩余 <strong>${remaining}</strong></p>
            <p style="margin: 6px 0 0; font-size: 13px; color: #92400e;">截止时间：${escapeHtml(deadline.toLocaleString('zh-CN'))}</p>
          </div>
          ${button}
          <p style="margin: 22px 0 0; padding-top: 16px; border-top: 1px solid #f1f5f9; font-size: 12px; color: #94a3b8;">
            此邮件由 Checkin Watcher 自动发送，请勿直接回复。
          </p>
        </div>
      </div>
    </div>
  `;
}

function createPushHtml(items, title, note) {
  const rows = items.map((item) => {
    const task = item.task;
    const deadline = new Date(taskDeadline(task));
    const targetUrl = safeHttpUrl(task.targetUrl);
    const noteLine = task.note ? `<div style="font-size:13px;color:#475569;margin-top:6px;">备注：${escapeHtml(task.note)}</div>` : '';
    const button = targetUrl
      ? `<a href="${escapeHtml(targetUrl)}" target="_blank" style="display:inline-block;margin-top:10px;background:#16a34a;color:#ffffff;padding:9px 18px;border-radius:6px;text-decoration:none;font-size:14px;font-weight:600;">去签到 →</a>`
      : '';
    return `
      <div style="border:1px solid #e5e7eb;border-radius:10px;padding:14px 16px;margin-top:12px;">
        <div style="font-size:12px;color:#64748b;">任务</div>
        <div style="font-size:17px;font-weight:600;color:#0f172a;margin-top:2px;">${escapeHtml(task.name)}${task.importance === 'important' ? ' ⭐' : ''}</div>
        ${noteLine}
        <div style="font-size:15px;color:#b45309;margin-top:8px;">剩余 <strong>${formatRemainingTime(item.remaining)}</strong></div>
        <div style="font-size:13px;color:#92400e;margin-top:4px;">截止时间：${escapeHtml(deadline.toLocaleString('zh-CN'))}</div>
        ${button}
      </div>`;
  }).join('');
  return `<h3>${escapeHtml(title || '⏰ 签到提醒')}</h3>` +
    (note ? `<p style="color:#475569;font-size:14px;">${note}</p>` : '') +
    rows +
    '<p style="color:#94a3b8;font-size:12px;margin-top:16px;">此消息由 Checkin Watcher 自动发送。</p>';
}

async function checkAndSendNotifications(env, KV) {
  const settings = await getEmailSettings(KV);
  if (!settings.triggers || settings.triggers.length === 0) return;

  const channels = getChannels(settings);
  const canEmail = channels.email && !!env.RESEND_API && (settings.recipients || []).length > 0;
  const canWechat = channels.wechat && wxConfigured(env, settings);
  if (!canEmail && !canWechat) return;

  const tasks = await getTasks(KV);
  if (tasks.length === 0) return;

  const now = Date.now();
  const sentNotifications = settings.sentNotifications || {};
  const emailQueue = [];
  const wechatQueue = [];

  for (const task of tasks) {
    if (task.paused) continue;
    if (settings.sendMode === 'important' && task.importance !== 'important') continue;

    const deadline = taskDeadline(task);
    const remaining = deadline - now;
    if (remaining <= 0) continue;

    const crossedKeys = [];
    for (const trigger of settings.triggers) {
      if (remaining <= trigger * 60 * 60 * 1000) {
        crossedKeys.push(`${task.id}_${task.lastCheckIn}_${trigger}`);
      }
    }
    if (crossedKeys.length === 0) continue;

    const emailKeys = canEmail ? crossedKeys.filter((key) => !sentEntry(sentNotifications[key]).email) : [];
    const wechatKeys = canWechat ? crossedKeys.filter((key) => !sentEntry(sentNotifications[key]).wechat) : [];
    if (emailKeys.length > 0) emailQueue.push({ task, remaining, keys: emailKeys });
    if (wechatKeys.length > 0) wechatQueue.push({ task, remaining, keys: wechatKeys });
  }

  let changed = false;
  const markSent = (keys, channel) => {
    for (const key of keys) {
      sentNotifications[key] = { ...sentEntry(sentNotifications[key]), [channel]: now };
      changed = true;
    }
  };

  for (const n of emailQueue) {
    const subject = `⏰ 签到提醒：${n.task.name} - 还剩 ${formatRemainingTime(n.remaining)}`;
    const html = createEmailHtml(n.task, n.remaining);
    if (await sendEmail(env, settings, subject, html)) markSent(n.keys, 'email');
  }

  for (let i = 0; i < wechatQueue.length; i += 20) {
    const batch = wechatQueue.slice(i, i + 20);
    const summary = wechatQueue.length === 1
      ? `⏰ 签到提醒：${batch[0].task.name} - 还剩 ${formatRemainingTime(batch[0].remaining)}`
      : `⏰ ${wechatQueue.length} 个签到任务即将到期`;
    const result = await sendWxPusher(env, createPushHtml(batch), summary, settings);
    if (!result.ok) {
      console.error('WxPusher reminder failed:', result.error);
      break;
    }
    markSent(batch.flatMap((n) => n.keys), 'wechat');
  }

  if (changed) {
    const fresh = await getEmailSettings(KV);
    const freshSent = fresh.sentNotifications || {};
    for (const key of Object.keys(sentNotifications)) {
      freshSent[key] = { ...sentEntry(freshSent[key]), ...sentEntry(sentNotifications[key]) };
    }
    fresh.sentNotifications = freshSent;
    await KV.put("email_settings", JSON.stringify(fresh));
  }
}

async function clearTaskSentMarkers(KV, taskIds) {
  if (!taskIds || taskIds.length === 0) return;
  const emailSettings = await getEmailSettings(KV);
  const sent = emailSettings.sentNotifications || {};
  let changed = false;
  const prefixes = taskIds.map((id) => id + '_');
  for (const key of Object.keys(sent)) {
    if (prefixes.some((p) => key.startsWith(p))) {
      delete sent[key];
      changed = true;
    }
  }
  if (changed) {
    emailSettings.sentNotifications = sent;
    await KV.put("email_settings", JSON.stringify(emailSettings));
  }
}

function jsonResponse(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { 'Content-Type': 'application/json; charset=utf-8' }
  });
}

export default {
  scheduled(event, env, ctx) {
    ctx.waitUntil(checkAndSendNotifications(env, env.SIGN_IN_KV));
  },

  async fetch(request, env, ctx) {
    if (!env.SIGN_IN_KV) {
      return new Response("环境报错：请在 Worker 的 Settings -> Variables 中绑定 KV 命名空间，变量名必须为 SIGN_IN_KV", {
        status: 500,
        headers: { 'Content-Type': 'text/plain; charset=utf-8' }
      });
    }

    const url = new URL(request.url);
    const KV = env.SIGN_IN_KV;

    async function authenticate(req) {
      const authHeader = req.headers.get("Authorization");
      if (!authHeader || !authHeader.startsWith("Bearer ")) return false;
      const token = authHeader.slice(7);
      if (!token) return false;
      const sessionValue = await KV.get(`session_${token}`);
      return sessionValue === "valid";
    }

    // 获取任务列表（无需登录）
    if (url.pathname === "/api/tasks" && request.method === "GET") {
      const [tasks, settings] = await Promise.all([getTasks(KV), getEmailSettings(KV)]);
      ctx.waitUntil(checkAndSendNotifications(env, KV));
      return jsonResponse({
        tasks,
        serverTime: Date.now(),
        requireAuthForCheckin: isCheckinAuthRequired(env, settings)
      });
    }

    // 登录接口
    if (url.pathname === "/api/login" && request.method === "POST") {
      if (!env.ADMIN_PASSWORD) {
        return jsonResponse({ success: false, error: "管理员密码未设置，请在 Worker 环境变量中配置 ADMIN_PASSWORD" }, 500);
      }
      const clientIp = request.headers.get("CF-Connecting-IP") || "unknown";
      const failKey = `login_fail_${clientIp}`;
      const failCount = parseInt(await KV.get(failKey) || "0", 10) || 0;
      if (failCount >= 10) {
        return jsonResponse({ success: false, error: "尝试次数过多，请 10 分钟后再试" }, 429);
      }
      try {
        const body = await request.json();
        const password = body.password || "";
        if (!safeEqual(password, env.ADMIN_PASSWORD)) {
          await KV.put(failKey, String(failCount + 1), { expirationTtl: 10 * 60 });
          return jsonResponse({ success: false, error: "密码错误" }, 401);
        }
        await KV.delete(failKey);
        const token = crypto.randomUUID();
        await KV.put(`session_${token}`, "valid", { expirationTtl: 8 * 60 * 60 });
        return jsonResponse({ success: true, token });
      } catch (e) {
        return jsonResponse({ success: false, error: "请求格式错误" }, 400);
      }
    }

    // 验证 token 是否有效
    if (url.pathname === "/api/verify" && request.method === "GET") {
      const isValid = await authenticate(request);
      return jsonResponse({ valid: isValid });
    }

    // 登出接口
    if (url.pathname === "/api/logout" && request.method === "POST") {
      const authHeader = request.headers.get("Authorization");
      if (authHeader && authHeader.startsWith("Bearer ")) {
        const token = authHeader.slice(7);
        await KV.delete(`session_${token}`);
      }
      return jsonResponse({ success: true });
    }

    // 添加任务（需要登录）
    if (url.pathname === "/api/add" && request.method === "POST") {
      if (!(await authenticate(request))) {
        return jsonResponse({ success: false, error: "未登录或登录已过期" }, 401);
      }
      const body = await request.json();
      const tasks = await getTasks(KV);

      let newId = typeof body.id === 'string' && body.id ? body.id : Date.now().toString();
      if (tasks.some(t => t.id === newId)) {
        newId = Date.now().toString(36) + Math.random().toString(36).slice(2, 8);
      }

      const newTask = normalizeTask({ ...body, id: newId, checkedDate: null }, newId);
      tasks.push(newTask);
      await saveTasks(KV, tasks);
      return jsonResponse({ success: true, task: newTask });
    }

    // 编辑任务（需要登录）
    if (url.pathname === "/api/edit" && request.method === "POST") {
      if (!(await authenticate(request))) {
        return jsonResponse({ success: false, error: "未登录" }, 401);
      }
      const body = await request.json();
      let tasks = await getTasks(KV);
      let resetMarkers = false;

      tasks = tasks.map(task => {
        if (task.id === body.id) {
          const nextLastCheckIn = body.lastCheckIn !== undefined ? body.lastCheckIn : task.lastCheckIn;
          const nextCycleBase = body.cycleBase !== undefined ? body.cycleBase : (body.lastCheckIn !== undefined ? body.lastCheckIn : task.cycleBase);
          const nextHours = parseFloat(body.countdownHours) || 24;
          if (nextLastCheckIn !== task.lastCheckIn || nextCycleBase !== task.cycleBase || nextHours !== task.countdownHours) {
            resetMarkers = true;
          }
          return {
            ...task,
            name: (typeof body.name === 'string' && body.name.trim()) || task.name,
            targetUrl: typeof body.targetUrl === 'string' ? body.targetUrl.trim() : "",
            countdownHours: nextHours,
            priority: Math.min(100, Math.max(0, parseInt(body.priority, 10) || 0)),
            importance: body.importance === 'important' ? 'important' : 'normal',
            unit: body.unit || task.unit || 'hours',
            includeToday: body.includeToday === true,
            lastCheckIn: nextLastCheckIn,
            cycleBase: nextCycleBase,
            checkedDate: body.checkedDate !== undefined ? body.checkedDate : task.checkedDate,
            tags: body.tags !== undefined ? normalizeTags(body.tags) : (task.tags || []),
            note: body.note !== undefined ? normalizeNote(body.note) : (task.note || ''),
            paused: body.paused !== undefined ? body.paused === true : (task.paused === true)
          };
        }
        return task;
      });

      await saveTasks(KV, tasks);
      if (resetMarkers && body.id) {
        await clearTaskSentMarkers(KV, [body.id]);
      }
      return jsonResponse({ success: true });
    }

    // 暂停/恢复任务（需要登录）
    if (url.pathname === "/api/toggle-pause" && request.method === "POST") {
      if (!(await authenticate(request))) {
        return jsonResponse({ success: false, error: "未登录" }, 401);
      }
      const body = await request.json();
      const taskId = body.id;
      if (!taskId) return jsonResponse({ success: false, error: "缺少 id" }, 400);

      let tasks = await getTasks(KV);
      let nextPaused = false;
      let found = false;
      tasks = tasks.map(task => {
        if (task.id === taskId) {
          found = true;
          nextPaused = typeof body.paused === 'boolean' ? body.paused : !task.paused;
          return { ...task, paused: nextPaused };
        }
        return task;
      });
      if (!found) return jsonResponse({ success: false, error: "任务不存在" }, 404);

      await saveTasks(KV, tasks);
      return jsonResponse({ success: true, paused: nextPaused });
    }

    // 签到重置（受 requireAuthForCheckin 控制）
    if (url.pathname === "/api/checkin" && request.method === "POST") {
      const settings = await getEmailSettings(KV);
      if (isCheckinAuthRequired(env, settings) && !(await authenticate(request))) {
        return jsonResponse({ success: false, error: "已开启签到权限保护，请先登录管理员账号" }, 401);
      }
      const body = await request.json();
      const taskId = body.id;
      if (!taskId) return jsonResponse({ success: false, error: "缺少 id" }, 400);

      let tasks = await getTasks(KV);
      let found = false;
      tasks = tasks.map(task => {
        if (task.id === taskId) {
          found = true;
          const lc = body.lastCheckIn || Date.now();
          return {
            ...task,
            lastCheckIn: lc,
            cycleBase: typeof body.cycleBase === 'number' ? body.cycleBase : lc,
            checkedDate: body.checkedDate || null,
            paused: false,
            checkInCount: (parseInt(task.checkInCount, 10) || 0) + 1
          };
        }
        return task;
      });
      if (!found) return jsonResponse({ success: false, error: "任务不存在" }, 404);

      await saveTasks(KV, tasks);
      await clearTaskSentMarkers(KV, [taskId]);
      ctx.waitUntil(checkAndSendNotifications(env, KV));
      return jsonResponse({ success: true });
    }

    // 批量签到（单次 KV 写入，受 requireAuthForCheckin 控制）
    if (url.pathname === "/api/batch-checkin" && request.method === "POST") {
      const settings = await getEmailSettings(KV);
      if (isCheckinAuthRequired(env, settings) && !(await authenticate(request))) {
        return jsonResponse({ success: false, error: "已开启签到权限保护，请先登录管理员账号" }, 401);
      }
      const body = await request.json();
      const items = Array.isArray(body.items) ? body.items : [];
      if (items.length === 0) return jsonResponse({ success: false, error: "未指定签到任务" }, 400);

      const itemMap = new Map();
      for (const it of items) {
        if (it && it.id) itemMap.set(it.id, it);
      }

      let tasks = await getTasks(KV);
      const updatedIds = [];
      tasks = tasks.map(task => {
        const it = itemMap.get(task.id);
        if (!it) return task;
        updatedIds.push(task.id);
        const lc = it.lastCheckIn || Date.now();
        return {
          ...task,
          lastCheckIn: lc,
          cycleBase: typeof it.cycleBase === 'number' ? it.cycleBase : lc,
          checkedDate: it.checkedDate || null,
          paused: false,
          checkInCount: (parseInt(task.checkInCount, 10) || 0) + 1
        };
      });

      if (updatedIds.length > 0) {
        await saveTasks(KV, tasks);
        await clearTaskSentMarkers(KV, updatedIds);
        ctx.waitUntil(checkAndSendNotifications(env, KV));
      }
      return jsonResponse({ success: true, count: updatedIds.length });
    }

    // 删除任务（需要登录）
    if (url.pathname === "/api/delete" && request.method === "POST") {
      if (!(await authenticate(request))) {
        return jsonResponse({ success: false, error: "未登录" }, 401);
      }
      const taskId = url.searchParams.get("id");
      if (!taskId) return jsonResponse({ success: false, error: "缺少 id" }, 400);
      let tasks = await getTasks(KV);
      tasks = tasks.filter(task => task.id !== taskId);
      await saveTasks(KV, tasks);
      await clearTaskSentMarkers(KV, [taskId]);
      return jsonResponse({ success: true });
    }

    // 批量删除任务（单次 KV 写入，需要登录）
    if (url.pathname === "/api/batch-delete" && request.method === "POST") {
      if (!(await authenticate(request))) {
        return jsonResponse({ success: false, error: "未登录" }, 401);
      }
      const body = await request.json();
      const ids = Array.isArray(body.ids) ? body.ids.filter((id) => typeof id === 'string' && id) : [];
      if (ids.length === 0) return jsonResponse({ success: false, error: "未指定删除任务" }, 400);

      const idSet = new Set(ids);
      let tasks = await getTasks(KV);
      const before = tasks.length;
      tasks = tasks.filter(task => !idSet.has(task.id));
      await saveTasks(KV, tasks);
      await clearTaskSentMarkers(KV, ids);
      return jsonResponse({ success: true, count: before - tasks.length });
    }

    // 导出数据（需要登录）
    if (url.pathname === "/api/export" && request.method === "GET") {
      if (!(await authenticate(request))) {
        return jsonResponse({ success: false, error: "未登录" }, 401);
      }
      const includeSettings = url.searchParams.get("includeSettings") === "1";
      const tasks = await getTasks(KV);
      const payload = {
        app: "checkin-watcher",
        version: 2,
        exportedAt: new Date().toISOString(),
        tasks
      };
      if (includeSettings) {
        const settings = await getEmailSettings(KV);
        const { sentNotifications, ...safeSettings } = settings;
        payload.settings = safeSettings;
      }
      return jsonResponse({ success: true, data: payload });
    }

    // 导入数据（需要登录）
    if (url.pathname === "/api/import" && request.method === "POST") {
      if (!(await authenticate(request))) {
        return jsonResponse({ success: false, error: "未登录" }, 401);
      }
      try {
        const body = await request.json();
        const mode = body.mode === 'replace' ? 'replace' : 'merge';
        const incomingTasks = Array.isArray(body.tasks) ? body.tasks : null;
        if (!incomingTasks) {
          return jsonResponse({ success: false, error: "无效的备份格式：缺少 tasks 数组" }, 400);
        }
        const sanitized = incomingTasks.slice(0, 500).map((item, idx) =>
          normalizeTask(item || {}, Date.now().toString(36) + '_' + idx + '_' + Math.random().toString(36).slice(2, 6))
        );

        let finalTasks;
        if (mode === 'replace') {
          const seen = new Set();
          finalTasks = sanitized.map((t, idx) => {
            if (seen.has(t.id)) t.id = t.id + '_' + idx;
            seen.add(t.id);
            return t;
          });
        } else {
          const existing = await getTasks(KV);
          const map = new Map(existing.map((t) => [t.id, t]));
          for (const t of sanitized) {
            map.set(t.id, t);
          }
          finalTasks = Array.from(map.values());
        }
        await saveTasks(KV, finalTasks);

        let settingsImported = false;
        if (body.importSettings === true && body.settings && typeof body.settings === 'object') {
          const current = await getEmailSettings(KV);
          const s = body.settings;
          const channelInput = s.channels || current.channels || {};
          const mergedSettings = {
            recipients: Array.isArray(s.recipients) ? s.recipients.map(String).filter(Boolean) : (current.recipients || []),
            triggers: Array.isArray(s.triggers) ? s.triggers.map(Number).filter((n) => isFinite(n) && n > 0) : (current.triggers || [24, 12, 6, 1]),
            sendMode: s.sendMode === 'all' ? 'all' : 'important',
            fromEmail: typeof s.fromEmail === 'string' && s.fromEmail.trim() ? s.fromEmail.trim() : (current.fromEmail || 'onboarding@resend.dev'),
            channels: { email: channelInput.email !== false, wechat: channelInput.wechat === true },
            wxUids: s.wxUids !== undefined ? [...new Set(wxList(s.wxUids))].slice(0, 2000) : (current.wxUids || []),
            wxTopicIds: s.wxTopicIds !== undefined ? wxTopicIds(s.wxTopicIds) : (current.wxTopicIds || []),
            requireAuthForCheckin: typeof s.requireAuthForCheckin === 'boolean' ? s.requireAuthForCheckin : current.requireAuthForCheckin,
            sentNotifications: current.sentNotifications || {}
          };
          await KV.put("email_settings", JSON.stringify(mergedSettings));
          settingsImported = true;
        }

        return jsonResponse({
          success: true,
          importedCount: sanitized.length,
          totalCount: finalTasks.length,
          settingsImported
        });
      } catch (e) {
        return jsonResponse({ success: false, error: "解析导入数据失败" }, 400);
      }
    }

    // 获取通知与安全设置（需要登录）
    if (url.pathname === "/api/email-settings" && request.method === "GET") {
      if (!(await authenticate(request))) {
        return jsonResponse({ success: false, error: "未登录" }, 401);
      }
      const settings = await getEmailSettings(KV);
      const { sentNotifications, ...safeSettings } = settings;
      const envTargets = getWxTargets(env, {});
      return jsonResponse({
        success: true,
        settings: {
          ...safeSettings,
          requireAuthForCheckin: isCheckinAuthRequired(env, settings)
        },
        availability: {
          email: !!env.RESEND_API,
          wechat: wxConfigured(env, settings),
          wxToken: !!env.WXPUSHER_APP_TOKEN,
          wxEnvTargets: envTargets.uids.length > 0 || envTargets.topicIds.length > 0,
          envRequireAuthForCheckin: String(env.REQUIRE_AUTH_FOR_CHECKIN || '').toLowerCase() === 'true'
        }
      });
    }

    // 保存通知与安全设置（需要登录）
    if (url.pathname === "/api/email-settings" && request.method === "POST") {
      if (!(await authenticate(request))) {
        return jsonResponse({ success: false, error: "未登录" }, 401);
      }
      const body = await request.json();
      const current = await getEmailSettings(KV);
      const channelInput = body.channels || {};
      const nextUids = body.wxUids === undefined ? (current.wxUids || []) : [...new Set(wxList(body.wxUids))].slice(0, 2000);
      const nextTopics = body.wxTopicIds === undefined ? (current.wxTopicIds || []) : wxTopicIds(body.wxTopicIds);
      const newSettings = {
        recipients: body.recipients || [],
        triggers: body.triggers || [],
        sendMode: body.sendMode || 'important',
        fromEmail: body.fromEmail || 'onboarding@resend.dev',
        channels: { email: channelInput.email !== false, wechat: channelInput.wechat === true },
        wxUids: nextUids,
        wxTopicIds: nextTopics,
        requireAuthForCheckin: typeof body.requireAuthForCheckin === 'boolean'
          ? body.requireAuthForCheckin
          : isCheckinAuthRequired(env, current),
        sentNotifications: current.sentNotifications || {}
      };
      await KV.put("email_settings", JSON.stringify(newSettings));
      const { sentNotifications, ...safeSettings } = newSettings;
      return jsonResponse({ success: true, settings: safeSettings });
    }

    // 测试邮件发送（需要登录）
    if (url.pathname === "/api/test-email" && request.method === "POST") {
      if (!(await authenticate(request))) {
        return jsonResponse({ success: false, error: "未登录" }, 401);
      }
      if (!env.RESEND_API) {
        return jsonResponse({ success: false, error: "未配置 RESEND_API 环境变量" }, 400);
      }
      const settings = await getEmailSettings(KV);
      if (!settings.recipients || settings.recipients.length === 0) {
        return jsonResponse({ success: false, error: "请先设置接收邮箱" }, 400);
      }
      const ok = await sendEmail(env, settings, '📧 签到提醒 - 测试邮件', '<h2>测试邮件</h2><p>邮件发送功能正常 ✅</p><p>这是一封来自 Checkin Watcher 的测试邮件。</p>');
      return jsonResponse({ success: ok });
    }

    // 测试微信推送（需要登录）
    if (url.pathname === "/api/test-push" && request.method === "POST") {
      if (!(await authenticate(request))) {
        return jsonResponse({ success: false, error: "未登录" }, 401);
      }
      const settings = await getEmailSettings(KV);
      if (!wxConfigured(env, settings)) {
        return jsonResponse({
          success: false,
          error: "未配置 WxPusher：请设置 WXPUSHER_APP_TOKEN，并在通知设置中填写微信 UID/Topic"
        }, 400);
      }
      const now = Date.now();
      const upcoming = (await getTasks(KV))
        .filter((task) => !task.paused)
        .map((task) => ({ task, remaining: taskDeadline(task) - now }))
        .filter((item) => item.remaining > 0)
        .sort((a, b) => a.remaining - b.remaining)
        .slice(0, 5);
      const content = createPushHtml(
        upcoming,
        '⏰ 签到提醒 - 测试推送',
        '收到这条消息说明 WxPusher 配置成功 ✅'
      );
      const result = await sendWxPusher(env, content, '⏰ 签到提醒 - 测试推送', settings);
      return jsonResponse({ success: result.ok, error: result.error }, result.ok ? 200 : 400);
    }

    // 主页面
    if (url.pathname === "/" || url.pathname === "/index.html") {
      const faviconSvg = encodeURIComponent('<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64"><defs><linearGradient id="g" x1="0" y1="0" x2="1" y2="1"><stop offset="0%" stop-color="#2563eb"/><stop offset="100%" stop-color="#1d4ed8"/></linearGradient></defs><rect width="64" height="64" rx="16" fill="url(#g)"/><circle cx="32" cy="32" r="17" fill="none" stroke="#fff" stroke-width="3.2" stroke-opacity="0.92"/><polyline points="32,22 32,32 39,35" fill="none" stroke="#fff" stroke-width="3.2" stroke-linecap="round" stroke-linejoin="round"/><circle cx="46" cy="46" r="10" fill="#16a34a"/><polyline points="41.5,46 44.8,49.3 50.8,42.8" fill="none" stroke="#fff" stroke-width="2.6" stroke-linecap="round" stroke-linejoin="round"/></svg>');
      const html = `<!DOCTYPE html>
<html lang="zh-CN">
<head>
    <meta charset="UTF-8">
    <meta name="viewport" content="width=device-width, initial-scale=1.0">
    <meta name="color-scheme" content="light dark">
    <meta name="theme-color" content="#f6f7f9">
    <meta name="description" content="签到监控看板 —— 定时签到、到期倒计时与邮件/微信提醒">
    <title>签到监控看板 · Checkin Watcher</title>
    <script>
        try {
            var savedTheme = localStorage.getItem('theme');
            var systemDark = window.matchMedia && window.matchMedia('(prefers-color-scheme: dark)').matches;
            if (savedTheme === 'dark' || (!savedTheme && systemDark)) {
                document.documentElement.classList.add('dark');
                var themeMeta = document.querySelector('meta[name="theme-color"]');
                if (themeMeta) themeMeta.setAttribute('content', '#0b0d11');
            }
        } catch (e) {}
    </script>
    <link rel="icon" type="image/svg+xml" href="data:image/svg+xml,${faviconSvg}">
    <script src="https://cdn.jsdelivr.net/npm/canvas-confetti@1.6.0/dist/confetti.browser.min.js" defer></script>
    <style>
        :root {
            color-scheme: light;
            --bg: #f6f7f9;
            --surface: #ffffff;
            --surface-2: #f8fafc;
            --surface-glass: rgba(246, 247, 249, 0.82);
            --border: #e5e7eb;
            --border-strong: #cbd5e1;
            --text: #0f172a;
            --text-secondary: #475569;
            --text-muted: #94a3b8;

            --primary: #2563eb;
            --primary-hover: #1d4ed8;
            --primary-soft: rgba(37, 99, 235, 0.09);
            --primary-border: rgba(37, 99, 235, 0.28);

            --success: #16a34a;
            --success-soft: rgba(22, 163, 74, 0.10);
            --success-border: rgba(22, 163, 74, 0.28);

            --warning: #d97706;
            --warning-soft: rgba(217, 119, 6, 0.10);
            --warning-border: rgba(217, 119, 6, 0.30);

            --danger: #dc2626;
            --danger-soft: rgba(220, 38, 38, 0.09);
            --danger-border: rgba(220, 38, 38, 0.28);

            --paused: #64748b;
            --paused-soft: rgba(100, 116, 139, 0.10);

            --page-glow: rgba(37, 99, 235, 0.07);
            --shadow-xs: 0 1px 2px rgba(15, 23, 42, 0.04);
            --shadow-sm: 0 1px 3px rgba(15, 23, 42, 0.05), 0 4px 12px rgba(15, 23, 42, 0.03);
            --shadow-md: 0 8px 24px rgba(15, 23, 42, 0.08);
            --shadow-lg: 0 20px 50px rgba(15, 23, 42, 0.18);
            --radius: 12px;
            --radius-sm: 8px;
            --fill-l: 42%;
            --fill-ls: 10%;
        }

        :root.dark {
            color-scheme: dark;
            --bg: #0b0d11;
            --surface: #12151c;
            --surface-2: #181c26;
            --surface-glass: rgba(11, 13, 17, 0.80);
            --border: #222736;
            --border-strong: #334155;
            --text: #f1f5f9;
            --text-secondary: #94a3b8;
            --text-muted: #64748b;

            --primary: #3b82f6;
            --primary-hover: #60a5fa;
            --primary-soft: rgba(59, 130, 246, 0.14);
            --primary-border: rgba(59, 130, 246, 0.38);

            --success: #22c55e;
            --success-soft: rgba(34, 197, 94, 0.13);
            --success-border: rgba(34, 197, 94, 0.35);

            --warning: #f59e0b;
            --warning-soft: rgba(245, 158, 11, 0.13);
            --warning-border: rgba(245, 158, 11, 0.35);

            --danger: #ef4444;
            --danger-soft: rgba(239, 68, 68, 0.13);
            --danger-border: rgba(239, 68, 68, 0.38);

            --paused: #94a3b8;
            --paused-soft: rgba(148, 163, 184, 0.12);

            --page-glow: rgba(59, 130, 246, 0.09);
            --shadow-xs: 0 1px 2px rgba(0, 0, 0, 0.35);
            --shadow-sm: 0 1px 3px rgba(0, 0, 0, 0.40), 0 4px 12px rgba(0, 0, 0, 0.24);
            --shadow-md: 0 10px 28px rgba(0, 0, 0, 0.45);
            --shadow-lg: 0 24px 60px rgba(0, 0, 0, 0.65);
            --fill-l: 48%;
            --fill-ls: 8%;
        }

        *, *::before, *::after { box-sizing: border-box; }
        @property --t { syntax: '<number>'; inherits: false; initial-value: 1; }

        body {
            font-family: -apple-system, BlinkMacSystemFont, "Inter", "Segoe UI", "PingFang SC", "Hiragino Sans GB", "Microsoft YaHei", sans-serif;
            background-color: var(--bg);
            background-image: radial-gradient(960px 360px at 50% -140px, var(--page-glow), transparent 72%);
            background-repeat: no-repeat;
            background-attachment: fixed;
            margin: 0;
            color: var(--text);
            min-height: 100vh;
            -webkit-font-smoothing: antialiased;
            -webkit-text-size-adjust: 100%;
            display: flex;
            flex-direction: column;
        }
        ::selection { background: var(--primary-soft); color: var(--primary); }

        .icon { width: 16px; height: 16px; display: inline-block; flex-shrink: 0; stroke: currentColor; fill: none; stroke-width: 1.85; stroke-linecap: round; stroke-linejoin: round; }
        .icon-sm { width: 14px; height: 14px; }
        .icon-lg { width: 18px; height: 18px; }

        /* 吸顶毛玻璃导航栏 */
        .app-header {
            position: sticky;
            top: 0;
            z-index: 40;
            background: var(--surface-glass);
            backdrop-filter: blur(14px);
            -webkit-backdrop-filter: blur(14px);
            border-bottom: 1px solid var(--border);
        }
        .header-inner {
            max-width: 1360px;
            margin: 0 auto;
            padding: 12px 20px;
            display: flex;
            align-items: center;
            justify-content: space-between;
            gap: 12px;
        }
        .brand { display: flex; align-items: center; gap: 11px; min-width: 0; }
        .brand-logo { width: 34px; height: 34px; border-radius: 9px; flex-shrink: 0; box-shadow: 0 4px 12px rgba(37, 99, 235, 0.24); }
        .brand-text { min-width: 0; }
        .brand-title-row { display: flex; align-items: center; gap: 8px; }
        .page-title { margin: 0; font-size: 1.05rem; font-weight: 700; letter-spacing: -0.015em; color: var(--text); white-space: nowrap; }
        .live-pill { display: inline-flex; align-items: center; gap: 5px; font-size: 0.7rem; font-weight: 600; color: var(--success); background: var(--success-soft); padding: 2px 7px; border-radius: 999px; white-space: nowrap; }
        .live-dot { width: 6px; height: 6px; border-radius: 50%; background: var(--success); box-shadow: 0 0 0 2px var(--success-soft); }
        .brand-sub { margin: 1px 0 0; font-size: 0.74rem; color: var(--text-muted); white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }

        .header-actions { display: flex; align-items: center; gap: 8px; flex-shrink: 0; }

        /* 主容器 */
        .container {
            width: 100%;
            max-width: 1360px;
            margin: 0 auto;
            padding: 20px 20px 88px;
            display: flex;
            flex-direction: column;
            gap: 16px;
            flex: 1;
        }

        /* 通用按钮 */
        .btn {
            display: inline-flex;
            align-items: center;
            justify-content: center;
            gap: 6px;
            border: 1px solid transparent;
            padding: 7px 13px;
            border-radius: var(--radius-sm);
            font-size: 0.84rem;
            font-weight: 500;
            line-height: 1.25;
            cursor: pointer;
            white-space: nowrap;
            transition: background-color 0.15s, border-color 0.15s, color 0.15s, box-shadow 0.15s, transform 0.1s;
            background: transparent;
            color: var(--text);
            font-family: inherit;
        }
        .btn:active:not(:disabled) { transform: scale(0.98); }
        .btn:disabled { opacity: 0.45; cursor: not-allowed; }
        .btn:focus-visible, .icon-btn:focus-visible, .stat-card:focus-visible, .filter-pill:focus-visible, .tag-chip:focus-visible {
            outline: 2px solid var(--primary);
            outline-offset: 2px;
        }

        .btn-primary {
            background: var(--primary);
            color: #fff;
            box-shadow: 0 1px 2px rgba(37, 99, 235, 0.25);
        }
        .btn-primary:hover:not(:disabled) { background: var(--primary-hover); }

        .btn-success {
            background: var(--success);
            color: #fff;
            box-shadow: 0 1px 2px rgba(22, 163, 74, 0.24);
        }
        .btn-success:hover:not(:disabled) { filter: brightness(1.06); }

        .btn-secondary {
            background: var(--surface);
            border-color: var(--border);
            color: var(--text-secondary);
            box-shadow: var(--shadow-xs);
        }
        .btn-secondary:hover:not(:disabled) { border-color: var(--border-strong); color: var(--text); background: var(--surface-2); }

        .btn-soft-primary {
            background: var(--primary-soft);
            border-color: var(--primary-border);
            color: var(--primary);
        }
        .btn-soft-primary:hover:not(:disabled) { filter: brightness(0.97); }

        .btn-danger {
            background: var(--danger);
            color: #fff;
        }
        .btn-danger:hover:not(:disabled) { filter: brightness(1.06); }

        .btn-soft-danger {
            background: var(--danger-soft);
            border-color: var(--danger-border);
            color: var(--danger);
        }
        .btn-soft-danger:hover:not(:disabled) { filter: brightness(0.96); }

        .btn-ghost {
            color: var(--text-secondary);
        }
        .btn-ghost:hover:not(:disabled) { background: var(--surface-2); color: var(--text); }

        .btn-sm { padding: 5px 10px; font-size: 0.8rem; border-radius: 7px; }
        .btn-block { width: 100%; height: 38px; }

        .icon-btn {
            display: inline-flex;
            align-items: center;
            justify-content: center;
            width: 34px;
            height: 34px;
            padding: 0;
            border-radius: var(--radius-sm);
            border: 1px solid var(--border);
            background: var(--surface);
            color: var(--text-secondary);
            cursor: pointer;
            transition: background-color 0.15s, border-color 0.15s, color 0.15s;
        }
        .icon-btn:hover { background: var(--surface-2); border-color: var(--border-strong); color: var(--text); }
        .icon-btn.danger:hover { color: var(--danger); border-color: var(--danger-border); background: var(--danger-soft); }

        .kbd {
            display: inline-flex;
            align-items: center;
            justify-content: center;
            min-width: 20px;
            height: 20px;
            padding: 0 5px;
            font-size: 0.7rem;
            font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
            font-weight: 600;
            color: var(--text-muted);
            background: var(--surface-2);
            border: 1px solid var(--border);
            border-radius: 5px;
        }

        /* 统计卡片 */
        .stats-grid {
            display: grid;
            grid-template-columns: repeat(4, 1fr);
            gap: 12px;
        }
        .stat-card {
            display: flex;
            align-items: center;
            justify-content: space-between;
            gap: 12px;
            background: var(--surface);
            border: 1px solid var(--border);
            border-radius: var(--radius);
            padding: 14px 16px;
            box-shadow: var(--shadow-xs);
            cursor: pointer;
            text-align: left;
            font-family: inherit;
            transition: border-color 0.18s, box-shadow 0.18s, transform 0.18s, background-color 0.18s;
        }
        .stat-card:hover { border-color: var(--border-strong); box-shadow: var(--shadow-sm); transform: translateY(-1px); }
        .stat-card.active { border-color: var(--primary); box-shadow: 0 0 0 3px var(--primary-soft); }
        .stat-card.stat-green.active { border-color: var(--success); box-shadow: 0 0 0 3px var(--success-soft); }
        .stat-card.stat-amber.active { border-color: var(--warning); box-shadow: 0 0 0 3px var(--warning-soft); }
        .stat-card.stat-red.active { border-color: var(--danger); box-shadow: 0 0 0 3px var(--danger-soft); }

        .stat-label { font-size: 0.78rem; color: var(--text-secondary); font-weight: 500; margin-bottom: 4px; }
        .stat-value { font-size: 1.65rem; font-weight: 700; line-height: 1.1; font-variant-numeric: tabular-nums; letter-spacing: -0.02em; color: var(--text); }
        .stat-icon-wrap { width: 38px; height: 38px; border-radius: 10px; display: grid; place-items: center; flex-shrink: 0; }
        .stat-blue .stat-icon-wrap { background: var(--primary-soft); color: var(--primary); }
        .stat-blue .stat-value { color: var(--text); }
        .stat-green .stat-icon-wrap { background: var(--success-soft); color: var(--success); }
        .stat-green .stat-value { color: var(--success); }
        .stat-amber .stat-icon-wrap { background: var(--warning-soft); color: var(--warning); }
        .stat-amber .stat-value { color: var(--warning); }
        .stat-red .stat-icon-wrap { background: var(--danger-soft); color: var(--danger); }
        .stat-red .stat-value { color: var(--danger); }

        /* 工具栏：搜索 + 筛选 + 排序 + 开关 */
        .toolbar {
            display: flex;
            flex-direction: column;
            gap: 10px;
            background: var(--surface);
            border: 1px solid var(--border);
            border-radius: var(--radius);
            padding: 12px 14px;
            box-shadow: var(--shadow-xs);
        }
        .toolbar-top {
            display: flex;
            align-items: center;
            gap: 10px;
            flex-wrap: wrap;
        }
        .search-box {
            position: relative;
            flex: 1;
            min-width: 210px;
            display: flex;
            align-items: center;
        }
        .search-box .search-icon {
            position: absolute;
            left: 11px;
            color: var(--text-muted);
            pointer-events: none;
        }
        .search-box input {
            width: 100%;
            height: 36px;
            padding: 0 60px 0 34px;
            border: 1px solid var(--border);
            border-radius: var(--radius-sm);
            background: var(--surface-2);
            color: var(--text);
            font-size: 0.86rem;
            font-family: inherit;
            transition: border-color 0.15s, box-shadow 0.15s, background-color 0.15s;
        }
        .search-box input::placeholder { color: var(--text-muted); }
        .search-box input:focus { outline: none; border-color: var(--primary); box-shadow: 0 0 0 3px var(--primary-soft); background: var(--surface); }
        .search-clear {
            position: absolute;
            right: 34px;
            background: none;
            border: none;
            color: var(--text-muted);
            cursor: pointer;
            padding: 4px;
            display: none;
            line-height: 1;
        }
        .search-clear.visible { display: inline-flex; }
        .search-clear:hover { color: var(--text); }
        .search-kbd { position: absolute; right: 9px; pointer-events: none; }

        .sort-select {
            height: 36px;
            padding: 0 10px;
            border: 1px solid var(--border);
            border-radius: var(--radius-sm);
            background: var(--surface-2);
            color: var(--text);
            font-size: 0.84rem;
            font-family: inherit;
            cursor: pointer;
        }
        .sort-select:focus { outline: none; border-color: var(--primary); box-shadow: 0 0 0 3px var(--primary-soft); }

        .toggle-pill {
            display: inline-flex;
            align-items: center;
            gap: 7px;
            height: 36px;
            padding: 0 11px;
            border: 1px solid var(--border);
            border-radius: var(--radius-sm);
            background: var(--surface-2);
            font-size: 0.82rem;
            color: var(--text-secondary);
            cursor: pointer;
            user-select: none;
            white-space: nowrap;
            transition: border-color 0.15s, background-color 0.15s, color 0.15s;
        }
        .toggle-pill:hover { border-color: var(--border-strong); color: var(--text); }
        .toggle-pill input { accent-color: var(--primary); width: 15px; height: 15px; margin: 0; cursor: pointer; }
        .toggle-pill.active { border-color: var(--primary-border); background: var(--primary-soft); color: var(--primary); }

        .toolbar-bottom {
            display: flex;
            align-items: center;
            justify-content: space-between;
            gap: 10px;
            flex-wrap: wrap;
        }
        .filter-group {
            display: flex;
            align-items: center;
            gap: 6px;
            flex-wrap: wrap;
        }
        .filter-pill {
            display: inline-flex;
            align-items: center;
            gap: 5px;
            padding: 5px 10px;
            border-radius: 999px;
            border: 1px solid transparent;
            background: var(--surface-2);
            color: var(--text-secondary);
            font-size: 0.8rem;
            font-weight: 500;
            cursor: pointer;
            font-family: inherit;
            transition: background-color 0.15s, color 0.15s, border-color 0.15s;
        }
        .filter-pill:hover { color: var(--text); border-color: var(--border); }
        .filter-pill.active {
            background: var(--primary-soft);
            color: var(--primary);
            border-color: var(--primary-border);
            font-weight: 600;
        }
        .filter-count {
            font-size: 0.72rem;
            font-variant-numeric: tabular-nums;
            opacity: 0.78;
        }
        .quick-select-actions { display: flex; align-items: center; gap: 6px; margin-left: auto; }

        .tag-bar {
            display: none;
            align-items: center;
            gap: 6px;
            flex-wrap: wrap;
            padding-top: 8px;
            border-top: 1px solid var(--border);
        }
        .tag-bar.visible { display: flex; }
        .tag-bar-label { font-size: 0.76rem; color: var(--text-muted); margin-right: 2px; display: inline-flex; align-items: center; gap: 4px; }
        .tag-chip {
            display: inline-flex;
            align-items: center;
            gap: 4px;
            padding: 3px 9px;
            border-radius: 999px;
            border: 1px solid var(--border);
            background: var(--surface);
            color: var(--text-secondary);
            font-size: 0.76rem;
            cursor: pointer;
            font-family: inherit;
            transition: background-color 0.15s, color 0.15s, border-color 0.15s;
        }
        .tag-chip:hover { border-color: var(--border-strong); color: var(--text); }
        .tag-chip.active { background: var(--primary); border-color: var(--primary); color: #fff; }

        /* 任务网格 */
        .task-list {
            display: grid;
            grid-template-columns: repeat(2, minmax(0, 1fr));
            gap: 14px;
            align-items: start;
        }
        @media (min-width: 1240px) { .task-list { grid-template-columns: repeat(3, minmax(0, 1fr)); } }
        @media (max-width: 820px) { .task-list { grid-template-columns: 1fr; } }

        /* 任务卡片 */
        .task-item {
            position: relative;
            display: flex;
            flex-direction: column;
            gap: 10px;
            background: var(--surface);
            border: 1px solid var(--border);
            border-radius: var(--radius);
            padding: 15px 16px 14px 18px;
            box-shadow: var(--shadow-xs);
            transition: border-color 0.18s, box-shadow 0.18s, transform 0.18s, background-color 0.18s, opacity 0.18s;
            overflow: hidden;
        }
        .task-item::before {
            content: '';
            position: absolute;
            left: 0;
            top: 0;
            bottom: 0;
            width: 3px;
            background: transparent;
            transition: background-color 0.2s;
        }
        @media (hover: hover) {
            .task-item:hover { border-color: var(--border-strong); box-shadow: var(--shadow-md); transform: translateY(-1px); }
        }
        .task-item.important::before { background: var(--warning); }
        .task-item.important { border-color: var(--warning-border); }
        .task-item.due-soon-card::before { background: var(--warning); }
        .task-item.overdue { border-color: var(--danger-border); }
        .task-item.overdue::before { background: var(--danger); }
        .task-item.paused { opacity: 0.72; background: var(--surface-2); border-style: dashed; }
        .task-item.paused::before { background: var(--paused); }
        .task-item.task-selected { border-color: var(--primary); box-shadow: 0 0 0 3px var(--primary-soft); }

        .card-header {
            display: flex;
            align-items: flex-start;
            justify-content: space-between;
            gap: 8px;
        }
        .card-title-wrap {
            display: flex;
            align-items: center;
            gap: 8px;
            min-width: 0;
            flex: 1;
        }
        .task-checkbox {
            width: 16px;
            height: 16px;
            accent-color: var(--primary);
            cursor: pointer;
            flex-shrink: 0;
            margin: 0;
        }
        .important-star { color: var(--warning); flex-shrink: 0; display: inline-flex; }
        .task-name {
            font-size: 0.98rem;
            font-weight: 600;
            color: var(--text);
            overflow: hidden;
            text-overflow: ellipsis;
            white-space: nowrap;
            min-width: 0;
        }
        .card-admin-ops {
            display: flex;
            align-items: center;
            gap: 2px;
            flex-shrink: 0;
        }
        .card-op-btn {
            display: inline-flex;
            align-items: center;
            justify-content: center;
            width: 26px;
            height: 26px;
            border: none;
            border-radius: 6px;
            background: transparent;
            color: var(--text-muted);
            cursor: pointer;
            transition: background-color 0.15s, color 0.15s;
        }
        .card-op-btn:hover { background: var(--surface-2); color: var(--text); }
        .card-op-btn.edit:hover { color: var(--primary); }
        .card-op-btn.pause:hover { color: var(--warning); }
        .card-op-btn.copy:hover { color: var(--success); }
        .card-op-btn.delete:hover { color: var(--danger); background: var(--danger-soft); }

        /* 元数据胶囊行 */
        .card-meta {
            display: flex;
            align-items: center;
            gap: 6px;
            flex-wrap: wrap;
        }
        .badge {
            display: inline-flex;
            align-items: center;
            gap: 4px;
            padding: 2px 7px;
            border-radius: 6px;
            font-size: 0.72rem;
            font-weight: 500;
            line-height: 1.4;
            max-width: 100%;
        }
        .badge-cycle { background: var(--surface-2); border: 1px solid var(--border); color: var(--text-secondary); }
        .badge-checked { background: var(--success-soft); color: var(--success); font-weight: 600; }
        .badge-paused { background: var(--paused-soft); color: var(--paused); font-weight: 600; }
        .badge-priority { background: var(--warning-soft); color: var(--warning); font-variant-numeric: tabular-nums; }
        .badge-count { background: var(--surface-2); color: var(--text-muted); font-variant-numeric: tabular-nums; }
        .badge-domain {
            background: var(--surface-2);
            color: var(--text-secondary);
            border: 1px solid var(--border);
            cursor: pointer;
            text-decoration: none;
            font-family: inherit;
            transition: border-color 0.15s, color 0.15s;
        }
        .badge-domain:hover { border-color: var(--primary-border); color: var(--primary); }
        .badge-tag {
            background: var(--primary-soft);
            color: var(--primary);
            cursor: pointer;
            border: none;
            font-family: inherit;
        }
        .badge-tag:hover { filter: brightness(0.95); }

        /* 倒计时与主操作行 */
        .card-body {
            display: flex;
            align-items: center;
            justify-content: space-between;
            gap: 10px;
            padding: 2px 0;
        }
        .countdown-display {
            font-size: 1.38rem;
            font-weight: 700;
            color: var(--text);
            font-variant-numeric: tabular-nums;
            letter-spacing: -0.02em;
            line-height: 1.2;
            min-width: 0;
        }
        .countdown-display.fresh { color: var(--success); }
        .countdown-display.due-soon { color: var(--warning); }
        .countdown-display.critical { color: var(--danger); }
        .countdown-display.overdue { color: var(--danger); font-size: 1.1rem; }
        .countdown-display.paused-text { color: var(--paused); font-size: 1.05rem; font-weight: 600; }
        .countdown-display .days { font-size: 1.15em; }
        .countdown-display .unit { font-size: 0.78rem; font-weight: 500; margin: 0 4px 0 1px; color: var(--text-muted); }

        .card-actions {
            display: flex;
            align-items: center;
            gap: 6px;
            flex-shrink: 0;
        }

        /* 备注条 */
        .card-note {
            display: flex;
            align-items: flex-start;
            gap: 6px;
            padding: 7px 10px;
            border-radius: 8px;
            background: var(--surface-2);
            border: 1px solid var(--border);
            font-size: 0.79rem;
            line-height: 1.45;
            color: var(--text-secondary);
            cursor: pointer;
        }
        .card-note-text {
            overflow: hidden;
            text-overflow: ellipsis;
            white-space: nowrap;
            flex: 1;
        }
        .card-note.expanded .card-note-text {
            white-space: pre-wrap;
            word-break: break-word;
        }

        /* 进度条与底部信息 */
        .task-progress-wrap {
            display: flex;
            flex-direction: column;
            gap: 6px;
            padding-top: 2px;
        }
        .task-progress-bar {
            width: 100%;
            height: 5px;
            background: var(--surface-2);
            border-radius: 999px;
            overflow: hidden;
        }
        .task-progress-fill {
            height: 100%;
            border-radius: 999px;
            background: hsl(calc(135 * var(--t, 1)), 72%, calc(var(--fill-l) + var(--fill-ls) * (1 - var(--t, 1))));
            transition: width 0.35s ease, --t 0.35s linear;
        }
        .task-progress-fill.overdue { background: var(--danger); }
        .task-progress-fill.paused { background: var(--paused); }
        .task-progress-meta {
            display: flex;
            align-items: center;
            justify-content: space-between;
            gap: 8px;
            font-size: 0.74rem;
            color: var(--text-muted);
            font-variant-numeric: tabular-nums;
        }
        .task-progress-text.overdue { color: var(--danger); font-weight: 500; }

        /* 骨架屏 */
        .skeleton-card { background: var(--surface); border: 1px solid var(--border); padding: 16px; border-radius: var(--radius); display: flex; flex-direction: column; gap: 12px; }
        .sk-line { height: 13px; border-radius: 6px; background: linear-gradient(90deg, var(--surface-2) 25%, var(--border) 50%, var(--surface-2) 75%); background-size: 200% 100%; animation: sk-shimmer 1.2s infinite; }
        .sk-line.title { width: 45%; height: 16px; }
        .sk-line.big { width: 58%; height: 24px; }
        .sk-line.bar { width: 100%; height: 6px; }
        @keyframes sk-shimmer { 0% { background-position: 200% 0; } 100% { background-position: -200% 0; } }

        /* 空状态与错误 */
        .task-empty {
            grid-column: 1 / -1;
            text-align: center;
            padding: 56px 20px;
            color: var(--text-muted);
            background: var(--surface);
            border: 1px dashed var(--border-strong);
            border-radius: var(--radius);
        }
        .task-empty-icon { width: 44px; height: 44px; margin: 0 auto 12px; border-radius: 12px; background: var(--surface-2); color: var(--text-muted); display: grid; place-items: center; }
        .task-empty-title { font-size: 0.98rem; font-weight: 600; color: var(--text); }
        .task-empty-sub { font-size: 0.84rem; margin-top: 6px; color: var(--text-secondary); }
        .task-error { grid-column: 1 / -1; text-align: center; padding: 36px 20px; color: var(--danger); background: var(--danger-soft); border: 1px solid var(--danger-border); border-radius: var(--radius); }

        /* 底部悬浮批量操作条 */
        .floating-batch {
            position: fixed;
            left: 50%;
            bottom: 20px;
            transform: translateX(-50%) translateY(120%);
            z-index: 60;
            display: flex;
            align-items: center;
            gap: 8px;
            background: var(--surface);
            border: 1px solid var(--border-strong);
            border-radius: 999px;
            padding: 7px 10px 7px 16px;
            box-shadow: var(--shadow-lg);
            transition: transform 0.24s cubic-bezier(0.22, 1, 0.36, 1), opacity 0.2s;
            opacity: 0;
            pointer-events: none;
            max-width: calc(100vw - 24px);
            flex-wrap: wrap;
        }
        .floating-batch.visible {
            transform: translateX(-50%) translateY(0);
            opacity: 1;
            pointer-events: auto;
        }
        .floating-batch-count { font-size: 0.84rem; font-weight: 600; color: var(--text); margin-right: 4px; white-space: nowrap; }
        .floating-batch .btn { border-radius: 999px; }

        /* 弹窗系统 */
        .modal-overlay {
            display: none;
            position: fixed;
            inset: 0;
            background: rgba(15, 23, 42, 0.52);
            backdrop-filter: blur(4px);
            -webkit-backdrop-filter: blur(4px);
            justify-content: center;
            align-items: center;
            padding: 16px;
            z-index: 1000;
        }
        .modal-overlay.visible { display: flex; animation: fadeIn 0.16s ease; }
        .modal-content {
            background: var(--surface);
            color: var(--text);
            border-radius: 16px;
            width: 520px;
            max-width: 100%;
            max-height: 90vh;
            display: flex;
            flex-direction: column;
            border: 1px solid var(--border);
            box-shadow: var(--shadow-lg);
            animation: popIn 0.2s cubic-bezier(0.22, 1, 0.36, 1);
            overflow: hidden;
        }
        .modal-sm { width: 390px; }
        .modal-lg { width: 640px; }
        .modal-header {
            display: flex;
            align-items: center;
            justify-content: space-between;
            padding: 16px 20px;
            border-bottom: 1px solid var(--border);
            flex-shrink: 0;
        }
        .modal-header h2 { margin: 0; font-size: 1.02rem; font-weight: 600; display: flex; align-items: center; gap: 8px; }
        .modal-close {
            width: 30px; height: 30px; border: none; background: transparent; color: var(--text-muted);
            border-radius: 7px; cursor: pointer; display: grid; place-items: center;
        }
        .modal-close:hover { background: var(--surface-2); color: var(--text); }
        .modal-body { padding: 18px 20px; overflow-y: auto; flex: 1; }
        .modal-footer {
            display: flex;
            align-items: center;
            justify-content: flex-end;
            gap: 8px;
            padding: 14px 20px;
            border-top: 1px solid var(--border);
            background: var(--surface-2);
            flex-shrink: 0;
            flex-wrap: wrap;
        }

        /* 表单元素 */
        .form-grid { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 14px; }
        .form-full { grid-column: 1 / -1; }
        .form-group { display: flex; flex-direction: column; gap: 6px; }
        .form-group label { font-size: 0.82rem; font-weight: 500; color: var(--text-secondary); }
        .form-group input[type="text"],
        .form-group input[type="password"],
        .form-group input[type="number"],
        .form-group input[type="date"],
        .form-group input[type="time"],
        .form-group select,
        .form-group textarea {
            width: 100%;
            padding: 9px 11px;
            border: 1px solid var(--border);
            border-radius: var(--radius-sm);
            background: var(--surface-2);
            color: var(--text);
            font-size: 0.88rem;
            font-family: inherit;
            transition: border-color 0.15s, box-shadow 0.15s, background-color 0.15s;
        }
        .form-group textarea { resize: vertical; min-height: 68px; line-height: 1.45; }
        .form-group input:focus, .form-group select:focus, .form-group textarea:focus {
            outline: none;
            border-color: var(--primary);
            box-shadow: 0 0 0 3px var(--primary-soft);
            background: var(--surface);
        }
        .input-row { display: flex; gap: 8px; }
        .input-row > * { min-width: 0; }
        .hint { font-size: 0.76rem; line-height: 1.45; color: var(--text-muted); }

        .check-card {
            display: flex;
            align-items: flex-start;
            gap: 10px;
            padding: 10px 12px;
            border: 1px solid var(--border);
            border-radius: var(--radius-sm);
            background: var(--surface-2);
            cursor: pointer;
        }
        .check-card input { width: 16px; height: 16px; margin-top: 2px; accent-color: var(--primary); cursor: pointer; flex-shrink: 0; }
        .check-card-title { font-size: 0.85rem; font-weight: 500; color: var(--text); display: block; }
        .check-card-desc { font-size: 0.75rem; color: var(--text-muted); display: block; margin-top: 2px; line-height: 1.4; }

        .quick-tags { display: flex; flex-wrap: wrap; gap: 5px; margin-top: 2px; }
        .quick-tag-btn {
            font-size: 0.73rem;
            padding: 2px 8px;
            border-radius: 999px;
            border: 1px dashed var(--border-strong);
            background: transparent;
            color: var(--text-secondary);
            cursor: pointer;
            font-family: inherit;
        }
        .quick-tag-btn:hover { border-color: var(--primary); color: var(--primary); background: var(--primary-soft); }

        /* 设置分组 */
        .settings-section { padding: 14px; border: 1px solid var(--border); border-radius: var(--radius); background: var(--surface-2); margin-bottom: 14px; }
        .settings-section:last-child { margin-bottom: 0; }
        .settings-section-title { font-size: 0.86rem; font-weight: 600; color: var(--text); margin: 0 0 12px; display: flex; align-items: center; justify-content: space-between; gap: 8px; }
        .status-dot-pill { display: inline-flex; align-items: center; gap: 5px; font-size: 0.72rem; font-weight: 500; padding: 2px 8px; border-radius: 999px; background: var(--surface); border: 1px solid var(--border); color: var(--text-secondary); }
        .status-dot { width: 6px; height: 6px; border-radius: 50%; background: var(--warning); }
        .status-dot.ok { background: var(--success); }

        .inline-group { display: flex; gap: 14px; align-items: center; flex-wrap: wrap; }
        .inline-group label { display: inline-flex; align-items: center; gap: 6px; cursor: pointer; font-size: 0.85rem; color: var(--text); }
        .inline-group input { width: 15px; height: 15px; accent-color: var(--primary); cursor: pointer; }

        .trigger-row { display: flex; align-items: center; gap: 8px; margin-bottom: 8px; }
        .trigger-row input { flex: 1; }
        .trigger-row .unit-label { font-size: 0.8rem; color: var(--text-muted); min-width: 30px; }
        .btn-add-trigger { background: var(--surface); border: 1px dashed var(--primary-border); color: var(--primary); padding: 6px 12px; border-radius: var(--radius-sm); cursor: pointer; font-size: 0.8rem; font-family: inherit; }
        .btn-add-trigger:hover { background: var(--primary-soft); }

        .status-banner {
            font-size: 0.82rem;
            color: var(--text-secondary);
            padding: 9px 12px;
            background: var(--surface);
            border: 1px solid var(--border);
            border-radius: var(--radius-sm);
            display: none;
            margin-top: 12px;
        }
        .status-banner.visible { display: block; }
        .status-banner.success { color: var(--success); background: var(--success-soft); border-color: var(--success-border); }
        .status-banner.error { color: var(--danger); background: var(--danger-soft); border-color: var(--danger-border); }

        /* 导入导出区 */
        .dropzone {
            border: 1.5px dashed var(--border-strong);
            border-radius: var(--radius);
            padding: 20px;
            text-align: center;
            background: var(--surface);
            cursor: pointer;
            transition: border-color 0.15s, background-color 0.15s;
        }
        .dropzone:hover, .dropzone.dragover { border-color: var(--primary); background: var(--primary-soft); }
        .dropzone-title { font-size: 0.86rem; font-weight: 500; color: var(--text); }
        .dropzone-sub { font-size: 0.76rem; color: var(--text-muted); margin-top: 4px; }

        /* 快捷键表 */
        .shortcut-list { display: flex; flex-direction: column; gap: 8px; }
        .shortcut-row { display: flex; align-items: center; justify-content: space-between; padding: 8px 10px; border-radius: 8px; background: var(--surface-2); font-size: 0.85rem; }

        /* 页脚 */
        .footer {
            margin-top: auto;
            border-top: 1px solid var(--border);
            padding: 14px 20px;
            font-size: 0.78rem;
            color: var(--text-muted);
        }
        .footer-inner {
            max-width: 1360px;
            margin: 0 auto;
            display: flex;
            align-items: center;
            justify-content: space-between;
            gap: 12px;
            flex-wrap: wrap;
        }
        .footer-shortcuts { display: inline-flex; align-items: center; gap: 10px; flex-wrap: wrap; }
        .footer-shortcuts button { background: none; border: none; color: var(--text-muted); cursor: pointer; font-size: 0.78rem; font-family: inherit; padding: 0; display: inline-flex; align-items: center; gap: 4px; }
        .footer-shortcuts button:hover { color: var(--primary); }

        /* Toast */
        #toastWrap { position: fixed; right: 16px; bottom: 18px; z-index: 2000; display: flex; flex-direction: column; gap: 8px; align-items: flex-end; pointer-events: none; }
        .toast {
            pointer-events: auto;
            background: var(--surface);
            color: var(--text);
            border: 1px solid var(--border-strong);
            border-left: 3.5px solid var(--primary);
            border-radius: 10px;
            padding: 11px 14px;
            font-size: 0.85rem;
            line-height: 1.45;
            box-shadow: var(--shadow-lg);
            animation: toastIn 0.24s cubic-bezier(0.22, 1, 0.36, 1);
            max-width: min(350px, 86vw);
        }
        .toast.success { border-left-color: var(--success); }
        .toast.error { border-left-color: var(--danger); }
        .toast.hide { animation: toastOut 0.22s ease forwards; }

        @keyframes fadeIn { from { opacity: 0; } to { opacity: 1; } }
        @keyframes popIn { from { opacity: 0; transform: scale(0.95) translateY(6px); } to { opacity: 1; transform: scale(1) translateY(0); } }
        @keyframes toastIn { from { opacity: 0; transform: translateX(30px); } to { opacity: 1; transform: translateX(0); } }
        @keyframes toastOut { from { opacity: 1; transform: translateX(0); } to { opacity: 0; transform: translateX(30px); } }

        /* 响应式适配 */
        @media (max-width: 900px) {
            .stats-grid { grid-template-columns: repeat(2, 1fr); }
        }
        @media (max-width: 640px) {
            .header-inner { padding: 10px 12px; }
            .brand-sub, .live-pill { display: none; }
            .page-title { font-size: 0.96rem; }
            .btn-label-sm-hide { display: none; }
            .container { padding: 12px 12px 92px; gap: 12px; }
            .stats-grid { gap: 8px; }
            .stat-card { padding: 11px 12px; }
            .stat-value { font-size: 1.35rem; }
            .stat-icon-wrap { width: 32px; height: 32px; }
            .toolbar { padding: 10px 11px; }
            .search-kbd { display: none; }
            .search-box input { padding-right: 32px; }
            .search-clear { right: 8px; }
            .form-grid { grid-template-columns: 1fr; }
            .card-body { flex-direction: column; align-items: stretch; gap: 10px; }
            .card-actions { justify-content: flex-end; }
            .floating-batch { border-radius: 14px; padding: 10px 12px; width: calc(100vw - 24px); justify-content: space-between; }
            #toastWrap { left: 12px; right: 12px; align-items: stretch; }
            .toast { max-width: none; }
        }
        @media (prefers-reduced-motion: reduce) {
            *, *::before, *::after { animation-duration: 0.001ms !important; animation-iteration-count: 1 !important; transition-duration: 0.001ms !important; }
        }
    </style>
</head>
<body>

<header class="app-header">
    <div class="header-inner">
        <div class="brand">
            <img class="brand-logo" src="data:image/svg+xml,${faviconSvg}" alt="Checkin Watcher">
            <div class="brand-text">
                <div class="brand-title-row">
                    <h1 class="page-title">签到监控看板</h1>
                    <span class="live-pill"><span class="live-dot"></span>监控中</span>
                </div>
                <p class="brand-sub">Checkin Watcher · 倒计时追踪与自动提醒</p>
            </div>
        </div>
        <div class="header-actions" id="topBar">
            <button class="btn btn-primary" id="headerAddBtn" style="display:none;" onclick="openAddModal()" title="添加签到任务 (N)">
                <svg class="icon" viewBox="0 0 24 24"><path d="M12 5v14M5 12h14"/></svg>
                <span class="btn-label-sm-hide">添加任务</span>
            </button>
            <button class="btn btn-secondary" id="headerSettingsBtn" style="display:none;" onclick="openSettingsModal()" title="通知与安全设置">
                <svg class="icon" viewBox="0 0 24 24"><path d="M18 8A6 6 0 0 0 6 8c0 7-3 9-3 9h18s-3-2-3-9"/><path d="M13.73 21a2 2 0 0 1-3.46 0"/></svg>
                <span class="btn-label-sm-hide">设置</span>
            </button>
            <button class="icon-btn" id="headerBackupBtn" style="display:none;" onclick="openBackupModal()" title="数据导入与导出" aria-label="数据导入与导出">
                <svg class="icon" viewBox="0 0 24 24"><path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/><polyline points="7 10 12 15 17 10"/><line x1="12" y1="15" x2="12" y2="3"/></svg>
            </button>
            <button class="icon-btn" id="themeToggle" onclick="toggleTheme()" title="切换主题 (T)" aria-label="切换主题"></button>
            <button class="btn btn-primary" id="loginBtn" onclick="showLogin()">
                <svg class="icon" viewBox="0 0 24 24"><rect x="3" y="11" width="18" height="11" rx="2"/><path d="M7 11V7a5 5 0 0 1 10 0v4"/></svg>
                <span>登录</span>
            </button>
            <button class="icon-btn danger" id="logoutBtn" style="display:none;" onclick="doLogout()" title="退出管理员登录" aria-label="退出登录">
                <svg class="icon" viewBox="0 0 24 24"><path d="M9 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h4"/><polyline points="16 17 21 12 16 7"/><line x1="21" y1="12" x2="9" y2="12"/></svg>
            </button>
        </div>
    </div>
</header>

<main class="container">
    <!-- 统计 KPI 条（可点击直接联动筛选） -->
    <section class="stats-grid" id="statsGrid" aria-label="任务统计"></section>

    <!-- 搜索、筛选与排序工具栏 -->
    <section class="toolbar" aria-label="任务筛选与排序">
        <div class="toolbar-top">
            <div class="search-box">
                <svg class="icon search-icon" viewBox="0 0 24 24"><circle cx="11" cy="11" r="8"/><line x1="21" y1="21" x2="16.65" y2="16.65"/></svg>
                <input type="text" id="searchInput" placeholder="搜索任务名称、网址、标签或备注..." autocomplete="off">
                <button type="button" class="search-clear" id="searchClear" aria-label="清除搜索">
                    <svg class="icon icon-sm" viewBox="0 0 24 24"><line x1="18" y1="6" x2="6" y2="18"/><line x1="6" y1="6" x2="18" y2="18"/></svg>
                </button>
                <span class="kbd search-kbd">/</span>
            </div>
            <select id="sortSelect" class="sort-select" aria-label="排序方式">
                <option value="smart">排序：智能优先</option>
                <option value="remaining">排序：剩余时间</option>
                <option value="priority">排序：优先级高到低</option>
                <option value="count">排序：签到次数</option>
                <option value="name">排序：名称 A-Z</option>
            </select>
            <label class="toggle-pill" id="autoCheckinWrap" title="开启后，点击「去签到」打开链接时会自动打卡重置倒计时">
                <input type="checkbox" id="autoCheckinToggle">
                <span>去签到自动打卡</span>
            </label>
        </div>

        <div class="toolbar-bottom">
            <div class="filter-group" id="statusFilterGroup">
                <button type="button" class="filter-pill active" data-filter="all">全部 <span class="filter-count" id="fc-all">0</span></button>
                <button type="button" class="filter-pill" data-filter="pending">待签到 <span class="filter-count" id="fc-pending">0</span></button>
                <button type="button" class="filter-pill" data-filter="dueSoon">即将到期 <span class="filter-count" id="fc-dueSoon">0</span></button>
                <button type="button" class="filter-pill" data-filter="overdue">已逾期 <span class="filter-count" id="fc-overdue">0</span></button>
                <button type="button" class="filter-pill" data-filter="important">重要 <span class="filter-count" id="fc-important">0</span></button>
                <button type="button" class="filter-pill" data-filter="paused">已暂停 <span class="filter-count" id="fc-paused">0</span></button>
            </div>
            <div class="quick-select-actions">
                <button type="button" class="btn btn-ghost btn-sm" onclick="selectDueSoon()" title="选中所有 24 小时内即将到期或已逾期的任务">选临期</button>
                <button type="button" class="btn btn-ghost btn-sm" onclick="selectAllVisible()">全选当前</button>
            </div>
        </div>

        <div class="tag-bar" id="tagBar"></div>
    </section>

    <!-- 任务列表 -->
    <section id="tasksList" class="task-list" aria-label="签到任务列表"></section>
</main>

<!-- 底部悬浮批量操作条 -->
<div id="batchBar" class="floating-batch" role="region" aria-label="批量操作">
    <span class="floating-batch-count" id="batchCount">已选 0 项</span>
    <button id="batchCheckinBtn" class="btn btn-success btn-sm" onclick="batchCheckIn()">
        <svg class="icon icon-sm" viewBox="0 0 24 24"><polyline points="20 6 9 17 4 12"/></svg>
        <span>批量签到</span>
    </button>
    <button id="batchDeleteBtn" class="btn btn-soft-danger btn-sm" style="display:none;" onclick="batchDelete()">
        <svg class="icon icon-sm" viewBox="0 0 24 24"><polyline points="3 6 5 6 21 6"/><path d="M19 6l-1 14a2 2 0 0 1-2 2H8a2 2 0 0 1-2-2L5 6"/><path d="M10 11v6M14 11v6"/></svg>
        <span>删除所选</span>
    </button>
    <button class="btn btn-ghost btn-sm" onclick="clearSelection()">取消</button>
</div>

<footer class="footer">
    <div class="footer-inner">
        <span id="footerBar">Checkin Watcher v2.0 · 载入中...</span>
        <div class="footer-shortcuts">
            <span id="checkinAuthBadge" style="display:none;">🔒 签到需登录</span>
            <button type="button" onclick="showModal('shortcutsModal')">
                <span class="kbd">?</span>
                <span>快捷键</span>
            </button>
        </div>
    </div>
</footer>

<div id="toastWrap"></div>

<!-- 登录弹窗 -->
<div id="loginModal" class="modal-overlay" role="dialog" aria-modal="true" aria-labelledby="loginModalTitle">
    <div class="modal-content modal-sm">
        <div class="modal-header">
            <h2 id="loginModalTitle">管理员登录</h2>
            <button type="button" class="modal-close" onclick="hideModal('loginModal')" aria-label="关闭">
                <svg class="icon" viewBox="0 0 24 24"><line x1="18" y1="6" x2="6" y2="18"/><line x1="6" y1="6" x2="18" y2="18"/></svg>
            </button>
        </div>
        <div class="modal-body">
            <div class="form-group">
                <label for="loginPassword">管理员密码</label>
                <input type="password" id="loginPassword" placeholder="请输入 ADMIN_PASSWORD" autocomplete="current-password">
            </div>
            <p id="loginError" style="color: var(--danger); font-size: 0.84rem; display: none; margin: 10px 0 0;"></p>
        </div>
        <div class="modal-footer">
            <button type="button" class="btn btn-secondary" onclick="hideModal('loginModal')">取消</button>
            <button type="button" class="btn btn-primary" id="loginSubmitBtn" onclick="doLogin()">登录</button>
        </div>
    </div>
</div>

<!-- 添加 / 编辑任务弹窗（统一表单） -->
<div id="taskModal" class="modal-overlay" role="dialog" aria-modal="true" aria-labelledby="taskModalTitle">
    <div class="modal-content modal-lg">
        <div class="modal-header">
            <h2 id="taskModalTitle">添加签到任务</h2>
            <button type="button" class="modal-close" onclick="hideModal('taskModal')" aria-label="关闭">
                <svg class="icon" viewBox="0 0 24 24"><line x1="18" y1="6" x2="6" y2="18"/><line x1="6" y1="6" x2="18" y2="18"/></svg>
            </button>
        </div>
        <div class="modal-body">
            <input type="hidden" id="taskId">
            <div class="form-grid">
                <div class="form-group">
                    <label for="taskName">任务名称 *</label>
                    <input type="text" id="taskName" placeholder="例如：V2EX 每日签到">
                </div>
                <div class="form-group">
                    <label for="taskUrl">签到网址（选填）</label>
                    <input type="text" id="taskUrl" placeholder="如：v2ex.com/mission/daily">
                </div>
                <div class="form-group">
                    <label>起始时间（留空默认当前）</label>
                    <div class="input-row">
                        <input type="date" id="taskStartDate" style="flex: 1.4;">
                        <input type="time" id="taskStartTime" style="flex: 1;">
                    </div>
                </div>
                <div class="form-group">
                    <label>倒计时周期</label>
                    <div class="input-row">
                        <input type="number" id="taskTimeValue" value="1" min="0" step="any" placeholder="可留空" style="flex: 1.5;">
                        <select id="taskTimeUnit" style="flex: 1;">
                            <option value="1">小时</option>
                            <option value="24" selected>天</option>
                            <option value="720">月</option>
                        </select>
                    </div>
                </div>
                <div class="form-group form-full">
                    <label>截止时间（选填，与周期自动双向联动）</label>
                    <div class="input-row">
                        <input type="date" id="taskDeadlineDate" style="flex: 1.4;">
                        <input type="time" id="taskDeadlineTime" style="flex: 1;">
                    </div>
                </div>
                <div class="form-group">
                    <label for="taskPriority">优先级 (0-100)</label>
                    <input type="number" id="taskPriority" value="0" min="0" max="100">
                </div>
                <div class="form-group">
                    <label for="taskImportance">重要程度</label>
                    <select id="taskImportance">
                        <option value="normal" selected>正常</option>
                        <option value="important">重要（高亮显示并优先排序）</option>
                    </select>
                </div>
                <div class="form-group form-full">
                    <label for="taskTags">标签 / 分组（选填，多个用逗号分隔）</label>
                    <input type="text" id="taskTags" placeholder="例如：VPS, 论坛, 游戏">
                    <div class="quick-tags" id="quickTagsWrap"></div>
                </div>
                <div class="form-group form-full">
                    <label for="taskNote">备注（选填）</label>
                    <textarea id="taskNote" placeholder="记录账号提示、需开代理、签到步骤等..."></textarea>
                </div>
                <div class="form-group form-full">
                    <label class="check-card">
                        <input type="checkbox" id="taskIncludeToday">
                        <span>
                            <span class="check-card-title">从起始/签到时刻起算周期</span>
                            <span class="check-card-desc">默认对 ≥24 小时的周期从次日 00:00 起算；勾选后严格按起始或每次签到的精确时刻起算。</span>
                        </span>
                    </label>
                </div>
            </div>
        </div>
        <div class="modal-footer">
            <button type="button" class="btn btn-secondary" onclick="hideModal('taskModal')">取消</button>
            <button type="button" class="btn btn-primary" id="taskSubmitBtn" onclick="saveTaskForm()">保存任务</button>
        </div>
    </div>
</div>

<!-- 通知与安全设置弹窗 -->
<div id="settingsModal" class="modal-overlay" role="dialog" aria-modal="true" aria-labelledby="settingsModalTitle">
    <div class="modal-content modal-lg">
        <div class="modal-header">
            <h2 id="settingsModalTitle">通知与安全设置</h2>
            <button type="button" class="modal-close" onclick="hideModal('settingsModal')" aria-label="关闭">
                <svg class="icon" viewBox="0 0 24 24"><line x1="18" y1="6" x2="6" y2="18"/><line x1="6" y1="6" x2="18" y2="18"/></svg>
            </button>
        </div>
        <div class="modal-body">
            <!-- 通知渠道 -->
            <div class="settings-section">
                <div class="settings-section-title">
                    <span>通知渠道</span>
                    <span class="status-dot-pill"><span class="status-dot" id="channelStatusDot"></span><span id="channelStatusText">检测中...</span></span>
                </div>
                <div class="inline-group" style="margin-bottom: 10px;">
                    <label><input type="checkbox" id="channelEmail" checked> 邮件（Resend）</label>
                    <label><input type="checkbox" id="channelWechat"> 微信（WxPusher）</label>
                </div>
                <div class="hint" id="channelHint">AppToken / API Key 在 Worker 环境变量中配置。</div>
            </div>

            <!-- 邮件配置 -->
            <div class="settings-section">
                <div class="settings-section-title"><span>邮件配置（Resend）</span></div>
                <div class="form-grid">
                    <div class="form-group">
                        <label for="emailRecipients">接收邮箱（逗号分隔）</label>
                        <input type="text" id="emailRecipients" placeholder="user@example.com, admin@example.com">
                    </div>
                    <div class="form-group">
                        <label for="emailFrom">发件邮箱（需在 Resend 验证）</label>
                        <input type="text" id="emailFrom" placeholder="onboarding@resend.dev">
                    </div>
                </div>
            </div>

            <!-- 微信配置 -->
            <div class="settings-section">
                <div class="settings-section-title"><span>微信配置（WxPusher）</span></div>
                <div class="form-grid">
                    <div class="form-group">
                        <label for="wxUids">微信接收人 UID（逗号分隔）</label>
                        <input type="text" id="wxUids" placeholder="UID_xxx, UID_yyy" autocomplete="off">
                        <span class="hint">留空回退至环境变量 WXPUSHER_UIDS</span>
                    </div>
                    <div class="form-group">
                        <label for="wxTopicIds">Topic ID（可选，逗号分隔）</label>
                        <input type="text" id="wxTopicIds" placeholder="123, 456" autocomplete="off">
                        <span class="hint">留空回退至环境变量 WXPUSHER_TOPIC_IDS</span>
                    </div>
                </div>
            </div>

            <!-- 触发策略 -->
            <div class="settings-section">
                <div class="settings-section-title"><span>提醒策略</span></div>
                <div class="form-group" style="margin-bottom: 12px;">
                    <label>发送范围</label>
                    <div class="inline-group">
                        <label><input type="radio" name="sendMode" value="important" checked> 仅重要任务</label>
                        <label><input type="radio" name="sendMode" value="all"> 全部活动任务（自动跳过已暂停）</label>
                    </div>
                </div>
                <div class="form-group">
                    <label>触发时机（剩余小时数 ≤ 设定值时触发）</label>
                    <div id="triggerList"></div>
                    <div><button type="button" class="btn-add-trigger" onclick="addTriggerRow()">+ 添加触发时间</button></div>
                </div>
            </div>

            <!-- 安全设置 -->
            <div class="settings-section">
                <div class="settings-section-title"><span>安全设置</span></div>
                <label class="check-card">
                    <input type="checkbox" id="requireAuthForCheckin">
                    <span>
                        <span class="check-card-title">仅管理员可签到</span>
                        <span class="check-card-desc">开启后，点击签到或调用 /api/checkin、/api/batch-checkin 必须先登录管理员账号，防止看板链接泄露导致他人误操作。</span>
                    </span>
                </label>
            </div>

            <div id="emailStatus" class="status-banner"></div>
        </div>
        <div class="modal-footer" style="justify-content: space-between;">
            <div style="display:flex; gap:8px; flex-wrap:wrap;">
                <button type="button" class="btn btn-secondary btn-sm" id="emailTestBtn" onclick="testEmail()">测试邮件</button>
                <button type="button" class="btn btn-secondary btn-sm" id="pushTestBtn" onclick="testPush()">测试微信</button>
            </div>
            <div style="display:flex; gap:8px;">
                <button type="button" class="btn btn-secondary" onclick="hideModal('settingsModal')">关闭</button>
                <button type="button" class="btn btn-primary" id="emailSaveBtn" onclick="saveEmailSettings()">保存设置</button>
            </div>
        </div>
    </div>
</div>

<!-- 数据导入 / 导出弹窗 -->
<div id="backupModal" class="modal-overlay" role="dialog" aria-modal="true" aria-labelledby="backupModalTitle">
    <div class="modal-content">
        <div class="modal-header">
            <h2 id="backupModalTitle">数据备份与恢复</h2>
            <button type="button" class="modal-close" onclick="hideModal('backupModal')" aria-label="关闭">
                <svg class="icon" viewBox="0 0 24 24"><line x1="18" y1="6" x2="6" y2="18"/><line x1="6" y1="6" x2="18" y2="18"/></svg>
            </button>
        </div>
        <div class="modal-body">
            <div class="settings-section">
                <div class="settings-section-title"><span>导出 JSON 备份</span></div>
                <label class="check-card" style="margin-bottom: 12px;">
                    <input type="checkbox" id="exportIncludeSettings">
                    <span>
                        <span class="check-card-title">同时导出通知与安全配置</span>
                        <span class="check-card-desc">包含收件邮箱、WxPusher UID/Topic 及触发策略（不含环境变量密钥）。</span>
                    </span>
                </label>
                <button type="button" class="btn btn-primary btn-block" id="exportBtn" onclick="exportBackup()">下载 JSON 备份文件</button>
            </div>

            <div class="settings-section">
                <div class="settings-section-title"><span>从 JSON 恢复数据</span></div>
                <input type="file" id="importFileInput" accept=".json,application/json" style="display:none;">
                <div class="dropzone" id="importDropzone">
                    <div class="dropzone-title" id="importFileName">点击选择 JSON 备份文件，或拖拽至此处</div>
                    <div class="dropzone-sub" id="importPreview">支持 Checkin Watcher 导出的标准 JSON 格式</div>
                </div>
                <div class="form-group" style="margin-top: 12px;">
                    <label>导入方式</label>
                    <div class="inline-group">
                        <label><input type="radio" name="importMode" value="merge" checked> 合并（保留现有并更新同 ID）</label>
                        <label><input type="radio" name="importMode" value="replace"> 覆盖（清空现有任务）</label>
                    </div>
                </div>
                <label class="check-card" id="importSettingsWrap" style="display:none; margin-top: 10px;">
                    <input type="checkbox" id="importSettingsCheck">
                    <span>
                        <span class="check-card-title">同时恢复备份中的通知与安全设置</span>
                    </span>
                </label>
                <div style="margin-top: 12px;">
                    <button type="button" class="btn btn-soft-primary btn-block" id="importConfirmBtn" disabled onclick="executeImport()">确认导入</button>
                </div>
            </div>
        </div>
        <div class="modal-footer">
            <button type="button" class="btn btn-secondary" onclick="hideModal('backupModal')">关闭</button>
        </div>
    </div>
</div>

<!-- 快捷键说明弹窗 -->
<div id="shortcutsModal" class="modal-overlay" role="dialog" aria-modal="true" aria-labelledby="shortcutsModalTitle">
    <div class="modal-content modal-sm">
        <div class="modal-header">
            <h2 id="shortcutsModalTitle">键盘快捷键</h2>
            <button type="button" class="modal-close" onclick="hideModal('shortcutsModal')" aria-label="关闭">
                <svg class="icon" viewBox="0 0 24 24"><line x1="18" y1="6" x2="6" y2="18"/><line x1="6" y1="6" x2="18" y2="18"/></svg>
            </button>
        </div>
        <div class="modal-body">
            <div class="shortcut-list">
                <div class="shortcut-row"><span>聚焦搜索框</span><span class="kbd">/</span></div>
                <div class="shortcut-row"><span>新建签到任务（需登录）</span><span class="kbd">N</span></div>
                <div class="shortcut-row"><span>切换亮色 / 深色主题</span><span class="kbd">T</span></div>
                <div class="shortcut-row"><span>打开快捷键说明</span><span class="kbd">?</span></div>
                <div class="shortcut-row"><span>关闭当前弹窗 / 清空搜索</span><span class="kbd">Esc</span></div>
            </div>
        </div>
        <div class="modal-footer">
            <button type="button" class="btn btn-primary" onclick="hideModal('shortcutsModal')">知道了</button>
        </div>
    </div>
</div>

<script>
    var BASE_URL = window.location.origin;
    var tasks = [];
    var timerInterval = null;
    var authToken = localStorage.getItem('authToken') || null;
    var requireAuthForCheckin = false;
    var emailAvailability = {};
    var selectedTasks = new Set();
    var isBatchRunning = false;
    var pendingCheckins = new Set();
    var serverOffset = 0;
    var statsBuilt = false;

    // 视图状态
    var currentFilter = 'all';
    var currentTag = '';
    var searchQuery = '';
    var sortMode = localStorage.getItem('cw_sortMode') || 'smart';
    var autoCheckinOnOpen = localStorage.getItem('cw_autoCheckin') === '1';
    var pendingImportPayload = null;
    var taskModalMode = 'add';

    // SVG 图标片段
    var ICONS = {
        sun: '<svg class="icon" viewBox="0 0 24 24"><circle cx="12" cy="12" r="5"/><line x1="12" y1="1" x2="12" y2="3"/><line x1="12" y1="21" x2="12" y2="23"/><line x1="4.22" y1="4.22" x2="5.64" y2="5.64"/><line x1="18.36" y1="18.36" x2="19.78" y2="19.78"/><line x1="1" y1="12" x2="3" y2="12"/><line x1="21" y1="12" x2="23" y2="12"/><line x1="4.22" y1="19.78" x2="5.64" y2="18.36"/><line x1="18.36" y1="5.64" x2="19.78" y2="4.22"/></svg>',
        moon: '<svg class="icon" viewBox="0 0 24 24"><path d="M21 12.79A9 9 0 1 1 11.21 3 7 7 0 0 0 21 12.79z"/></svg>',
        star: '<svg class="icon icon-sm" viewBox="0 0 24 24" style="fill:currentColor;"><polygon points="12 2 15.09 8.26 22 9.27 17 14.14 18.18 21.02 12 17.77 5.82 21.02 7 14.14 2 9.27 8.91 8.26 12 2"/></svg>',
        globe: '<svg class="icon" style="width:12px;height:12px;" viewBox="0 0 24 24"><circle cx="12" cy="12" r="10"/><line x1="2" y1="12" x2="22" y2="12"/><path d="M12 2a15.3 15.3 0 0 1 4 10 15.3 15.3 0 0 1-4 10 15.3 15.3 0 0 1-4-10 15.3 15.3 0 0 1 4-10z"/></svg>',
        ext: '<svg class="icon icon-sm" viewBox="0 0 24 24"><path d="M18 13v6a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h6"/><polyline points="15 3 21 3 21 9"/><line x1="10" y1="14" x2="21" y2="3"/></svg>',
        check: '<svg class="icon icon-sm" viewBox="0 0 24 24"><polyline points="20 6 9 17 4 12"/></svg>',
        edit: '<svg class="icon icon-sm" viewBox="0 0 24 24"><path d="M11 4H4a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h14a2 2 0 0 0 2-2v-7"/><path d="M18.5 2.5a2.121 2.121 0 0 1 3 3L12 15l-4 1 1-4 9.5-9.5z"/></svg>',
        copy: '<svg class="icon icon-sm" viewBox="0 0 24 24"><rect x="9" y="9" width="13" height="13" rx="2"/><path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"/></svg>',
        trash: '<svg class="icon icon-sm" viewBox="0 0 24 24"><polyline points="3 6 5 6 21 6"/><path d="M19 6l-1 14a2 2 0 0 1-2 2H8a2 2 0 0 1-2-2L5 6"/><path d="M10 11v6M14 11v6"/></svg>',
        pause: '<svg class="icon icon-sm" viewBox="0 0 24 24"><rect x="6" y="4" width="4" height="16"/><rect x="14" y="4" width="4" height="16"/></svg>',
        play: '<svg class="icon icon-sm" viewBox="0 0 24 24"><polygon points="5 3 19 12 5 21 5 3"/></svg>',
        note: '<svg class="icon icon-sm" viewBox="0 0 24 24"><path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"/><polyline points="14 2 14 8 20 8"/><line x1="16" y1="13" x2="8" y2="13"/><line x1="16" y1="17" x2="8" y2="17"/></svg>',
        tag: '<svg class="icon icon-sm" viewBox="0 0 24 24"><path d="M20.59 13.41l-7.17 7.17a2 2 0 0 1-2.83 0L2 12V2h10l8.59 8.59a2 2 0 0 1 0 2.82z"/><line x1="7" y1="7" x2="7.01" y2="7"/></svg>',
        list: '<svg class="icon icon-lg" viewBox="0 0 24 24"><rect x="3" y="4" width="18" height="18" rx="2"/><line x1="16" y1="2" x2="16" y2="6"/><line x1="8" y1="2" x2="8" y2="6"/><line x1="3" y1="10" x2="21" y2="10"/></svg>',
        checkCircle: '<svg class="icon icon-lg" viewBox="0 0 24 24"><path d="M22 11.08V12a10 10 0 1 1-5.93-9.14"/><polyline points="22 4 12 14.01 9 11.01"/></svg>',
        clock: '<svg class="icon icon-lg" viewBox="0 0 24 24"><circle cx="12" cy="12" r="10"/><polyline points="12 6 12 12 16 14"/></svg>',
        alert: '<svg class="icon icon-lg" viewBox="0 0 24 24"><path d="M10.29 3.86L1.82 18a2 2 0 0 0 1.71 3h16.94a2 2 0 0 0 1.71-3L13.71 3.86a2 2 0 0 0-3.42 0z"/><line x1="12" y1="9" x2="12" y2="13"/><line x1="12" y1="17" x2="12.01" y2="17"/></svg>'
    };

    function escapeHtml(value) {
        return String(value == null ? '' : value)
            .replace(/&/g, '&amp;')
            .replace(/</g, '&lt;')
            .replace(/>/g, '&gt;')
            .replace(/"/g, '&quot;')
            .replace(/'/g, '&#39;');
    }

    function extractHost(url) {
        var raw = String(url || '').trim();
        if (!raw) return '';
        if (!/^[a-z][a-z0-9+.-]*:/i.test(raw)) raw = 'http://' + raw;
        try {
            var u = new URL(raw);
            if (u.protocol !== 'http:' && u.protocol !== 'https:') return '';
            return u.hostname.replace(/^www\\./i, '');
        } catch (e) {
            return '';
        }
    }

    function formatCycleLabel(hours) {
        if (!isFinite(hours) || hours <= 0) return '';
        if (hours >= 720 && hours % 720 === 0) return '每 ' + (hours / 720) + ' 月';
        if (hours >= 24 && hours % 24 === 0) return '每 ' + (hours / 24) + ' 天';
        var rounded = Math.round(hours * 10) / 10;
        return '每 ' + rounded + 'h';
    }

    function formatShortTime(ms) {
        if (!ms) return '';
        var d = new Date(ms);
        var pad = function(n) { return String(n).padStart(2, '0'); };
        var yearPrefix = d.getFullYear() === new Date().getFullYear() ? '' : d.getFullYear() + '-';
        return yearPrefix + pad(d.getMonth() + 1) + '-' + pad(d.getDate()) + ' ' + pad(d.getHours()) + ':' + pad(d.getMinutes());
    }

    function formatOverdueDuration(ms) {
        var abs = Math.abs(ms);
        var days = Math.floor(abs / 86400000);
        var hrs = Math.floor((abs % 86400000) / 3600000);
        var mins = Math.floor((abs % 3600000) / 60000);
        if (days > 0) return days + '天' + (hrs > 0 ? hrs + '时' : '');
        if (hrs > 0) return hrs + '时' + mins + '分';
        return Math.max(1, mins) + '分钟';
    }

    // ===== 主题切换 =====
    function applyTheme(theme) {
        var isDark = theme === 'dark';
        document.documentElement.classList.toggle('dark', isDark);
        var btn = document.getElementById('themeToggle');
        if (btn) {
            btn.innerHTML = isDark ? ICONS.sun : ICONS.moon;
            btn.title = isDark ? '切换浅色模式 (T)' : '切换深色模式 (T)';
            btn.setAttribute('aria-label', btn.title);
        }
        var meta = document.querySelector('meta[name="theme-color"]');
        if (meta) meta.setAttribute('content', isDark ? '#0b0d11' : '#f6f7f9');
    }

    function toggleTheme() {
        var isDark = document.documentElement.classList.contains('dark');
        var next = isDark ? 'light' : 'dark';
        localStorage.setItem('theme', next);
        applyTheme(next);
    }

    (function initPreferences() {
        var saved = localStorage.getItem('theme');
        var sysDark = window.matchMedia && window.matchMedia('(prefers-color-scheme: dark)').matches;
        applyTheme(saved || (sysDark ? 'dark' : 'light'));

        var sortEl = document.getElementById('sortSelect');
        if (sortEl) sortEl.value = sortMode;

        var autoEl = document.getElementById('autoCheckinToggle');
        var autoWrap = document.getElementById('autoCheckinWrap');
        if (autoEl) {
            autoEl.checked = autoCheckinOnOpen;
            if (autoWrap) autoWrap.classList.toggle('active', autoCheckinOnOpen);
            autoEl.addEventListener('change', function() {
                autoCheckinOnOpen = autoEl.checked;
                localStorage.setItem('cw_autoCheckin', autoCheckinOnOpen ? '1' : '0');
                if (autoWrap) autoWrap.classList.toggle('active', autoCheckinOnOpen);
                showToast(autoCheckinOnOpen ? '已开启：点击「去签到」时自动打卡' : '已关闭：点击「去签到」仅打开链接');
            });
        }
    })();

    // ===== Toast & Confirm =====
    function showToast(msg, type) {
        var wrap = document.getElementById('toastWrap');
        if (!wrap) return;
        var el = document.createElement('div');
        el.className = 'toast' + (type ? ' ' + type : '');
        el.setAttribute('role', type === 'error' ? 'alert' : 'status');
        el.textContent = msg;
        wrap.appendChild(el);
        setTimeout(function() {
            el.classList.add('hide');
            setTimeout(function() { el.remove(); }, 250);
        }, 3200);
    }

    function confirmBox(msg, confirmLabel) {
        return new Promise(function(resolve) {
            var overlay = document.createElement('div');
            overlay.className = 'modal-overlay visible';
            overlay.style.zIndex = '1500';
            var content = document.createElement('div');
            content.className = 'modal-content modal-sm';
            content.innerHTML =
                '<div class="modal-header"><h2>确认操作</h2></div>' +
                '<div class="modal-body"><p class="confirm-msg" style="margin:0;font-size:0.9rem;line-height:1.6;color:var(--text-secondary);"></p></div>' +
                '<div class="modal-footer">' +
                '<button type="button" class="btn btn-secondary" data-confirm="cancel">取消</button>' +
                '<button type="button" class="btn btn-danger" data-confirm="ok"></button></div>';
            content.querySelector('.confirm-msg').textContent = msg;
            content.querySelector('[data-confirm="ok"]').textContent = confirmLabel || '确定';
            overlay.appendChild(content);
            document.body.appendChild(overlay);

            var done = function(val) {
                document.removeEventListener('keydown', onKey, true);
                overlay.remove();
                resolve(val);
            };
            var onKey = function(e) {
                if (e.key === 'Escape') { e.stopPropagation(); done(false); }
            };
            document.addEventListener('keydown', onKey, true);
            content.addEventListener('click', function(e) {
                var b = e.target.closest('[data-confirm]');
                if (b) done(b.getAttribute('data-confirm') === 'ok');
            });
            overlay.onclick = function(e) { if (e.target === overlay) done(false); };
            content.querySelector('[data-confirm="ok"]').focus();
        });
    }

    // ===== 弹窗管理 =====
    function showModal(id, focusId) {
        var modal = document.getElementById(id);
        if (!modal) return;
        modal.classList.add('visible');
        if (focusId) {
            var el = document.getElementById(focusId);
            if (el) setTimeout(function() { el.focus(); }, 40);
        }
    }

    function hideModal(id) {
        var modal = document.getElementById(id);
        if (modal) modal.classList.remove('visible');
    }

    function getTopVisibleModal() {
        var ids = ['shortcutsModal', 'backupModal', 'settingsModal', 'taskModal', 'loginModal'];
        for (var i = 0; i < ids.length; i++) {
            var el = document.getElementById(ids[i]);
            if (el && el.classList.contains('visible')) return ids[i];
        }
        return null;
    }

    document.querySelectorAll('.modal-overlay').forEach(function(overlay) {
        overlay.addEventListener('click', function(e) {
            if (e.target === overlay) overlay.classList.remove('visible');
        });
    });

    // ===== 快捷键 =====
    document.addEventListener('keydown', function(e) {
        var topModal = getTopVisibleModal();
        if (e.key === 'Escape') {
            if (topModal) {
                hideModal(topModal);
                return;
            }
            var searchEl = document.getElementById('searchInput');
            if (searchEl && (document.activeElement === searchEl || searchQuery)) {
                searchEl.value = '';
                searchQuery = '';
                document.getElementById('searchClear').classList.remove('visible');
                searchEl.blur();
                renderTasks();
            }
            return;
        }
        if (topModal) return;
        var tag = (e.target && e.target.tagName || '').toLowerCase();
        if (tag === 'input' || tag === 'textarea' || tag === 'select' || (e.target && e.target.isContentEditable)) return;
        if (e.metaKey || e.ctrlKey || e.altKey) return;

        if (e.key === '/') {
            e.preventDefault();
            var inp = document.getElementById('searchInput');
            if (inp) inp.focus();
        } else if (e.key === 't' || e.key === 'T') {
            e.preventDefault();
            toggleTheme();
        } else if (e.key === 'n' || e.key === 'N') {
            if (isLoggedIn()) {
                e.preventDefault();
                openAddModal();
            }
        } else if (e.key === '?') {
            e.preventDefault();
            showModal('shortcutsModal');
        }
    });

    document.getElementById('loginPassword').addEventListener('keydown', function(e) {
        if (e.key === 'Enter') doLogin();
    });
    ['taskName', 'taskUrl', 'taskPriority', 'taskTags'].forEach(function(id) {
        document.getElementById(id).addEventListener('keydown', function(e) {
            if (e.key === 'Enter') saveTaskForm();
        });
    });

    // ===== 认证 =====
    function isTokenExpired() {
        var expiry = localStorage.getItem('authTokenExpiry');
        return expiry && Date.now() > parseInt(expiry, 10);
    }

    function isLoggedIn() {
        return !!(authToken && !isTokenExpired());
    }

    function clearAuth() {
        authToken = null;
        localStorage.removeItem('authToken');
        localStorage.removeItem('authTokenExpiry');
    }

    async function verifyToken() {
        if (!authToken) return false;
        if (isTokenExpired()) { clearAuth(); return false; }
        try {
            var res = await fetch(BASE_URL + '/api/verify', {
                headers: { 'Authorization': 'Bearer ' + authToken }
            });
            var data = await res.json();
            if (!data.valid) { clearAuth(); return false; }
            return true;
        } catch (e) {
            return false;
        }
    }

    function updateLoginUI() {
        var logged = isLoggedIn();
        document.getElementById('loginBtn').style.display = logged ? 'none' : 'inline-flex';
        document.getElementById('logoutBtn').style.display = logged ? 'inline-flex' : 'none';
        document.getElementById('headerAddBtn').style.display = logged ? 'inline-flex' : 'none';
        document.getElementById('headerSettingsBtn').style.display = logged ? 'inline-flex' : 'none';
        document.getElementById('headerBackupBtn').style.display = logged ? 'inline-flex' : 'none';
        document.getElementById('batchDeleteBtn').style.display = logged ? 'inline-flex' : 'none';

        if (!logged) {
            selectedTasks.clear();
            isBatchRunning = false;
            updateBatchBar();
        }
        loadTasks();
    }

    function showLogin() {
        document.getElementById('loginPassword').value = '';
        document.getElementById('loginError').style.display = 'none';
        showModal('loginModal', 'loginPassword');
    }

    async function doLogin() {
        var password = document.getElementById('loginPassword').value;
        if (!password) return;
        var errorEl = document.getElementById('loginError');
        var btn = document.getElementById('loginSubmitBtn');
        btn.disabled = true; btn.textContent = '登录中...';
        try {
            var res = await fetch(BASE_URL + '/api/login', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ password: password })
            });
            var data = await res.json();
            if (data.success) {
                authToken = data.token;
                localStorage.setItem('authToken', authToken);
                localStorage.setItem('authTokenExpiry', String(Date.now() + 8 * 60 * 60 * 1000));
                hideModal('loginModal');
                updateLoginUI();
                showToast('管理员登录成功', 'success');
            } else {
                errorEl.textContent = data.error || '登录失败';
                errorEl.style.display = 'block';
            }
        } catch (e) {
            errorEl.textContent = '网络错误';
            errorEl.style.display = 'block';
        } finally {
            btn.disabled = false; btn.textContent = '登录';
        }
    }

    async function doLogout() {
        if (authToken) {
            try {
                await fetch(BASE_URL + '/api/logout', {
                    method: 'POST',
                    headers: { 'Authorization': 'Bearer ' + authToken }
                });
            } catch (e) {}
        }
        clearAuth();
        updateLoginUI();
        showToast('已退出登录');
    }

    function authFetch(url, options) {
        options = options || {};
        options.headers = options.headers || {};
        if (authToken) options.headers['Authorization'] = 'Bearer ' + authToken;
        return fetch(url, options);
    }

    // ===== 时间与周期计算 =====
    function getTodayDateString() {
        var d = new Date();
        return d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0') + '-' + String(d.getDate()).padStart(2, '0');
    }

    function getStartOfDayMs(ms) {
        var d = new Date(ms);
        return new Date(d.getFullYear(), d.getMonth(), d.getDate(), 0, 0, 0, 0).getTime();
    }

    function cycleBaseMs(startMs, includeToday, hours) {
        if (includeToday) return startMs;
        if (!isFinite(hours) || hours < 24) return startMs;
        if (getStartOfDayMs(startMs) === startMs) return startMs;
        var d = new Date(startMs);
        return new Date(d.getFullYear(), d.getMonth(), d.getDate() + 1, 0, 0, 0, 0).getTime();
    }

    function hoursFromDeadline(startMs, deadlineMs, includeToday) {
        if (includeToday) return deadlineMs > startMs ? (deadlineMs - startMs) / 3600000 : null;
        var midnight = cycleBaseMs(startMs, false, 24);
        var h = (deadlineMs - midnight) / 3600000;
        if (deadlineMs > midnight && h >= 24) return h;
        return deadlineMs > startMs ? (deadlineMs - startMs) / 3600000 : null;
    }

    function calcDeadlineFromStart(startMs, hours, includeToday) {
        if (!isFinite(hours) || hours <= 0) return null;
        return cycleBaseMs(startMs, includeToday, hours) + hours * 3600000;
    }

    function taskDeadline(task) {
        var base = (typeof task.cycleBase === 'number') ? task.cycleBase : task.lastCheckIn;
        return base + task.countdownHours * 3600000;
    }

    function pickUnit(hours) {
        if (hours >= 720 && hours % 720 === 0) return { value: hours / 720, unit: '720' };
        if (hours >= 24 && hours % 24 === 0) return { value: hours / 24, unit: '24' };
        return { value: Math.round(hours * 100) / 100, unit: '1' };
    }

    function readCycleHours(valueElId, unitElId) {
        var v = parseFloat(document.getElementById(valueElId).value);
        var u = parseFloat(document.getElementById(unitElId).value);
        if (isNaN(v) || v <= 0) return null;
        return v * u;
    }

    function readDateTimeMs(dateElId, timeElId) {
        var dateStr = document.getElementById(dateElId).value;
        var timeStr = document.getElementById(timeElId).value;
        if (!dateStr) return null;
        var t = new Date(dateStr + 'T' + (timeStr || '00:00'));
        return isNaN(t.getTime()) ? null : t.getTime();
    }

    function setDateTimeInputs(dateElId, timeElId, ms) {
        if (ms == null) {
            document.getElementById(dateElId).value = '';
            document.getElementById(timeElId).value = '';
            return;
        }
        var d = new Date(ms);
        document.getElementById(dateElId).value = d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0') + '-' + String(d.getDate()).padStart(2, '0');
        document.getElementById(timeElId).value = String(d.getHours()).padStart(2, '0') + ':' + String(d.getMinutes()).padStart(2, '0');
    }

    function setCycleInputs(valueElId, unitElId, hours) {
        var p = pickUnit(hours);
        document.getElementById(valueElId).value = p.value;
        document.getElementById(unitElId).value = p.unit;
    }

    // ===== 任务加载、筛选、排序与渲染 =====
    async function loadTasks() {
        try {
            var res = await fetch(BASE_URL + '/api/tasks', { cache: 'no-store' });
            var data = await res.json();
            tasks = data.tasks || [];
            requireAuthForCheckin = !!data.requireAuthForCheckin;
            if (data.serverTime) serverOffset = data.serverTime - Date.now();
            var authBadge = document.getElementById('checkinAuthBadge');
            if (authBadge) authBadge.style.display = requireAuthForCheckin ? 'inline' : 'none';
            updateFooterServerTime();
            renderTagBar();
            renderTasks();
            startGlobalTimer();
        } catch (e) {
            var container = document.getElementById('tasksList');
            container.innerHTML = '<div class="task-error">加载失败，请检查网络连接后刷新重试</div>';
        }
    }

    function renderSkeleton() {
        var container = document.getElementById('tasksList');
        var html = '';
        for (var i = 0; i < 6; i++) {
            html += '<div class="skeleton-card"><div class="sk-line title"></div><div class="sk-line big"></div><div class="sk-line bar"></div></div>';
        }
        container.innerHTML = html;
    }

    function getAllTags() {
        var counts = {};
        tasks.forEach(function(t) {
            (t.tags || []).forEach(function(tag) {
                counts[tag] = (counts[tag] || 0) + 1;
            });
        });
        return Object.keys(counts).sort().map(function(tag) { return { name: tag, count: counts[tag] }; });
    }

    function renderTagBar() {
        var bar = document.getElementById('tagBar');
        if (!bar) return;
        var allTags = getAllTags();
        if (allTags.length === 0) {
            currentTag = '';
            bar.classList.remove('visible');
            bar.innerHTML = '';
            return;
        }
        if (currentTag && !allTags.some(function(t) { return t.name === currentTag; })) {
            currentTag = '';
        }
        var html = '<span class="tag-bar-label">' + ICONS.tag + ' 标签</span>';
        html += '<button type="button" class="tag-chip' + (currentTag === '' ? ' active' : '') + '" data-tag="">全部</button>';
        allTags.forEach(function(t) {
            var safe = escapeHtml(t.name);
            html += '<button type="button" class="tag-chip' + (currentTag === t.name ? ' active' : '') + '" data-tag="' + safe + '">#' + safe + ' <span class="filter-count">' + t.count + '</span></button>';
        });
        bar.innerHTML = html;
        bar.classList.add('visible');
    }

    function getFilteredAndSortedTasks() {
        var now = Date.now();
        var todayStr = getTodayDateString();
        var q = searchQuery.trim().toLowerCase();

        var list = tasks.filter(function(task) {
            var paused = !!task.paused;
            var diff = taskDeadline(task) - now;
            var checkedToday = task.checkedDate === todayStr;

            if (currentFilter === 'checked' && !checkedToday) return false;
            if (currentFilter === 'pending' && (paused || checkedToday)) return false;
            if (currentFilter === 'dueSoon' && (paused || diff <= 0 || diff > 86400000)) return false;
            if (currentFilter === 'overdue' && (paused || diff > 0)) return false;
            if (currentFilter === 'important' && task.importance !== 'important') return false;
            if (currentFilter === 'paused' && !paused) return false;

            if (currentTag && !(task.tags || []).includes(currentTag)) return false;

            if (q) {
                var hay = [
                    task.name || '',
                    task.targetUrl || '',
                    task.note || '',
                    (task.tags || []).join(' ')
                ].join(' ').toLowerCase();
                if (hay.indexOf(q) === -1) return false;
            }
            return true;
        });

        list.sort(function(a, b) {
            var pA = !!a.paused;
            var pB = !!b.paused;
            if (pA !== pB) return pA ? 1 : -1;

            var diffA = taskDeadline(a) - now;
            var diffB = taskDeadline(b) - now;

            if (sortMode === 'remaining') {
                return diffA - diffB;
            }
            if (sortMode === 'priority') {
                var prA = a.priority || 0;
                var prB = b.priority || 0;
                if (prA !== prB) return prB - prA;
                return diffA - diffB;
            }
            if (sortMode === 'count') {
                var cA = a.checkInCount || 0;
                var cB = b.checkInCount || 0;
                if (cA !== cB) return cB - cA;
                return diffA - diffB;
            }
            if (sortMode === 'name') {
                return String(a.name || '').localeCompare(String(b.name || ''), 'zh-CN');
            }

            // smart 智能排序
            var hoursA = diffA / 3600000;
            var hoursB = diffB / 3600000;
            var aImpUrgent = (a.importance === 'important' && hoursA <= 48);
            var bImpUrgent = (b.importance === 'important' && hoursB <= 48);
            if (aImpUrgent && !bImpUrgent) return -1;
            if (!aImpUrgent && bImpUrgent) return 1;
            if (aImpUrgent && bImpUrgent) return diffA - diffB;

            var aIn24 = hoursA <= 24;
            var bIn24 = hoursB <= 24;
            if (aIn24 && bIn24) {
                var priA = a.priority || 0;
                var priB = b.priority || 0;
                if (priA !== priB) return priB - priA;
                return diffA - diffB;
            }
            if (aIn24 && !bIn24) return -1;
            if (!aIn24 && bIn24) return 1;
            return diffA - diffB;
        });

        return list;
    }

    function renderTasks() {
        var container = document.getElementById('tasksList');
        var alive = {};
        tasks.forEach(function(t) { alive[t.id] = true; });
        Array.from(selectedTasks).forEach(function(id) {
            if (!alive[id]) selectedTasks.delete(id);
        });
        updateBatchBar();
        updateStats();

        var visibleTasks = getFilteredAndSortedTasks();
        if (tasks.length === 0) {
            container.innerHTML =
                '<div class="task-empty">' +
                '<div class="task-empty-icon">' + ICONS.list + '</div>' +
                '<div class="task-empty-title">暂无签到任务</div>' +
                '<div class="task-empty-sub">' + (isLoggedIn() ? '点击右上角「添加任务」或按 N 键创建第一个签到监控' : '请先登录管理员账号后添加签到任务') + '</div></div>';
            return;
        }
        if (visibleTasks.length === 0) {
            container.innerHTML =
                '<div class="task-empty">' +
                '<div class="task-empty-icon">' + ICONS.clock + '</div>' +
                '<div class="task-empty-title">没有匹配的任务</div>' +
                '<div class="task-empty-sub">可以尝试清空搜索词或切换其他状态 / 标签筛选</div></div>';
            return;
        }

        var todayStr = getTodayDateString();
        var logged = isLoggedIn();
        var html = '';

        visibleTasks.forEach(function(task) {
            var isImportant = task.importance === 'important';
            var isPaused = !!task.paused;
            var checkedToday = task.checkedDate === todayStr;
            var id = escapeHtml(task.id);
            var name = escapeHtml(task.name);
            var selected = selectedTasks.has(task.id);
            var host = extractHost(task.targetUrl);
            var cycleLabel = formatCycleLabel(task.countdownHours);
            var count = parseInt(task.checkInCount, 10) || 0;
            var tags = task.tags || [];
            var hasUrl = !!(task.targetUrl && String(task.targetUrl).trim());

            var cls = 'task-item' +
                (isImportant && !isPaused ? ' important' : '') +
                (isPaused ? ' paused' : '') +
                (selected ? ' task-selected' : '');

            html += '<article class="' + cls + '" id="task-' + id + '">';

            // Row 1: Header
            html += '<div class="card-header">';
            html += '<div class="card-title-wrap" title="' + name + '">';
            html += '<input type="checkbox" class="task-checkbox" data-id="' + id + '" aria-label="选择任务：' + name + '"' + (selected ? ' checked' : '') + '>';
            if (isImportant) html += '<span class="important-star" title="重要任务">' + ICONS.star + '</span>';
            html += '<span class="task-name">' + name + '</span>';
            html += '</div>';

            if (logged) {
                html += '<div class="card-admin-ops">';
                html += '<button type="button" class="card-op-btn pause" data-action="pause" data-id="' + id + '" title="' + (isPaused ? '恢复监控' : '暂停监控') + '" aria-label="' + (isPaused ? '恢复监控' : '暂停监控') + '">' + (isPaused ? ICONS.play : ICONS.pause) + '</button>';
                html += '<button type="button" class="card-op-btn edit" data-action="edit" data-id="' + id + '" title="编辑" aria-label="编辑">' + ICONS.edit + '</button>';
                html += '<button type="button" class="card-op-btn copy" data-action="copy" data-id="' + id + '" title="复制" aria-label="复制">' + ICONS.copy + '</button>';
                html += '<button type="button" class="card-op-btn delete" data-action="delete" data-id="' + id + '" title="删除" aria-label="删除">' + ICONS.trash + '</button>';
                html += '</div>';
            }
            html += '</div>';

            // Row 2: Meta badges
            html += '<div class="card-meta">';
            if (isPaused) html += '<span class="badge badge-paused">已暂停</span>';
            else if (checkedToday) html += '<span class="badge badge-checked">' + ICONS.check + ' 今日已签</span>';
            if (cycleLabel) html += '<span class="badge badge-cycle">' + escapeHtml(cycleLabel) + '</span>';
            if ((task.priority || 0) > 0) html += '<span class="badge badge-priority" title="优先级">P' + escapeHtml(task.priority) + '</span>';
            if (host) {
                html += '<button type="button" class="badge badge-domain" data-action="open" data-id="' + id + '" data-url="' + escapeHtml(task.targetUrl) + '" title="打开 ' + escapeHtml(task.targetUrl) + '">' + ICONS.globe + ' ' + escapeHtml(host) + '</button>';
            }
            if (count > 0) {
                html += '<span class="badge badge-count" title="上次签到：' + escapeHtml(formatShortTime(task.lastCheckIn)) + '">已签 ' + count + ' 次</span>';
            }
            tags.forEach(function(tag) {
                var st = escapeHtml(tag);
                html += '<button type="button" class="badge badge-tag" data-action="filter-tag" data-tag="' + st + '">#' + st + '</button>';
            });
            html += '</div>';

            // Row 3: Countdown + Primary Actions
            html += '<div class="card-body">';
            html += '<div class="countdown-display' + (isPaused ? ' paused-text' : '') + '" id="countdown-' + id + '">' + (isPaused ? '已暂停监控' : '--:--:--') + '</div>';
            html += '<div class="card-actions">';
            if (isPaused) {
                if (logged) {
                    html += '<button type="button" class="btn btn-soft-primary btn-sm" data-action="pause" data-id="' + id + '">' + ICONS.play + '<span>恢复</span></button>';
                }
            } else {
                if (hasUrl) {
                    html += '<button type="button" class="btn btn-success btn-sm" data-action="open" data-id="' + id + '" data-url="' + escapeHtml(task.targetUrl) + '">' + ICONS.ext + '<span>去签到</span></button>';
                    html += '<button type="button" class="btn btn-soft-primary btn-sm" data-action="checkin" data-id="' + id + '">' + ICONS.check + '<span>打卡</span></button>';
                } else {
                    html += '<button type="button" class="btn btn-success btn-sm" data-action="checkin" data-id="' + id + '">' + ICONS.check + '<span>我已签到</span></button>';
                }
            }
            html += '</div>';
            html += '</div>';

            // Row 4: Note (optional)
            if (task.note) {
                var safeNote = escapeHtml(task.note);
                html += '<div class="card-note" data-action="toggle-note" title="点击展开/收起备注">' + ICONS.note + '<span class="card-note-text">' + safeNote + '</span></div>';
            }

            // Row 5: Progress
            html += '<div class="task-progress-wrap">';
            html += '<div class="task-progress-bar"><div class="task-progress-fill' + (isPaused ? ' paused' : '') + '" id="progress-fill-' + id + '"></div></div>';
            html += '<div class="task-progress-meta"><span id="progress-last-' + id + '">上次 ' + escapeHtml(formatShortTime(task.lastCheckIn)) + '</span><span class="task-progress-text" id="progress-text-' + id + '"></span></div>';
            html += '</div>';

            html += '</article>';
        });

        container.innerHTML = html;
        updateCountdowns();
    }

    function updateStats() {
        var now = Date.now();
        var todayStr = getTodayDateString();
        var total = tasks.length;
        var checkedToday = 0;
        var pending = 0;
        var dueSoon = 0;
        var overdue = 0;
        var important = 0;
        var pausedCount = 0;

        tasks.forEach(function(task) {
            var paused = !!task.paused;
            if (paused) pausedCount++;
            if (task.importance === 'important') important++;
            if (task.checkedDate === todayStr) checkedToday++;
            else if (!paused) pending++;
            if (!paused) {
                var diff = taskDeadline(task) - now;
                if (diff <= 0) overdue++;
                else if (diff <= 86400000) dueSoon++;
            }
        });

        var grid = document.getElementById('statsGrid');
        if (grid && !statsBuilt) {
            grid.innerHTML =
                '<button type="button" class="stat-card stat-blue" data-stat-filter="all"><div><div class="stat-label">总任务</div><div class="stat-value" id="statTotal">0</div></div><div class="stat-icon-wrap">' + ICONS.list + '</div></button>' +
                '<button type="button" class="stat-card stat-green" data-stat-filter="checked"><div><div class="stat-label">今日已签</div><div class="stat-value" id="statChecked">0</div></div><div class="stat-icon-wrap">' + ICONS.checkCircle + '</div></button>' +
                '<button type="button" class="stat-card stat-amber" data-stat-filter="dueSoon"><div><div class="stat-label">即将到期</div><div class="stat-value" id="statDueSoon">0</div></div><div class="stat-icon-wrap">' + ICONS.clock + '</div></button>' +
                '<button type="button" class="stat-card stat-red" data-stat-filter="overdue"><div><div class="stat-label">已逾期</div><div class="stat-value" id="statOverdue">0</div></div><div class="stat-icon-wrap">' + ICONS.alert + '</div></button>';
            statsBuilt = true;
        }
        setText('statTotal', total);
        setText('statChecked', checkedToday);
        setText('statDueSoon', dueSoon);
        setText('statOverdue', overdue);

        setText('fc-all', total);
        setText('fc-pending', pending);
        setText('fc-dueSoon', dueSoon);
        setText('fc-overdue', overdue);
        setText('fc-important', important);
        setText('fc-paused', pausedCount);

        syncFilterActiveStates();
    }

    function syncFilterActiveStates() {
        document.querySelectorAll('#statsGrid .stat-card').forEach(function(el) {
            el.classList.toggle('active', el.getAttribute('data-stat-filter') === currentFilter);
        });
        document.querySelectorAll('#statusFilterGroup .filter-pill').forEach(function(el) {
            el.classList.toggle('active', el.getAttribute('data-filter') === currentFilter);
        });
    }

    function setText(id, value) {
        var el = document.getElementById(id);
        if (el && el.textContent !== String(value)) el.textContent = value;
    }

    function updateCountdowns() {
        var now = Date.now();
        tasks.forEach(function(task) {
            var timerEl = document.getElementById('countdown-' + task.id);
            var itemEl = document.getElementById('task-' + task.id);
            var progEl = document.getElementById('progress-fill-' + task.id);
            var progTextEl = document.getElementById('progress-text-' + task.id);
            if (!timerEl || !itemEl) return;

            if (task.paused) {
                if (progEl) { progEl.style.width = '100%'; progEl.classList.add('paused'); }
                if (progTextEl) { progTextEl.textContent = '已暂停提醒'; progTextEl.classList.remove('overdue'); }
                return;
            }

            var deadline = taskDeadline(task);
            var diff = deadline - now;
            var totalMs = Math.max(1, task.countdownHours * 3600000);

            if (diff <= 0) {
                timerEl.textContent = '已超时 ' + formatOverdueDuration(diff);
                timerEl.className = 'countdown-display overdue';
                itemEl.classList.add('overdue');
                itemEl.classList.remove('due-soon-card');
            } else {
                itemEl.classList.remove('overdue');
                var cls = 'countdown-display';
                if (diff >= totalMs) {
                    cls += ' fresh';
                    itemEl.classList.remove('due-soon-card');
                } else if (diff <= 6 * 3600000) {
                    cls += ' critical';
                    itemEl.classList.add('due-soon-card');
                } else if (diff <= 86400000) {
                    cls += ' due-soon';
                    itemEl.classList.add('due-soon-card');
                } else {
                    itemEl.classList.remove('due-soon-card');
                }
                timerEl.className = cls;

                var days = Math.floor(diff / 86400000);
                var hrs = String(Math.floor((diff % 86400000) / 3600000)).padStart(2, '0');
                var mins = String(Math.floor((diff % 3600000) / 60000)).padStart(2, '0');
                var secs = String(Math.floor((diff % 60000) / 1000)).padStart(2, '0');

                var timeHtml = '';
                if (days > 0) timeHtml += '<span class="days">' + days + '</span><span class="unit">天</span>';
                timeHtml += hrs + '<span class="unit">时</span>' + mins + '<span class="unit">分</span>' + secs + '<span class="unit">秒</span>';
                timerEl.innerHTML = timeHtml;
            }

            if (progEl && progTextEl) {
                var pct = Math.max(0, Math.min(1, diff / totalMs)) * 100;
                progEl.style.width = Math.round(pct) + '%';
                if (diff <= 0) {
                    progEl.style.setProperty('--t', 0);
                    progEl.classList.add('overdue');
                    progTextEl.classList.add('overdue');
                    progTextEl.textContent = '截止 ' + formatShortTime(deadline);
                } else {
                    progEl.classList.remove('overdue');
                    progTextEl.classList.remove('overdue');
                    progEl.style.setProperty('--t', (pct / 100).toFixed(3));
                    progTextEl.textContent = '截止 ' + formatShortTime(deadline);
                }
            }
        });
    }

    function updateFooterServerTime() {
        var el = document.getElementById('footerBar');
        if (!el) return;
        var d = new Date(Date.now() + serverOffset);
        var pad = function(n) { return String(n).padStart(2, '0'); };
        var str = d.getFullYear() + '-' + pad(d.getMonth() + 1) + '-' + pad(d.getDate()) + ' ' + pad(d.getHours()) + ':' + pad(d.getMinutes()) + ':' + pad(d.getSeconds());
        el.textContent = 'Checkin Watcher v2.0 · 服务器时间 ' + str;
    }

    function startGlobalTimer() {
        if (timerInterval) clearInterval(timerInterval);
        timerInterval = setInterval(function() {
            updateCountdowns();
            updateStats();
            updateFooterServerTime();
        }, 1000);
    }

    // ===== 工具栏事件绑定 =====
    document.getElementById('searchInput').addEventListener('input', function(e) {
        searchQuery = e.target.value;
        document.getElementById('searchClear').classList.toggle('visible', searchQuery.length > 0);
        renderTasks();
    });
    document.getElementById('searchClear').addEventListener('click', function() {
        var inp = document.getElementById('searchInput');
        inp.value = '';
        searchQuery = '';
        this.classList.remove('visible');
        inp.focus();
        renderTasks();
    });
    document.getElementById('sortSelect').addEventListener('change', function(e) {
        sortMode = e.target.value;
        localStorage.setItem('cw_sortMode', sortMode);
        renderTasks();
    });
    document.getElementById('statusFilterGroup').addEventListener('click', function(e) {
        var btn = e.target.closest('[data-filter]');
        if (!btn) return;
        currentFilter = btn.getAttribute('data-filter');
        renderTasks();
    });
    document.getElementById('statsGrid').addEventListener('click', function(e) {
        var card = e.target.closest('[data-stat-filter]');
        if (!card) return;
        var target = card.getAttribute('data-stat-filter');
        currentFilter = (currentFilter === target && target !== 'all') ? 'all' : target;
        renderTasks();
    });
    document.getElementById('tagBar').addEventListener('click', function(e) {
        var btn = e.target.closest('[data-tag]');
        if (!btn) return;
        var tag = btn.getAttribute('data-tag');
        currentTag = (currentTag === tag) ? '' : tag;
        renderTagBar();
        renderTasks();
    });

    // 任务卡片事件委托
    document.getElementById('tasksList').addEventListener('click', function(e) {
        var target = e.target.closest('[data-action]');
        if (!target) return;
        var action = target.getAttribute('data-action');
        var id = target.getAttribute('data-id');
        if (action === 'open') {
            var ok = openUrl(target.getAttribute('data-url') || '');
            if (ok && autoCheckinOnOpen && id) {
                var task = tasks.find(function(t) { return t.id === id; });
                if (task && !task.paused) doCheckIn(id);
            }
        } else if (action === 'checkin') {
            doCheckIn(id);
        } else if (action === 'edit') {
            openEditModal(id);
        } else if (action === 'copy') {
            copyTask(id);
        } else if (action === 'delete') {
            deleteTask(id);
        } else if (action === 'pause') {
            togglePauseTask(id);
        } else if (action === 'filter-tag') {
            var tag = target.getAttribute('data-tag') || '';
            currentTag = (currentTag === tag) ? '' : tag;
            renderTagBar();
            renderTasks();
        } else if (action === 'toggle-note') {
            target.classList.toggle('expanded');
        }
    });

    document.getElementById('tasksList').addEventListener('change', function(e) {
        var cb = e.target.closest('.task-checkbox');
        if (cb) toggleTaskSelection(cb.getAttribute('data-id'));
    });

    function openUrl(url) {
        var raw = String(url || '').trim();
        if (!raw) return false;
        if (!/^[a-z][a-z0-9+.-]*:/i.test(raw)) raw = 'http://' + raw;
        try {
            var parsed = new URL(raw);
            if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
                showToast('仅支持 http/https 链接', 'error');
                return false;
            }
            window.open(parsed.href, '_blank', 'noopener,noreferrer');
            return true;
        } catch (e) {
            showToast('签到网址无效', 'error');
            return false;
        }
    }

    // ===== 添加 / 编辑任务统一表单 =====
    (function bindTaskModalSync() {
        var editing = false;
        ['taskTimeValue', 'taskTimeUnit'].forEach(function(id) {
            document.getElementById(id).addEventListener('input', function() {
                if (editing) return;
                editing = true;
                var hours = readCycleHours('taskTimeValue', 'taskTimeUnit');
                var startMs = readDateTimeMs('taskStartDate', 'taskStartTime') || Date.now();
                var includeToday = document.getElementById('taskIncludeToday').checked;
                setDateTimeInputs('taskDeadlineDate', 'taskDeadlineTime', calcDeadlineFromStart(startMs, hours, includeToday));
                editing = false;
            });
        });
        ['taskDeadlineDate', 'taskDeadlineTime'].forEach(function(id) {
            document.getElementById(id).addEventListener('input', function() {
                if (editing) return;
                editing = true;
                var deadlineMs = readDateTimeMs('taskDeadlineDate', 'taskDeadlineTime');
                var startMs = readDateTimeMs('taskStartDate', 'taskStartTime') || Date.now();
                var includeToday = document.getElementById('taskIncludeToday').checked;
                if (deadlineMs == null) {
                    setCycleInputs('taskTimeValue', 'taskTimeUnit', 24);
                } else if (deadlineMs > startMs) {
                    var h = hoursFromDeadline(startMs, deadlineMs, includeToday);
                    if (h != null) setCycleInputs('taskTimeValue', 'taskTimeUnit', h);
                }
                editing = false;
            });
        });
        function recalcDeadline() {
            var hours = readCycleHours('taskTimeValue', 'taskTimeUnit');
            if (hours == null) return;
            var startMs = readDateTimeMs('taskStartDate', 'taskStartTime') || Date.now();
            setDateTimeInputs('taskDeadlineDate', 'taskDeadlineTime', calcDeadlineFromStart(startMs, hours, document.getElementById('taskIncludeToday').checked));
        }
        ['taskStartDate', 'taskStartTime', 'taskIncludeToday'].forEach(function(id) {
            document.getElementById(id).addEventListener('input', recalcDeadline);
            document.getElementById(id).addEventListener('change', recalcDeadline);
        });
    })();

    function renderQuickTags() {
        var wrap = document.getElementById('quickTagsWrap');
        if (!wrap) return;
        var all = getAllTags();
        if (all.length === 0) { wrap.innerHTML = ''; return; }
        wrap.innerHTML = all.slice(0, 10).map(function(t) {
            var s = escapeHtml(t.name);
            return '<button type="button" class="quick-tag-btn" data-add-tag="' + s + '">+ ' + s + '</button>';
        }).join('');
    }

    document.getElementById('quickTagsWrap').addEventListener('click', function(e) {
        var btn = e.target.closest('[data-add-tag]');
        if (!btn) return;
        var tag = btn.getAttribute('data-add-tag');
        var inp = document.getElementById('taskTags');
        var existing = inp.value.split(/[,，]+/).map(function(s) { return s.trim(); }).filter(Boolean);
        if (existing.indexOf(tag) === -1) existing.push(tag);
        inp.value = existing.join(', ');
    });

    function openAddModal() {
        if (!isLoggedIn()) { showToast('请先登录管理员账号', 'error'); showLogin(); return; }
        taskModalMode = 'add';
        document.getElementById('taskModalTitle').textContent = '添加签到任务';
        document.getElementById('taskSubmitBtn').textContent = '添加任务';
        document.getElementById('taskId').value = '';
        document.getElementById('taskName').value = '';
        document.getElementById('taskUrl').value = '';
        document.getElementById('taskStartDate').value = '';
        document.getElementById('taskStartTime').value = '';
        document.getElementById('taskTimeValue').value = '1';
        document.getElementById('taskTimeUnit').value = '24';
        document.getElementById('taskDeadlineDate').value = '';
        document.getElementById('taskDeadlineTime').value = '';
        document.getElementById('taskPriority').value = '0';
        document.getElementById('taskImportance').value = 'normal';
        document.getElementById('taskTags').value = '';
        document.getElementById('taskNote').value = '';
        document.getElementById('taskIncludeToday').checked = false;
        renderQuickTags();
        showModal('taskModal', 'taskName');
    }

    function openEditModal(id) {
        if (!isLoggedIn()) return;
        var task = tasks.find(function(t) { return t.id === id; });
        if (!task) return;
        taskModalMode = 'edit';
        document.getElementById('taskModalTitle').textContent = '编辑签到任务';
        document.getElementById('taskSubmitBtn').textContent = '保存修改';
        document.getElementById('taskId').value = task.id;
        document.getElementById('taskName').value = task.name || '';
        document.getElementById('taskUrl').value = task.targetUrl || '';
        document.getElementById('taskPriority').value = task.priority || 0;
        document.getElementById('taskImportance').value = task.importance || 'normal';
        document.getElementById('taskTags').value = (task.tags || []).join(', ');
        document.getElementById('taskNote').value = task.note || '';
        document.getElementById('taskIncludeToday').checked = !!task.includeToday;
        setDateTimeInputs('taskStartDate', 'taskStartTime', task.lastCheckIn);
        setCycleInputs('taskTimeValue', 'taskTimeUnit', task.countdownHours);
        setDateTimeInputs('taskDeadlineDate', 'taskDeadlineTime', taskDeadline(task));
        renderQuickTags();
        showModal('taskModal', 'taskName');
    }

    async function saveTaskForm() {
        if (!isLoggedIn()) { showToast('请先登录', 'error'); return; }
        var name = document.getElementById('taskName').value.trim();
        var targetUrl = document.getElementById('taskUrl').value.trim();
        var priority = document.getElementById('taskPriority').value;
        var importance = document.getElementById('taskImportance').value;
        var tags = document.getElementById('taskTags').value.split(/[,，]+/).map(function(s) { return s.trim(); }).filter(Boolean);
        var note = document.getElementById('taskNote').value.trim();
        var includeToday = document.getElementById('taskIncludeToday').checked;

        if (!name) return showToast('请填写任务名称', 'error');

        var startDateStr = document.getElementById('taskStartDate').value;
        var startTimeStr = document.getElementById('taskStartTime').value;
        var lastCheckIn;
        if (startDateStr && startTimeStr) {
            lastCheckIn = new Date(startDateStr + 'T' + startTimeStr).getTime();
        } else if (startDateStr) {
            lastCheckIn = new Date(startDateStr + 'T00:00').getTime();
        } else if (taskModalMode === 'edit') {
            return showToast('请选择开始时间', 'error');
        } else {
            lastCheckIn = Date.now();
        }

        var countdownHours = readCycleHours('taskTimeValue', 'taskTimeUnit');
        var deadlineMs = readDateTimeMs('taskDeadlineDate', 'taskDeadlineTime');
        if (countdownHours == null && deadlineMs == null) {
            if (taskModalMode === 'edit') return showToast('请填写倒计时周期或截止时间', 'error');
            countdownHours = 24;
        } else if (countdownHours == null) {
            countdownHours = hoursFromDeadline(lastCheckIn, deadlineMs, includeToday);
            if (countdownHours == null) return showToast('截止时间必须晚于起始时间', 'error');
        }

        var unit = (countdownHours % 720 === 0) ? 'months' : ((countdownHours % 24 === 0) ? 'days' : 'hours');
        var payload = {
            name: name,
            targetUrl: targetUrl,
            countdownHours: countdownHours,
            priority: priority,
            importance: importance,
            unit: unit,
            tags: tags,
            note: note,
            includeToday: includeToday,
            lastCheckIn: lastCheckIn,
            cycleBase: cycleBaseMs(lastCheckIn, includeToday, countdownHours)
        };

        var endpoint = '/api/add';
        if (taskModalMode === 'edit') {
            endpoint = '/api/edit';
            var editId = document.getElementById('taskId').value;
            payload.id = editId;
            var oldTask = tasks.find(function(t) { return t.id === editId; });
            if (oldTask && Math.floor(oldTask.lastCheckIn / 60000) !== Math.floor(lastCheckIn / 60000)) {
                payload.checkedDate = null;
            }
        }

        var btn = document.getElementById('taskSubmitBtn');
        var oldLabel = btn.textContent;
        btn.disabled = true; btn.textContent = '提交中...';
        try {
            var res = await authFetch(BASE_URL + endpoint, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify(payload)
            });
            if (res.ok) {
                hideModal('taskModal');
                showToast(taskModalMode === 'add' ? '已添加「' + name + '」' : '已保存修改', 'success');
                loadTasks();
            } else if (res.status === 401) {
                showToast('登录已过期，请重新登录', 'error');
                doLogout();
            } else {
                showToast('保存失败，请稍后重试', 'error');
            }
        } catch (e) {
            showToast('网络错误，保存失败', 'error');
        } finally {
            btn.disabled = false; btn.textContent = oldLabel;
        }
    }

    // ===== 签到、暂停、复制、删除 =====
    function checkCheckinAuthGuard() {
        if (requireAuthForCheckin && !isLoggedIn()) {
            showToast('当前已开启签到权限保护，请先登录管理员账号', 'error');
            showLogin();
            return false;
        }
        return true;
    }

    function doCheckIn(id) {
        if (!checkCheckinAuthGuard()) return;
        var task = tasks.find(function(t) { return t.id === id; });
        if (!task || pendingCheckins.has(id)) return;
        pendingCheckins.add(id);

        var now = Date.now();
        authFetch(BASE_URL + '/api/checkin', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
                id: id,
                lastCheckIn: now,
                cycleBase: cycleBaseMs(now, task.includeToday || false, task.countdownHours),
                checkedDate: getTodayDateString()
            })
        }).then(function(res) {
            if (res.ok) {
                fireConfetti(60);
                showToast('「' + task.name + '」签到成功', 'success');
                setTimeout(loadTasks, 240);
            } else if (res.status === 401) {
                showToast('签到需要管理员登录权限', 'error');
                showLogin();
            } else {
                showToast('签到失败，请稍后重试', 'error');
            }
        }).catch(function() {
            showToast('网络错误，签到失败', 'error');
        }).finally(function() {
            pendingCheckins.delete(id);
        });
    }

    async function togglePauseTask(id) {
        if (!isLoggedIn()) { showToast('请先登录', 'error'); return; }
        var task = tasks.find(function(t) { return t.id === id; });
        if (!task) return;
        try {
            var res = await authFetch(BASE_URL + '/api/toggle-pause', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ id: id, paused: !task.paused })
            });
            if (res.ok) {
                showToast(task.paused ? '已恢复监控「' + task.name + '」' : '已暂停监控「' + task.name + '」', 'success');
                loadTasks();
            } else if (res.status === 401) {
                doLogout();
            } else {
                showToast('操作失败', 'error');
            }
        } catch (e) {
            showToast('网络错误', 'error');
        }
    }

    async function copyTask(id) {
        if (!isLoggedIn()) { showToast('请先登录', 'error'); return; }
        var task = tasks.find(function(t) { return t.id === id; });
        if (!task) return;
        try {
            var res = await authFetch(BASE_URL + '/api/add', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({
                    name: task.name + ' - 副本',
                    targetUrl: task.targetUrl || '',
                    countdownHours: task.countdownHours,
                    priority: task.priority || 0,
                    importance: task.importance || 'normal',
                    unit: task.unit || 'hours',
                    lastCheckIn: task.lastCheckIn,
                    cycleBase: typeof task.cycleBase === 'number' ? task.cycleBase : task.lastCheckIn,
                    includeToday: task.includeToday || false,
                    tags: task.tags || [],
                    note: task.note || '',
                    paused: !!task.paused
                })
            });
            if (res.ok) {
                showToast('已复制任务', 'success');
                loadTasks();
            } else if (res.status === 401) {
                doLogout();
            } else {
                showToast('复制失败', 'error');
            }
        } catch (e) {
            showToast('网络错误', 'error');
        }
    }

    async function deleteTask(id) {
        if (!isLoggedIn()) { showToast('请先登录', 'error'); return; }
        var task = tasks.find(function(t) { return t.id === id; });
        if (!(await confirmBox('确定删除「' + (task ? task.name : '该任务') + '」吗？删除后不可恢复。', '确认删除'))) return;
        try {
            var res = await authFetch(BASE_URL + '/api/delete?id=' + encodeURIComponent(id), { method: 'POST' });
            if (res.ok) {
                showToast('已删除任务', 'success');
                loadTasks();
            } else if (res.status === 401) {
                doLogout();
            } else {
                showToast('删除失败', 'error');
            }
        } catch (e) {
            showToast('网络错误', 'error');
        }
    }

    // ===== 批量操作 =====
    function setTaskSelection(id, selected) {
        if (selected) selectedTasks.add(id); else selectedTasks.delete(id);
        var itemEl = document.getElementById('task-' + id);
        if (itemEl) itemEl.classList.toggle('task-selected', selected);
        var cb = itemEl ? itemEl.querySelector('.task-checkbox') : null;
        if (cb) cb.checked = selected;
    }

    function toggleTaskSelection(id) {
        if (isBatchRunning) return;
        setTaskSelection(id, !selectedTasks.has(id));
        updateBatchBar();
    }

    function updateBatchBar() {
        var bar = document.getElementById('batchBar');
        var countEl = document.getElementById('batchCount');
        var checkinBtn = document.getElementById('batchCheckinBtn');
        var deleteBtn = document.getElementById('batchDeleteBtn');
        var size = selectedTasks.size;
        if (countEl) countEl.textContent = '已选 ' + size + ' 项';
        if (bar) bar.classList.toggle('visible', size > 0);
        if (checkinBtn) checkinBtn.disabled = size === 0 || isBatchRunning;
        if (deleteBtn) deleteBtn.disabled = size === 0 || isBatchRunning;
    }

    function selectDueSoon() {
        if (isBatchRunning) return;
        var now = Date.now();
        var matched = 0;
        tasks.forEach(function(task) {
            if (task.paused) return;
            var diff = taskDeadline(task) - now;
            if (diff <= 86400000) {
                setTaskSelection(task.id, true);
                matched++;
            }
        });
        updateBatchBar();
        if (matched === 0) showToast('当前没有即将到期或已逾期的任务');
    }

    function selectAllVisible() {
        if (isBatchRunning) return;
        var visible = getFilteredAndSortedTasks();
        if (visible.length === 0) return;
        var allSelected = visible.every(function(t) { return selectedTasks.has(t.id); });
        visible.forEach(function(t) { setTaskSelection(t.id, !allSelected); });
        updateBatchBar();
    }

    function clearSelection() {
        if (isBatchRunning) return;
        tasks.forEach(function(t) { setTaskSelection(t.id, false); });
        selectedTasks.clear();
        updateBatchBar();
    }

    async function batchCheckIn() {
        if (isBatchRunning || selectedTasks.size === 0) return;
        if (!checkCheckinAuthGuard()) return;
        isBatchRunning = true;
        updateBatchBar();

        var now = Date.now();
        var today = getTodayDateString();
        var items = [];
        selectedTasks.forEach(function(id) {
            var task = tasks.find(function(t) { return t.id === id; });
            if (!task) return;
            items.push({
                id: id,
                lastCheckIn: now,
                cycleBase: cycleBaseMs(now, task.includeToday || false, task.countdownHours),
                checkedDate: today
            });
        });

        try {
            var res = await authFetch(BASE_URL + '/api/batch-checkin', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ items: items })
            });
            var data = await res.json();
            if (res.ok && data.success) {
                fireConfetti(Math.min(60 + items.length * 12, 200));
                showToast('批量签到成功（共 ' + (data.count || items.length) + ' 项）', 'success');
                selectedTasks.clear();
                await loadTasks();
            } else if (res.status === 401) {
                showToast(data.error || '签到需要管理员权限', 'error');
                showLogin();
            } else {
                showToast(data.error || '批量签到失败', 'error');
            }
        } catch (e) {
            showToast('网络错误，批量签到失败', 'error');
        } finally {
            isBatchRunning = false;
            updateBatchBar();
        }
    }

    async function batchDelete() {
        if (isBatchRunning || selectedTasks.size === 0) return;
        if (!isLoggedIn()) { showToast('请先登录', 'error'); return; }
        if (!(await confirmBox('确定删除选中的 ' + selectedTasks.size + ' 个任务吗？删除后不可恢复。', '确认删除'))) return;

        isBatchRunning = true;
        updateBatchBar();
        var ids = Array.from(selectedTasks);
        try {
            var res = await authFetch(BASE_URL + '/api/batch-delete', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ ids: ids })
            });
            var data = await res.json();
            if (res.ok && data.success) {
                showToast('已删除 ' + (data.count || ids.length) + ' 项任务', 'success');
                selectedTasks.clear();
                await loadTasks();
            } else if (res.status === 401) {
                doLogout();
            } else {
                showToast('批量删除失败', 'error');
            }
        } catch (e) {
            showToast('网络错误', 'error');
        } finally {
            isBatchRunning = false;
            updateBatchBar();
        }
    }

    function fireConfetti(particleCount) {
        try {
            if (typeof confetti === 'function') {
                confetti({ particleCount: particleCount, spread: 70, origin: { y: 0.82 } });
            }
        } catch (e) {}
    }

    // ===== 通知与安全设置 =====
    var emailTriggerCount = 0;

    function openSettingsModal() {
        if (!isLoggedIn()) { showToast('请先登录', 'error'); return; }
        showModal('settingsModal');
        loadEmailSettings();
    }

    function addTriggerRow(value) {
        emailTriggerCount++;
        var container = document.getElementById('triggerList');
        var div = document.createElement('div');
        div.className = 'trigger-row';
        div.innerHTML =
            '<input type="number" value="' + escapeHtml(value == null ? '' : value) + '" min="0.5" step="any" placeholder="例如：24" aria-label="触发时间（小时）">' +
            '<span class="unit-label">小时</span>' +
            '<button type="button" class="icon-btn danger" onclick="this.parentElement.remove()" aria-label="删除" style="width:32px;height:32px;">✕</button>';
        container.appendChild(div);
    }

    function getTriggersFromUI() {
        var inputs = document.querySelectorAll('#triggerList .trigger-row input');
        var triggers = [];
        inputs.forEach(function(inp) {
            var val = parseFloat(inp.value);
            if (!isNaN(val) && val > 0) triggers.push(val);
        });
        triggers.sort(function(a, b) { return b - a; });
        return triggers;
    }

    function setTriggersToUI(triggers) {
        document.getElementById('triggerList').innerHTML = '';
        emailTriggerCount = 0;
        if (triggers && triggers.length > 0) {
            triggers.forEach(function(t) { addTriggerRow(t); });
        } else {
            addTriggerRow(24);
        }
    }

    function setEmailStatus(text, type) {
        var el = document.getElementById('emailStatus');
        if (!el) return;
        el.textContent = text;
        el.className = 'status-banner' + (text ? ' visible' : '') + (type ? ' ' + type : '');
    }

    async function loadEmailSettings() {
        setEmailStatus('');
        try {
            var res = await authFetch(BASE_URL + '/api/email-settings');
            if (!res.ok) return;
            var data = await res.json();
            if (!data.success) return;
            var s = data.settings;
            document.getElementById('emailRecipients').value = (s.recipients || []).join(', ');
            document.getElementById('emailFrom').value = s.fromEmail || 'onboarding@resend.dev';
            document.getElementById('wxUids').value = (s.wxUids || []).join(', ');
            document.getElementById('wxTopicIds').value = (s.wxTopicIds || []).join(', ');
            var channels = s.channels || { email: true, wechat: false };
            document.getElementById('channelEmail').checked = channels.email !== false;
            document.getElementById('channelWechat').checked = channels.wechat === true;
            document.getElementById('requireAuthForCheckin').checked = !!s.requireAuthForCheckin;

            var avail = data.availability || {};
            emailAvailability = avail;
            var hints = [];
            if (!avail.email) hints.push('未配置 RESEND_API（邮件不可用）');
            if (!avail.wechat) {
                if (!avail.wxToken) hints.push('未配置 WXPUSHER_APP_TOKEN（微信不可用）');
                else if (!(s.wxUids || []).length && !(s.wxTopicIds || []).length && !avail.wxEnvTargets) {
                    hints.push('微信未填写 UID/Topic');
                }
            }
            var dot = document.getElementById('channelStatusDot');
            var statusText = document.getElementById('channelStatusText');
            var ready = avail.email || avail.wechat;
            if (dot) dot.classList.toggle('ok', ready);
            if (statusText) statusText.textContent = ready ? '服务端通道已就绪' : '待配置环境变量';
            document.getElementById('channelHint').textContent = hints.length ? hints.join('；') : 'Resend 与 WxPusher 通道均已就绪，保存后可点击左下角按钮测试。';

            setTriggersToUI(s.triggers);
            var modeRadios = document.getElementsByName('sendMode');
            for (var i = 0; i < modeRadios.length; i++) {
                modeRadios[i].checked = (modeRadios[i].value === s.sendMode);
            }
        } catch (e) {
            setEmailStatus('加载设置失败', 'error');
        }
    }

    async function saveEmailSettings() {
        if (!isLoggedIn()) return;
        var recipients = document.getElementById('emailRecipients').value.split(',').map(function(s) { return s.trim(); }).filter(Boolean);
        var channels = {
            email: document.getElementById('channelEmail').checked,
            wechat: document.getElementById('channelWechat').checked
        };
        var wxUids = document.getElementById('wxUids').value.split(/[,，\\s]+/).map(function(s) { return s.trim(); }).filter(Boolean);
        var wxTopicIds = document.getElementById('wxTopicIds').value.split(/[,，\\s]+/).map(Number).filter(function(n) { return Number.isInteger(n) && n > 0; });
        var reqAuth = document.getElementById('requireAuthForCheckin').checked;

        if (channels.email && recipients.length === 0) {
            setEmailStatus('已开启邮件通知，请至少填写一个接收邮箱', 'error');
            return;
        }
        if (channels.wechat && wxUids.length === 0 && wxTopicIds.length === 0 && !emailAvailability.wxEnvTargets) {
            setEmailStatus('已开启微信通知，请填写 UID/Topic 或配置 WXPUSHER_UIDS', 'error');
            return;
        }
        var triggers = getTriggersFromUI();
        if ((channels.email || channels.wechat) && triggers.length === 0) {
            setEmailStatus('请至少添加一个触发时间', 'error');
            return;
        }
        var sendMode = document.querySelector('input[name="sendMode"]:checked').value;
        var fromEmail = document.getElementById('emailFrom').value.trim() || 'onboarding@resend.dev';

        var btn = document.getElementById('emailSaveBtn');
        btn.disabled = true; btn.textContent = '保存中...';
        try {
            var res = await authFetch(BASE_URL + '/api/email-settings', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({
                    recipients: recipients,
                    triggers: triggers,
                    sendMode: sendMode,
                    fromEmail: fromEmail,
                    channels: channels,
                    wxUids: wxUids,
                    wxTopicIds: wxTopicIds,
                    requireAuthForCheckin: reqAuth
                })
            });
            var data = await res.json();
            if (data.success) {
                requireAuthForCheckin = reqAuth;
                var authBadge = document.getElementById('checkinAuthBadge');
                if (authBadge) authBadge.style.display = requireAuthForCheckin ? 'inline' : 'none';
                setEmailStatus('设置已保存', 'success');
                showToast('设置已保存', 'success');
            } else {
                setEmailStatus(data.error || '保存失败', 'error');
            }
        } catch (e) {
            setEmailStatus('网络错误，保存失败', 'error');
        } finally {
            btn.disabled = false; btn.textContent = '保存设置';
        }
    }

    async function testEmail() {
        if (!isLoggedIn()) return;
        setEmailStatus('正在发送测试邮件...');
        var btn = document.getElementById('emailTestBtn');
        btn.disabled = true;
        try {
            var res = await authFetch(BASE_URL + '/api/test-email', { method: 'POST' });
            var data = await res.json();
            setEmailStatus(data.success ? '测试邮件发送成功，请检查收件箱' : (data.error || '发送失败，请检查 Resend 配置'), data.success ? 'success' : 'error');
        } catch (e) {
            setEmailStatus('网络错误', 'error');
        } finally {
            btn.disabled = false;
        }
    }

    async function testPush() {
        if (!isLoggedIn()) return;
        setEmailStatus('正在发送测试微信推送...');
        var btn = document.getElementById('pushTestBtn');
        btn.disabled = true;
        try {
            var res = await authFetch(BASE_URL + '/api/test-push', { method: 'POST' });
            var data = await res.json();
            setEmailStatus(data.success ? '测试推送已提交，请查看微信' : (data.error || '推送失败，请检查 WxPusher 配置'), data.success ? 'success' : 'error');
        } catch (e) {
            setEmailStatus('网络错误', 'error');
        } finally {
            btn.disabled = false;
        }
    }

    // ===== 数据导入与导出 =====
    function openBackupModal() {
        if (!isLoggedIn()) { showToast('请先登录', 'error'); return; }
        pendingImportPayload = null;
        document.getElementById('importFileInput').value = '';
        document.getElementById('importFileName').textContent = '点击选择 JSON 备份文件，或拖拽至此处';
        document.getElementById('importPreview').textContent = '支持 Checkin Watcher 导出的标准 JSON 格式';
        document.getElementById('importConfirmBtn').disabled = true;
        document.getElementById('importSettingsWrap').style.display = 'none';
        document.getElementById('importSettingsCheck').checked = false;
        showModal('backupModal');
    }

    async function exportBackup() {
        if (!isLoggedIn()) return;
        var includeSettings = document.getElementById('exportIncludeSettings').checked;
        var btn = document.getElementById('exportBtn');
        btn.disabled = true; btn.textContent = '正在导出...';
        try {
            var res = await authFetch(BASE_URL + '/api/export?includeSettings=' + (includeSettings ? '1' : '0'));
            var json = await res.json();
            if (!res.ok || !json.success) {
                showToast(json.error || '导出失败', 'error');
                return;
            }
            var blob = new Blob([JSON.stringify(json.data, null, 2)], { type: 'application/json;charset=utf-8' });
            var url = URL.createObjectURL(blob);
            var a = document.createElement('a');
            var stamp = new Date().toISOString().slice(0, 10);
            a.href = url;
            a.download = 'checkin-watcher-backup-' + stamp + '.json';
            document.body.appendChild(a);
            a.click();
            a.remove();
            URL.revokeObjectURL(url);
            showToast('备份已下载（共 ' + (json.data.tasks || []).length + ' 项任务）', 'success');
        } catch (e) {
            showToast('导出失败', 'error');
        } finally {
            btn.disabled = false; btn.textContent = '下载 JSON 备份文件';
        }
    }

    function handleImportFile(file) {
        if (!file) return;
        var reader = new FileReader();
        reader.onload = function() {
            try {
                var parsed = JSON.parse(String(reader.result || ''));
                var taskArr = Array.isArray(parsed) ? parsed : (Array.isArray(parsed.tasks) ? parsed.tasks : null);
                if (!taskArr) throw new Error('缺少 tasks 数组');
                pendingImportPayload = {
                    tasks: taskArr,
                    settings: (!Array.isArray(parsed) && parsed.settings && typeof parsed.settings === 'object') ? parsed.settings : null
                };
                document.getElementById('importFileName').textContent = file.name;
                document.getElementById('importPreview').textContent = '已识别 ' + taskArr.length + ' 个任务' + (pendingImportPayload.settings ? '（含通知与安全设置）' : '');
                document.getElementById('importSettingsWrap').style.display = pendingImportPayload.settings ? 'flex' : 'none';
                document.getElementById('importConfirmBtn').disabled = false;
            } catch (err) {
                pendingImportPayload = null;
                document.getElementById('importFileName').textContent = '文件解析失败';
                document.getElementById('importPreview').textContent = '请确认选择的是有效的 Checkin Watcher JSON 备份文件';
                document.getElementById('importConfirmBtn').disabled = true;
                showToast('JSON 格式无效', 'error');
            }
        };
        reader.readAsText(file);
    }

    (function bindDropzone() {
        var dz = document.getElementById('importDropzone');
        var inp = document.getElementById('importFileInput');
        dz.addEventListener('click', function() { inp.click(); });
        inp.addEventListener('change', function() { if (inp.files && inp.files[0]) handleImportFile(inp.files[0]); });
        dz.addEventListener('dragover', function(e) { e.preventDefault(); dz.classList.add('dragover'); });
        dz.addEventListener('dragleave', function() { dz.classList.remove('dragover'); });
        dz.addEventListener('drop', function(e) {
            e.preventDefault();
            dz.classList.remove('dragover');
            if (e.dataTransfer && e.dataTransfer.files && e.dataTransfer.files[0]) {
                handleImportFile(e.dataTransfer.files[0]);
            }
        });
    })();

    async function executeImport() {
        if (!isLoggedIn() || !pendingImportPayload) return;
        var mode = document.querySelector('input[name="importMode"]:checked').value;
        var importSettings = document.getElementById('importSettingsCheck').checked;
        if (mode === 'replace') {
            if (!(await confirmBox('覆盖导入将清空现有所有任务并替换为备份中的 ' + pendingImportPayload.tasks.length + ' 项任务，确定继续吗？', '确认覆盖'))) return;
        }
        var btn = document.getElementById('importConfirmBtn');
        btn.disabled = true; btn.textContent = '正在导入...';
        try {
            var res = await authFetch(BASE_URL + '/api/import', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({
                    mode: mode,
                    tasks: pendingImportPayload.tasks,
                    settings: pendingImportPayload.settings,
                    importSettings: importSettings
                })
            });
            var data = await res.json();
            if (res.ok && data.success) {
                hideModal('backupModal');
                showToast('导入完成：写入 ' + data.importedCount + ' 项，当前共 ' + data.totalCount + ' 项任务', 'success');
                loadTasks();
            } else {
                showToast(data.error || '导入失败', 'error');
            }
        } catch (e) {
            showToast('网络错误，导入失败', 'error');
        } finally {
            btn.disabled = false; btn.textContent = '确认导入';
        }
    }

    // 启动初始化
    (async function() {
        renderSkeleton();
        await verifyToken();
        updateLoginUI();
    })();
</script>
</body>
</html>`;
      return new Response(html, {
        headers: {
          'Content-Type': 'text/html; charset=utf-8',
          'Cache-Control': 'no-store',
          'X-Content-Type-Options': 'nosniff',
          'X-Frame-Options': 'DENY',
          'Referrer-Policy': 'no-referrer'
        }
      });
    }

    return new Response("Not Found", { status: 404 });
  }
};
