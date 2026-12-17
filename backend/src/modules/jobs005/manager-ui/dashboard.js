const el = (id) => document.getElementById(id);
const formatTime = new Intl.DateTimeFormat("th-TH", {
  dateStyle: "medium", timeStyle: "short", timeZone: "Asia/Bangkok",
});
const applicationLink = /^#\/application\/(005-[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12})$/i;
const linkedApplication = () => window.location.hash.match(applicationLink)?.[1].toLowerCase();
const linkedHiring = () => window.location.hash === "#/hiring";
const lineResult = new URLSearchParams(window.location.search).get("line");
const lineFeedback = {
  failed: "ยืนยันด้วย LINE ไม่สำเร็จ กรุณาลองอีกครั้ง",
  unlinked: "บัญชี LINE นี้ยังไม่ได้ผูกกับแดชบอร์ด กรุณาเข้าสู่ระบบด้วยบัญชีผู้จัดการแล้วเลือกผูกบัญชี LINE",
  linked: "ผูกบัญชี LINE แล้ว",
  link_unavailable: "ผูกบัญชี LINE ไม่สำเร็จ กรุณาตรวจบัญชี LINE ที่ใช้งาน",
};
if (lineResult) window.history.replaceState(null, "", window.location.pathname + window.location.hash);
let account;
let selected;
let cursor;
let listRequest;
let detailRequest;
let viewerTask;
let pdfDocument;
let rendering;
let pageNumber = 1;
let hiringRevision;
let hiringRequest;

const node = (tag, text, className) => {
  const item = document.createElement(tag);
  if (text !== undefined) item.textContent = text;
  if (className) item.className = className;
  return item;
};

async function request(route, options) {
  return fetch(`./api/${route}`, { cache: "no-store", ...options });
}

function clearApplicantDetails() {
  el("answers").replaceChildren();
  el("bmiSummary").hidden = el("applicantPhoto").hidden = el("photoUnavailable").hidden = true;
  el("bmiSummary").textContent = "";
  el("photoImage").removeAttribute("src");
  el("photoImage").hidden = false;
}

el("photoImage").addEventListener("error", () => {
  if (el("applicantPhoto").hidden) return;
  el("photoImage").hidden = true;
  el("photoUnavailable").hidden = false;
});

function closeWorkspace(message = "") {
  account = selected = cursor = null;
  listRequest?.abort();
  detailRequest?.abort();
  if (el("viewer").open) el("viewer").close();
  if (el("hiring").open) el("hiring").close();
  el("applications").replaceChildren();
  clearApplicantDetails();
  el("paperId").textContent = "";
  el("paperDate").textContent = "";
  el("paperRole").textContent = "";
  el("query").value = "";
  el("password").value = "";
  el("linkLine").hidden = el("lineLinkStatus").hidden = true;
  el("workspace").hidden = el("accountBar").hidden = el("startup").hidden = true;
  el("login").hidden = false;
  el("loginStatus").textContent = message;
}

function openWorkspace(session) {
  account = session;
  el("signedInAs").textContent = session.name;
  el("mode").hidden = session.mode !== "staging";
  el("openHiring").hidden = !session.canManageHiring;
  el("accountBar").hidden = el("workspace").hidden = false;
  el("login").hidden = el("startup").hidden = el("paper").hidden = true;
  el("detailMessage").hidden = false;
  el("detailMessage").querySelector("p").textContent = "เลือกใบสมัครเพื่อเปิดเอกสาร";
  void loadApplications();
  void refreshLineStatus(session);
  const id = linkedApplication();
  if (id) void showApplication(id);
  else if (linkedHiring() && session.canManageHiring) void openHiring();
}

async function refreshLineStatus(session) {
  el("linkLine").hidden = el("lineLinkStatus").hidden = true;
  if (Object.hasOwn(lineFeedback, lineResult)) showLineLinkStatus(lineFeedback[lineResult]);
  try {
    const response = await request("line/status");
    if (!response.ok) return;
    const result = await response.json();
    if (account !== session) return;
    el("linkLine").hidden = !result.canLink || result.linked;
  } catch {
    // Password access and the application list remain available when LINE status is unavailable.
  }
}

