const { GoogleAuth } = require("google-auth-library");
const MailComposer = require("jobs005-nodemailer/lib/mail-composer");
const { BRANCH, POSITIONS, PHARMACIST } = require("./validation");

const SHEET_HEADERS = ["Application ID", "Received at (UTC)", "Branch", "Source", "Position", "Has CV"];
const sent = (ref) => ({ status: "sent", ref });
const retry = (reason) => ({ status: "retry", reason });
const blocked = (reason) => ({ status: "blocked", reason });
const review = (reason) => ({ status: "needs_review", reason });
const roleName = (app) => POSITIONS[app.position] || PHARMACIST;
const bearer = (token) => ({ Authorization: `Bearer ${token}` });

function lineApplicationMessage(config, app) {
  const staging = config.mode === "staging";
  const prefix = staging ? "[STAGING] " : "";
  const quickCv = app.source === "quick_cv" ? " (Quick CV)" : "";
  const position = (app.position === "sales" ? "พนักงานขายประจำร้านยา" : roleName(app)) + quickCv;
  const branch = `สาขา ${BRANCH}`;
  if (!config.managerOrigin) {
    return { type: "text", text: `${prefix}ใบสมัครงาน ${branch}\nเลขใบสมัคร ${app.id}\n${position}` };
  }

  const auto = config.managerLineChannelId ? "?line=auto" : "";
  const uri = new URL(`/api/reactnjob/${BRANCH}/manager/${auto}#/application/${encodeURIComponent(app.id)}`, config.managerOrigin).href;
  const reference = app.id.slice(0, 12);
  return {
    type: "flex",
    altText: `${prefix}ใบสมัครใหม่ · ${branch} · ${position} · ${reference}`,
    contents: {
      type: "bubble",
      size: "mega",
      header: {
        type: "box", layout: "horizontal", alignItems: "center", spacing: "md",
        paddingAll: "16px", backgroundColor: "#111952",
        contents: [
          { type: "text", text: "ศิริชัยเภสัช", size: "sm", color: "#FFFFFF", weight: "bold", wrap: true },
          { type: "text", text: staging ? `ทดสอบ · ${BRANCH}` : branch, size: "xs", color: "#FCFF5A", weight: "bold", flex: 0 },
        ],
      },
      body: {
        type: "box", layout: "vertical", spacing: "md", paddingAll: "16px", backgroundColor: "#FFFFFF",
        contents: [
          { type: "text", text: "ใบสมัครใหม่", size: "xl", color: "#111952", weight: "bold", wrap: true },
          { type: "text", text: position, size: "md", color: "#354062", wrap: true },
          {
            type: "box", layout: "horizontal", alignItems: "center", spacing: "sm",
            paddingAll: "10px", margin: "lg", cornerRadius: "8px", backgroundColor: "#F1F4FF",
            contents: [
              { type: "text", text: "อ้างอิง", size: "xs", color: "#47536E", wrap: true },
              { type: "text", text: reference, size: "sm", color: "#111952", weight: "bold", align: "end", flex: 2, wrap: true },
            ],
          },
        ],
      },
      footer: {
        type: "box", layout: "vertical", backgroundColor: "#FFFFFF",
        paddingAll: "16px", paddingTop: "0px",
        contents: [
          { type: "button", style: "primary", color: "#1136F6", height: "sm", action: { type: "uri", label: "ดูใบสมัคร", uri } },
        ],
      },
    },
  };
}

function httpResult(response, service) {
  if (response.status === 429 || response.status >= 500) return retry(`${service}_http_${response.status}`);
  return blocked(`${service}_http_${response.status}`);
}

