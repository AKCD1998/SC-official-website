const BRANCH = "005";
const PDF_LIMIT = 10 * 1024 * 1024;
const PHOTO_LIMIT = 5 * 1024 * 1024;
const POSITIONS = {
  sales: "พนักงานขายหน้าร้าน",
  marketing: "พนักงานการตลาดออนไลน์ (Online Marketing Officer)",
  "pharm-full": "เภสัชกรฟูลไทม์",
  "pharm-part": "เภสัชกรพาร์ทไทม์",
};
const MANAGED_POSITIONS = ["sales", "pharm-full", "pharm-part"];
const PHARMACIST = "เภสัชกร";
const PDF_PREFIX = Buffer.from("%PDF-");
const PDF_END = Buffer.from("%%EOF");
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const EMAIL = /^[^@\s<>,;]+@[^@\s<>,;]+\.[^@\s<>,;]+$/;
const LINE_ID = /^[UC][0-9a-f]{32}$/i;
const REFERRALS = ["Facebook page", "Line official account", "Pharm-job.com", "LinkedIn", "อื่นๆ"];

class InputError extends Error {
  constructor(message, status = 400) {
    super(message);
    this.status = status;
  }
}

function validateFile(file, required) {
  if (!file && !required) return null;
  if (!file) throw new InputError("Missing PDF");
  if (file.size > PDF_LIMIT) throw new InputError("PDF exceeds 10 MB", 413);
  if (file.mimetype !== "application/pdf" || !/\.pdf$/i.test(file.originalname) ||
      !file.buffer.subarray(0, PDF_PREFIX.length).equals(PDF_PREFIX) ||
      !file.buffer.subarray(-1024).includes(PDF_END)) {
    throw new InputError("CV must be a PDF");
  }
  // Use a neutral name when serving and mailing untrusted uploads.
  return { name: "CV.pdf", bytes: file.buffer };
}

function parseForm(body) {
  if (Object.keys(body).some((key) => key !== "payload") || typeof body.payload !== "string") {
    throw new InputError("Invalid multipart fields");
  }
  let raw;
  try {
    raw = JSON.parse(body.payload);
  } catch {
    throw new InputError("Invalid payload JSON");
  }
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new InputError("Invalid payload");
  const form = {};
  function field(name, { required = true, allowed, pattern, limit = 300 } = {}) {
    const value = raw[name] ?? "";
    if (typeof value !== "string") throw new InputError(`Invalid field: ${name}`);
    const clean = value.trim();
    if (clean.length > limit || (required && !clean) ||
        (clean && ((allowed && !allowed.includes(clean)) || (pattern && !pattern.test(clean))))) {
      throw new InputError(`Invalid field: ${name}`);
    }
    if (clean) form[name] = clean;
    return clean;
  }
  if (raw.branch !== BRANCH ||
      ["salesBranchPreference", "pharmacistBranchPreference"].some(
        (name) => Object.hasOwn(raw, name) && raw[name] !== "" && raw[name] !== BRANCH,
      )) throw new InputError("Branch must be 005");

  field("email", { pattern: EMAIL, limit: 254 });
  field("fullName");
  field("nickName", { required: false });
  field("sex", { allowed: ["ชาย", "หญิง", "LGBTQ+"] });
  field("age", { pattern: /^\d{1,3}$/ });
  field("phone");
  if (!/^0\d{9}$/.test(form.phone.replace(/[^\d]/g, "")) || /[^\d ()-]/.test(form.phone)) {
    throw new InputError("Invalid field: phone");
  }
  field("lineId", { required: false });
  field("workExperience", { required: false, limit: 1200 });
  for (const name of ["heightCm", "weightKg"]) {
    const value = field(name, { required: false, pattern: /^\d{1,3}(?:\.\d{1,2})?$/, limit: 6 });
    if (value && Number(value) <= 0) throw new InputError(`Invalid field: ${name}`);
  }
  field("educationLevel", { allowed: ["อนุบาล", "ประถม 1-6", "มัธยมต้น (ม.1-3)",
    "มัธยมปลาย (ม.4-6)", "ปวช. (เทียบเท่า ม.ปลาย)", "ปวส. (เทียบเท่า อนุปริญญา)",
    "ปริญญาตรี", "ปริญญาโท", "ปริญญาเอก", "การศึกษานอกระบบ (กศน.)",
    "การศึกษาตามอัธยาศัย", "อื่นๆโปรดระบุ"] });
  if (form.educationLevel === "อื่นๆโปรดระบุ") field("educationLevelOther", { required: false });
  field("instituteName");
  field("major");
  field("positionApplied", { allowed: [POSITIONS.sales, POSITIONS.marketing, PHARMACIST] });
  let group;
  let position;
  if (form.positionApplied === PHARMACIST) {
    group = "Pharmacist";
    field("pharmacistType", { allowed: [POSITIONS["pharm-full"], POSITIONS["pharm-part"]] });
    position = form.pharmacistType === POSITIONS["pharm-full"] ? "pharm-full" : "pharm-part";
    field("pharmacistBranchPreference", { allowed: [BRANCH] });
    field("licenseNumber");
    field("pharmacySchool");
    if (form.pharmacySchool === "อื่นๆ") field("pharmacySchoolOther", { required: false });
  } else if (form.positionApplied === POSITIONS.sales) {
    group = "Sales";
    position = "sales";
    if (form.sex !== "หญิง") throw new InputError("Position restriction");
    // This radio was optional in the original form. A blank means the only branch, 005.
    field("salesBranchPreference", { required: false, allowed: [BRANCH] });
    field("salesQualificationConsent", { allowed: ["รับทราบและยินยอม"] });
  } else {
    group = "Marketing";
    position = "marketing";
  }
  const date = field(`availableStartDate${group}`, { pattern: /^\d{4}-\d{2}-\d{2}$/ });
  const parsedDate = new Date(date);
  if (Number.isNaN(parsedDate.getTime()) || parsedDate.toISOString().slice(0, 10) !== date) {
    throw new InputError("Invalid start date");
  }
  const referral = field(`referralSource${group}`, { allowed: REFERRALS });
  if (referral === "อื่นๆ") field(`referralOther${group}`);
  if (Object.keys(raw).some((key) => !Object.hasOwn(form, key) &&
      key !== "branch" && raw[key] !== "")) throw new InputError("Unexpected form fields");
  return { source: "form", position, form };
}

function parseQuick(body) {
  if (body.branch !== BRANCH) throw new InputError("Branch must be 005");
  if (Object.keys(body).some((key) => key !== "branch")) throw new InputError("Unexpected CV fields");
  return { source: "quick_cv", position: "quick_cv", form: {} };
}

module.exports = { BRANCH, PDF_LIMIT, PHOTO_LIMIT, POSITIONS, MANAGED_POSITIONS, PHARMACIST, UUID, EMAIL, LINE_ID, InputError,
  validateFile, parseForm, parseQuick };