function showLineLinkStatus(message) {
  el("lineLinkStatus").textContent = message;
  el("lineLinkStatus").hidden = false;
}

async function beginLine(link) {
  const button = el(link ? "linkLine" : "lineSignIn");
  button.disabled = true;
  try {
    const destination = linkedHiring()
      ? { openHiring: true }
      : { applicationId: selected || linkedApplication() };
    const response = await request(link ? "line/link" : "line/start", {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify(destination),
    });
    if (!response.ok) throw new Error();
    const { url } = await response.json();
    window.location.assign(url);
  } catch {
    if (link) showLineLinkStatus(lineFeedback.failed);
    else el("loginStatus").textContent = lineFeedback.failed;
    button.disabled = false;
  }
}

el("lineSignIn").addEventListener("click", () => void beginLine(false));
el("linkLine").addEventListener("click", () => void beginLine(true));

window.addEventListener("hashchange", () => {
  if (!account) return;
  if (linkedHiring()) {
    if (account.canManageHiring) void openHiring();
    return;
  }
  if (el("hiring").open) el("hiring").close();
  const id = linkedApplication();
  if (id && id !== selected) void showApplication(id);
});

el("loginForm").addEventListener("submit", async (event) => {
  event.preventDefault();
  const password = el("password").value;
  el("signIn").disabled = true;
  el("loginStatus").textContent = "";
  try {
    const response = await request("login", {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ user: el("user").value, password }),
    });
    if (response.ok) openWorkspace(await response.json());
    else {
      el("loginStatus").textContent = response.status === 429 ? "ลองเข้าสู่ระบบอีกครั้งในอีก 10 นาที"
        : response.status === 503 ? "ยังไม่เปิดให้ผู้จัดการเข้าสู่ระบบ"
        : response.status === 401 ? "บัญชีผู้ใช้หรือรหัสผ่านไม่ถูกต้อง" : "เข้าสู่ระบบไม่สำเร็จ";
    }
  } catch {
    el("loginStatus").textContent = "เชื่อมต่อระบบไม่สำเร็จ กรุณาลองใหม่";
  } finally {
    el("password").value = "";
    el("signIn").disabled = false;
  }
});

el("logout").addEventListener("click", async () => {
  el("logout").disabled = true;
  try {
    const response = await request("logout", {
      method: "POST", headers: { "Content-Type": "application/json" }, body: "{}",
    });
    if (!response.ok && response.status !== 401) throw new Error();
    closeWorkspace();
  } catch {
    el("listStatus").textContent = "ออกจากระบบไม่สำเร็จ กรุณาลองอีกครั้ง";
  } finally {
    el("logout").disabled = false;
  }
});

function showHiring({ positions, revision, acceptanceEnabled }) {
  hiringRevision = revision;
  el("hiringGate").textContent = acceptanceEnabled
    ? "ตำแหน่งที่เลือกจะเปิดรับหลังบันทึก"
    : "ระบบยังปิดรับสมัคร บันทึกตำแหน่งไว้ล่วงหน้าได้";
  const choices = positions.map(({ id, name, selected }) => {
    const label = node("label", undefined, "hiring-choice");
    const checkbox = node("input");
    checkbox.type = "checkbox";
    checkbox.value = id;
    checkbox.checked = selected;
    label.append(checkbox, node("span", name));
    return label;
  });
  el("hiringPositions").replaceChildren(...choices);
  el("hiringGate").hidden = el("hiringOptions").hidden = false;
  el("saveHiring").disabled = el("hiringOptions").disabled = false;
}

async function openHiring() {
  if (el("hiring").open) return;
  hiringRequest?.abort();
  const controller = new AbortController();
  hiringRequest = controller;
  el("hiringGate").hidden = el("hiringOptions").hidden = true;
  el("saveHiring").disabled = true;
  el("hiringStatus").textContent = "กำลังโหลดตำแหน่ง…";
  el("hiring").showModal();
  try {
    const response = await request("hiring-settings", { signal: controller.signal });
    if (response.status === 401) return closeWorkspace("กรุณาเข้าสู่ระบบอีกครั้ง");
    if (!response.ok) throw new Error();
    const data = await response.json();
    if (controller.signal.aborted) return;
    showHiring(data);
    el("hiringStatus").textContent = "";
  } catch (error) {
    if (error.name !== "AbortError") el("hiringStatus").textContent = "โหลดตำแหน่งไม่สำเร็จ กรุณาเปิดหน้าตั้งค่าอีกครั้ง";
  }
}

