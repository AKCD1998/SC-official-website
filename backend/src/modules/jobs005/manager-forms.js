const { BRANCH, POSITIONS } = require("./validation");

const common = [
  ["ชื่อ-นามสกุล", "fullName"], ["ชื่อเล่น", "nickName"], ["เพศ", "sex"], ["อายุ", "age"],
  ["เบอร์โทร", "phone"], ["อีเมล", "email"], ["LINE ID", "lineId"],
];
const education = [
  ["ระดับการศึกษา", "educationLevel"], ["ระบุระดับการศึกษา", "educationLevelOther", true],
  ["ชื่อสถาบัน", "instituteName"], ["สาขาวิชา", "major"],
];
const sales = [
  ["สาขาที่ต้องการสมัคร", "salesBranchPreference"],
  ["รับทราบและยินยอมตามคุณสมบัติพนักงานขายหน้าร้าน", "salesQualificationConsent"],
];
const pharmacist = [
  ["ประเภทเภสัชกร", "pharmacistType"], ["สาขาที่ต้องการสมัคร", "pharmacistBranchPreference"],
  ["เลขใบประกอบวิชาชีพ (หลัง ภ.)", "licenseNumber"], ["สถาบันที่จบเภสัชศาสตร์", "pharmacySchool"],
  ["ระบุสถาบัน", "pharmacySchoolOther", true],
];

function positionName(position) {
  return POSITIONS[position] || (position === "quick_cv" ? "เภสัชกร · Quick CV" : position);
}

function calculateBmi(form) {
  const height = Number(form.heightCm);
  const weight = Number(form.weightKg);
  if (!Number.isFinite(height) || !Number.isFinite(weight) || height <= 0 || weight <= 0) return null;
  const value = (weight / (height / 100) ** 2).toFixed(2);
  const adult = Number(form.age) >= 20;
  const elevated = adult && Number(value) >= 23;
  const category = elevated ? (Number(value) >= 25 ? "ช่วงอ้วนตามเกณฑ์ BMI" : "ช่วงน้ำหนักเกินตามเกณฑ์ BMI") : "";
  return { value, category, elevated };
}

function applicationSheet(app, canViewPrivate) {
  const position = positionName(app.position);
  const form = { ...app.form };
  const sections = [];
  if (app.source === "form") {
    const role = app.position === "sales" ? "Sales" : app.position === "marketing" ? "Marketing" : "Pharmacist";
    if (role === "Sales") form.salesBranchPreference ||= BRANCH;
    const rows = (questions) => questions
      .filter(([, key, optionalDetail]) => !optionalDetail || Boolean(form[key]))
      .map(([question, key]) => ({ question, answer: form[key] || null }));
    const conditions = role === "Sales" ? sales : role === "Pharmacist" ? pharmacist : [];
    sections.push(
      { title: "ข้อมูลผู้สมัคร", rows: rows(common) },
      { title: "การศึกษา", rows: rows(education) },
      { title: "ตำแหน่งและความพร้อม", rows: [
        { question: "ตำแหน่งที่ต้องการสมัคร", answer: position },
        ...rows([
          ...conditions, ["วันที่เริ่มงานได้", `availableStartDate${role}`],
          ["ช่องทางที่รู้จักเรา", `referralSource${role}`], ["ระบุช่องทางอื่น", `referralOther${role}`, true],
        ]),
      ] },
    );
    if (form.workExperience) {
      sections.splice(2, 0, { title: "ประสบการณ์ทำงาน", rows: rows([["ช่วงปีและสถานที่ทำงาน", "workExperience"]]) });
    }
    if (canViewPrivate && (form.heightCm || form.weightKg)) {
      sections.push({ title: "ส่วนสูงและน้ำหนัก", rows: [
        { question: "ส่วนสูง", answer: form.heightCm ? `${form.heightCm} ซม.` : null },
        { question: "น้ำหนัก", answer: form.weightKg ? `${form.weightKg} กก.` : null },
      ] });
    }
  }
  return { id: app.id, branch: app.branch, source: app.source, position, name: form.fullName || null,
    receivedAt: app.received_at, hasCv: app.has_cv, hasPhoto: Boolean(canViewPrivate && app.has_photo),
    bmi: canViewPrivate ? calculateBmi(form) : null, sections };
}

module.exports = { applicationSheet, positionName };
