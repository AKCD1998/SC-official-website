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

function applicationSheet(app) {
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
  }
  return { id: app.id, branch: app.branch, source: app.source, position, name: form.fullName || null,
    receivedAt: app.received_at, hasCv: app.has_cv, sections };
}

module.exports = { applicationSheet, positionName };