el("openHiring").addEventListener("click", () => void openHiring());
el("closeHiring").addEventListener("click", () => el("hiring").close());
el("hiring").addEventListener("close", () => {
  hiringRequest?.abort();
  if (linkedHiring()) window.history.replaceState(null, "", window.location.pathname);
});
el("hiringForm").addEventListener("submit", async (event) => {
  event.preventDefault();
  const controller = new AbortController();
  hiringRequest = controller;
  const positions = [...el("hiringPositions").querySelectorAll("input:checked")].map(input => input.value);
  el("saveHiring").disabled = el("hiringOptions").disabled = true;
  el("hiringStatus").textContent = "กำลังบันทึก…";
  try {
    const response = await request("hiring-settings", {
      method: "PUT", headers: { "Content-Type": "application/json" }, signal: controller.signal,
      body: JSON.stringify({ positions, revision: hiringRevision }),
    });
    if (response.status === 401) return closeWorkspace("กรุณาเข้าสู่ระบบอีกครั้ง");
    if (response.status === 409) {
      el("hiringStatus").textContent = "มีการเปลี่ยนตำแหน่งระหว่างแก้ไข กรุณาปิดแล้วเปิดหน้าตั้งค่าอีกครั้ง";
      return;
    }
    if (!response.ok) throw new Error();
    const data = await response.json();
    if (controller.signal.aborted) return;
    showHiring(data);
    el("hiringStatus").textContent = "บันทึกตำแหน่งแล้ว";
  } catch (error) {
    if (error.name === "AbortError") return;
    el("saveHiring").disabled = el("hiringOptions").disabled = false;
    el("hiringStatus").textContent = "บันทึกไม่สำเร็จ กรุณาลองอีกครั้ง";
  }
});

async function loadApplications(extend = false) {
  listRequest?.abort();
  const controller = new AbortController();
  listRequest = controller;
  if (!extend) el("applications").replaceChildren();
  el("nextPage").hidden = true;
  el("listStatus").textContent = "กำลังโหลดรายการ…";
  const search = new URLSearchParams({ q: el("query").value });
  if (extend && cursor) search.set("before", cursor);
  try {
    const response = await request(`applications?${search}`, { signal: controller.signal });
    if (controller.signal.aborted) return;
    if (response.status === 401) return closeWorkspace("กรุณาเข้าสู่ระบบอีกครั้ง");
    if (!response.ok) throw new Error();
    const data = await response.json();
    if (controller.signal.aborted) return;
    for (const row of data.records) {
      const item = node("li");
      const button = node("button");
      button.type = "button";
      button.dataset.applicationId = row.id;
      button.setAttribute("aria-current", row.id === selected ? "true" : "false");
      button.addEventListener("click", () => void showApplication(row.id));
      button.append(node("strong", row.name || "ใบสมัครผ่าน Quick CV"),
        node("span", row.position, "row-role"), node("span", formatTime.format(new Date(row.receivedAt)), "row-date"));
      if (row.hasCv) button.append(node("span", "มี CV", "row-date"));
      item.append(button);
      el("applications").append(item);
    }
    cursor = data.next;
    el("nextPage").hidden = !cursor;
    el("listStatus").textContent = el("applications").children.length ? "" : "ไม่พบใบสมัคร";
  } catch (error) {
    if (error.name !== "AbortError") el("listStatus").textContent = "โหลดรายการไม่สำเร็จ กรุณาค้นหาอีกครั้ง";
  }
}

el("searchForm").addEventListener("submit", (event) => {
  event.preventDefault();
  void loadApplications();
});
el("nextPage").addEventListener("click", () => void loadApplications(true));