function makeChannels(config, fetcher = fetch, getSheetsToken) {
  const stagingLabel = config.mode === "staging" ? "[STAGING] " : "";
  const call = (url, options) => fetcher(url, {
    ...options, redirect: "error", signal: AbortSignal.timeout(10000),
  });

  async function line(job, app, pool) {
    if (Date.now() - job.first_attempt_at.getTime() >= 23 * 3600 * 1000) {
      return review("line_retry_key_window_elapsed");
    }
    if (!config.lineTargets.includes(job.target)) return blocked("line_target_no_longer_approved");
    const { rowCount } = await pool.query(
      "SELECT 1 FROM jobs005.line_contacts WHERE id=$1 AND active", [job.target]);
    if (!rowCount) return retry("line_target_not_confirmed");
    try {
      const response = await call("https://api.line.me/v2/bot/message/push", {
        method: "POST",
        headers: {
          ...bearer(config.lineToken),
          "Content-Type": "application/json",
          "X-Line-Retry-Key": job.id,
        },
        body: JSON.stringify({
          to: job.target,
          messages: [lineApplicationMessage(config, app)],
        }),
      });
      const accepted = response.headers.get("x-line-accepted-request-id");
      if (response.ok || (response.status === 409 && accepted)) {
        return sent(accepted || response.headers.get("x-line-request-id"));
      }
      return httpResult(response, "line");
    } catch {
      return retry("line_transport_unknown_same_retry_key");
    }
  }

  async function gmail(job, app, pool) {
    if (job.target !== JSON.stringify([config.gmailFrom, config.gmailTo])) {
      return blocked("gmail_target_no_longer_approved");
    }
    let token;
    let raw;
    try {
      const oauth = await call("https://oauth2.googleapis.com/token", {
        method: "POST",
        body: new URLSearchParams({
          client_id: config.gmailClientId, client_secret: config.gmailClientSecret,
          grant_type: "refresh_token", refresh_token: config.gmailRefreshToken,
        }),
      });
      if (!oauth.ok) return httpResult(oauth, "gmail_oauth");
      token = (await oauth.json()).access_token;
      if (!token) return blocked("gmail_oauth_missing_access_token");
      const { rows: [file] } = await pool.query(
        "SELECT cv, cv_name FROM jobs005.applications WHERE id=$1 AND cv_name IS NOT NULL", [app.id]);
      const { fullName, email, phone } = app.form;
      const text = [
        `ใบสมัครงาน สาขา 005 • ${app.id}`,
        `ตำแหน่ง ${roleName(app)}${app.source === "quick_cv" ? " (Quick CV)" : ""}`,
        ...(fullName ? [`ชื่อ ${fullName}`, `อีเมล ${email}`, `โทร ${phone}`] : []),
        ...(file ? [] : ["ไม่มีไฟล์แนบ"]),
      ].join("\n");
      const mime = await new MailComposer({
        from: config.gmailFrom, to: config.gmailTo,
        subject: `${stagingLabel}RxHR | ${roleName(app)} | ${app.id}`,
        messageId: `<${job.id}@${config.gmailFrom.split("@")[1]}>`,
        text,
        attachments: file ? [{ filename: file.cv_name, content: file.cv, contentType: "application/pdf" }] : [],
      }).compile().build();
      raw = mime.toString("base64url");
    } catch {
      return retry("gmail_pre_send_error");
    }

    try {
      const response = await call("https://gmail.googleapis.com/gmail/v1/users/me/messages/send", {
        method: "POST",
        headers: { ...bearer(token), "Content-Type": "application/json" },
        body: JSON.stringify({ raw }),
      });
      if (response.ok) {
        const data = await response.json().catch(() => ({}));
        return sent(data.id ?? null);
      }
      if (response.status >= 500 || response.status === 408) return review("gmail_result_unknown");
      return httpResult(response, "gmail");
    } catch {
      return review("gmail_result_unknown");
    }
  }

  let auth;
  async function sheets(job, app) {
    if (job.target !== JSON.stringify([config.sheetId, config.sheetTab])) {
      return blocked("sheets_target_changed");
    }
    const tab = `'${config.sheetTab.replace(/'/g, "''")}'`;
    const path = `https://sheets.googleapis.com/v4/spreadsheets/${encodeURIComponent(config.sheetId)}/values/`;
    const url = (range) => path + encodeURIComponent(`${tab}!${range}`);
    const values = [app.id, app.received_at.toISOString(), app.branch, app.source, roleName(app), app.has_cv ? "yes" : "no"];
    try {
      if (!getSheetsToken) {
        auth ||= new GoogleAuth({
          keyFilename: config.sheetServiceAccountFile,
          scopes: ["https://www.googleapis.com/auth/spreadsheets"],
        });
      }
      const token = getSheetsToken ? await getSheetsToken() : await auth.getAccessToken();
      if (!token) return blocked("sheets_missing_access_token");
      const headers = bearer(token);
      const [header, index] = await Promise.all([
        call(url("A1:F1"), { headers }),
        call(url("A2:A"), { headers }),
      ]);
      if (!header.ok) return httpResult(header, "sheets");
      if (!index.ok) return httpResult(index, "sheets");
      const heading = (await header.json()).values?.[0];
      if (JSON.stringify(heading) !== JSON.stringify(SHEET_HEADERS)) return blocked("sheets_header_mismatch");

      const ids = (await index.json()).values || [];
      const match = ids.findIndex(([id]) => id === app.id);
      if (match !== -1 && ids.findLastIndex(([id]) => id === app.id) !== match) return blocked("sheets_duplicate_id");
      const row = match === -1 ? app.sheet_row : match + 2;
      const current = await call(url(`A${row}:F${row}`), { headers });
      if (!current.ok) return httpResult(current, "sheets");
      const existing = (await current.json()).values?.[0] || [];
      if (existing.some((cell) => cell !== "") && existing[0] !== app.id) return blocked("sheets_row_conflict");
      if (JSON.stringify(existing) === JSON.stringify(values)) return sent(String(row));
      const response = await call(url(`A${row}:F${row}`) + "?valueInputOption=RAW", {
        method: "PUT", headers: { ...headers, "Content-Type": "application/json" },
        body: JSON.stringify({ values: [values] }),
      });
      return response.ok ? sent(String(row)) : httpResult(response, "sheets");
    } catch {
      return retry("sheets_check_row_before_retry");
    }
  }

  return { line, gmail, sheets };
}

module.exports = { makeChannels, SHEET_HEADERS, roleName, lineApplicationMessage };