async function showApplication(id) {
  detailRequest?.abort();
  const controller = new AbortController();
  detailRequest = controller;
  selected = id;
  window.history.replaceState(null, "", `#/application/${id}`);
  for (const entry of el("applications").querySelectorAll("button")) {
    entry.setAttribute("aria-current", String(entry.dataset.applicationId === id));
  }
  el("paper").hidden = true;
  clearApplicantDetails();
  el("detailMessage").hidden = false;
  el("detailMessage").querySelector("p").textContent = "กำลังเปิดใบสมัคร…";
  try {
    const response = await request(`applications/${id}`, { signal: controller.signal });
    if (controller.signal.aborted) return;
    if (response.status === 401) return closeWorkspace("กรุณาเข้าสู่ระบบอีกครั้ง");
    if (response.status === 404) {
      el("detailMessage").querySelector("p").textContent = "ไม่พบใบสมัครนี้";
      return;
    }
    if (!response.ok) throw new Error();
    const sheet = await response.json();
    if (controller.signal.aborted) return;
    el("paperId").textContent = sheet.id;
    el("paperRole").textContent = sheet.position;
    el("paperDate").textContent = formatTime.format(new Date(sheet.receivedAt));
    if (sheet.bmi) {
      const { value, category, elevated } = sheet.bmi;
      const summary = el("bmiSummary");
      summary.classList.toggle("is-elevated", elevated);
      summary.replaceChildren(node("strong", `BMI ${value}`));
      if (category) summary.append(node("span", category));
      summary.hidden = false;
    }
    if (sheet.hasPhoto) {
      el("applicantPhoto").hidden = false;
      el("photoImage").src = `./api/applications/${id}/photo`;
    }
    for (const section of sheet.sections) {
      const panel = node("section", undefined, "paper-section");
      const rows = node("dl", undefined, "questions");
      for (const row of section.rows) {
        const pair = node("div", undefined, "question");
        pair.append(node("dt", row.question), node("dd", row.answer || "—"));
        rows.append(pair);
      }
      panel.append(node("h3", section.title), rows);
      el("answers").append(panel);
    }
    if (sheet.source === "quick_cv") {
      const panel = node("section", undefined, "paper-section");
      panel.append(node("h3", "Quick CV"), node("p", "ผู้สมัครส่ง CV ผ่านช่องทางแนบไฟล์โดยตรง"));
      el("answers").append(panel);
    }
    el("cvActions").hidden = !sheet.hasCv || !account.canViewCv;
    el("cvStatus").textContent = sheet.hasCv ? (account.canViewCv ? "PDF" : "บัญชีนี้ยังไม่มีสิทธิ์เปิดไฟล์") : "ไม่มีไฟล์แนบ";
    el("detailMessage").hidden = true;
    el("paper").hidden = false;
    if (window.matchMedia("(max-width: 590px)").matches) el("paper").scrollIntoView({ block: "start" });
  } catch (error) {
    if (error.name !== "AbortError") el("detailMessage").querySelector("p").textContent = "เปิดใบสมัครไม่สำเร็จ กรุณาลองใหม่";
  }
}

async function drawCvPage() {
  const document = pdfDocument;
  if (!document || rendering) return;
  const abort = viewerTask;
  const canvas = el("cvCanvas");
  el("cvPageCount").textContent = `${pageNumber} / ${document.numPages}`;
  el("previousCvPage").disabled = el("nextCvPage").disabled = true;
  try {
    const page = await document.getPage(pageNumber);
    if (abort.signal.aborted) return;
    const raw = page.getViewport({ scale: 1 });
    const desiredWidth = Math.min(1250, Math.max(300, el("viewer").clientWidth * 1.5));
    const scale = Math.min(desiredWidth / raw.width, 2200 / raw.height);
    const viewport = page.getViewport({ scale });
    canvas.width = Math.ceil(viewport.width);
    canvas.height = Math.ceil(viewport.height);
    rendering = page.render({ canvas, viewport, annotationMode: 0 });
    await rendering.promise;
    if (abort.signal.aborted) return;
    canvas.hidden = false;
    el("viewerStatus").textContent = "";
  } catch {
    if (!abort.signal.aborted) el("viewerStatus").textContent = "แสดงหน้านี้ไม่สำเร็จ กรุณาดาวน์โหลด PDF";
  } finally {
    if (viewerTask === abort) {
      rendering = null;
      el("previousCvPage").disabled = pageNumber <= 1;
      el("nextCvPage").disabled = pageNumber >= document.numPages;
    }
  }
}

el("openCv").addEventListener("click", async () => {
  const id = selected;
  const controller = new AbortController();
  viewerTask = controller;
  el("viewerStatus").textContent = "กำลังเปิด CV…";
  el("cvCanvas").hidden = el("cvPager").hidden = true;
  el("viewer").showModal();
  try {
    const response = await request(`applications/${id}/cv/open`, { signal: controller.signal });
    if (response.status === 401) return closeWorkspace("กรุณาเข้าสู่ระบบอีกครั้ง");
    if (!response.ok) throw new Error();
    const data = await response.arrayBuffer();
    const pdf = await import("./pdf/pdf.mjs");
    if (controller.signal.aborted) return;
    pdf.GlobalWorkerOptions.workerSrc = new URL("./pdf/pdf.worker.mjs", location.href).href;
    controller.loading = pdf.getDocument({
      data, enableXfa: false, useWasm: false, disableWorkerRendering: true, disableFontFace: true,
      cMapUrl: new URL("./pdf/cmaps/", location.href).href,
      standardFontDataUrl: new URL("./pdf/fonts/", location.href).href,
      maxImageSize: 12000000,
    });
    const document = await controller.loading.promise;
    if (controller.signal.aborted) return;
    pdfDocument = document;
    pageNumber = 1;
    el("cvPager").hidden = document.numPages <= 1;
    await drawCvPage();
  } catch {
    if (!controller.signal.aborted) el("viewerStatus").textContent = "เปิดตัวอย่างไม่สำเร็จ กรุณาดาวน์โหลด PDF";
  }
});

el("previousCvPage").addEventListener("click", () => {
  pageNumber -= 1;
  void drawCvPage();
});
el("nextCvPage").addEventListener("click", () => {
  pageNumber += 1;
  void drawCvPage();
});
el("closeCv").addEventListener("click", () => el("viewer").close());
el("viewer").addEventListener("close", () => {
  viewerTask?.abort();
  rendering?.cancel();
  void viewerTask?.loading?.destroy().catch(() => {});
  viewerTask = pdfDocument = rendering = null;
  el("cvCanvas").width = 0;
});

el("downloadCv").addEventListener("click", async () => {
  const id = selected;
  el("downloadCv").disabled = true;
  try {
    const response = await request(`applications/${id}/cv/download`);
    if (response.status === 401) return closeWorkspace("กรุณาเข้าสู่ระบบอีกครั้ง");
    if (!response.ok) throw new Error();
    const url = URL.createObjectURL(await response.blob());
    const link = node("a");
    link.href = url;
    link.download = `CV-${id}.pdf`;
    link.click();
    setTimeout(() => URL.revokeObjectURL(url), 30000);
  } catch {
    el("cvStatus").textContent = "ดาวน์โหลดไม่สำเร็จ กรุณาลองอีกครั้ง";
  } finally {
    el("downloadCv").disabled = false;
  }
});

try {
  const [response, options] = await Promise.all([request("session"), request("line/options").catch(() => null)]);
  const lineEnabled = options?.ok && (await options.json()).enabled === true;
  el("lineSignIn").hidden = !lineEnabled;
  if (response.ok) openWorkspace(await response.json());
  else {
    const feedback = Object.hasOwn(lineFeedback, lineResult) ? lineFeedback[lineResult] : "";
    closeWorkspace(response.status === 503 ? "ยังไม่เปิดให้ผู้จัดการเข้าสู่ระบบ" : feedback);
    if (lineEnabled && response.status === 401 && lineResult === "auto") void beginLine(false);
  }
} catch {
  closeWorkspace("เชื่อมต่อระบบไม่สำเร็จ กรุณาลองใหม่");
}
