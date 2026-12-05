// backend/models/reportCardModel.js
const db = require("../config/db");

const ReportCardModel = {
  getCurrentAcademicYear: () => {
    const currentMonth = new Date().getMonth();
    const currentYear = new Date().getFullYear();
    return currentMonth >= 8
      ? `${currentYear}-${currentYear + 1}`
      : `${currentYear - 1}-${currentYear}`;
  },

  // ═══════════════════════════════════════════════════════════════════
  // ACADEMIC CALENDAR — atomic, race-condition-safe
  // ═══════════════════════════════════════════════════════════════════
  generateAcademicCalendar: async (academicYear, schoolId) => {
    try {
      const [startYear, endYear] = academicYear.split('-').map(Number);

      const termDates = {
        '1': { start_date: new Date(startYear, 8, 2), end_date: new Date(startYear, 11, 20) },
        '2': { start_date: new Date(endYear, 0, 6), end_date: new Date(endYear, 3, 4) },
        '3': { start_date: new Date(endYear, 3, 14), end_date: new Date(endYear, 6, 25) },
      };

      for (const [term, dates] of Object.entries(termDates)) {
        // ✅ Single atomic INSERT — no SELECT check, no race condition
        await db.tenantQuery(
          `INSERT INTO academic_calendar
             (academic_year, term, start_date, end_date, school_id)
           VALUES ($1, $2, $3, $4, $5)
           ON CONFLICT (school_id, academic_year, term) DO NOTHING`,
          [academicYear, term, dates.start_date, dates.end_date, schoolId],
          schoolId
        );
      }
      return true;
    } catch (error) {
      console.error('Error generating academic calendar:', error);
      return false;
    }
  },

  // ═══════════════════════════════════════════════════════════════════
  // CLASSES
  // ═══════════════════════════════════════════════════════════════════
  getClasses: async (schoolId) => {
    const { rows } = await db.tenantQuery(
      `SELECT DISTINCT class_name FROM classes WHERE school_id = $1 ORDER BY class_name`,
      [schoolId],
      schoolId
    );
    return rows.map((r) => r.class_name);
  },

  // ═══════════════════════════════════════════════════════════════════
  // TERMS — reads only, only generates if truly empty
  // ═══════════════════════════════════════════════════════════════════
  getTerms: async (schoolId) => {
    try {
      const currentAcademicYear = ReportCardModel.getCurrentAcademicYear();

      // First read
      const { rows } = await db.tenantQuery(
        `SELECT DISTINCT term FROM academic_calendar
         WHERE academic_year = $1 AND school_id = $2 ORDER BY term`,
        [currentAcademicYear, schoolId],
        schoolId
      );
      let terms = rows.map((r) => r.term.toString());

      // If nothing, try to seed the calendar ONCE
      if (terms.length === 0) {
        await ReportCardModel.generateAcademicCalendar(currentAcademicYear, schoolId);
        const { rows: newRows } = await db.tenantQuery(
          `SELECT DISTINCT term FROM academic_calendar
           WHERE academic_year = $1 AND school_id = $2 ORDER BY term`,
          [currentAcademicYear, schoolId],
          schoolId
        );
        terms = newRows.map((r) => r.term.toString());
      }

      // Fallback — never let this endpoint fail
      if (terms.length === 0) terms = ['1', '2', '3'];
      return terms;
    } catch (err) {
      console.error('Error fetching terms:', err);
      return ['1', '2', '3'];
    }
  },

  // ═══════════════════════════════════════════════════════════════════
  // ACADEMIC YEARS
  // ═══════════════════════════════════════════════════════════════════
  getAcademicYears: async (schoolId) => {
    try {
      const { rows } = await db.tenantQuery(
        `SELECT DISTINCT academic_year FROM academic_calendar
         WHERE school_id = $1 ORDER BY academic_year DESC`,
        [schoolId],
        schoolId
      );
      let years = rows.map((r) => r.academic_year);
      const current = ReportCardModel.getCurrentAcademicYear();
      if (!years.includes(current)) years.unshift(current);
      return years;
    } catch (error) {
      console.error('Error fetching academic years:', error);
      return [ReportCardModel.getCurrentAcademicYear()];
    }
  },

  // ═══════════════════════════════════════════════════════════════════
  // STUDENT DETAILS
  // ═══════════════════════════════════════════════════════════════════
  getStudentDetails: async (studentId, schoolId) => {
    const { rows } = await db.tenantQuery(
      `SELECT s.id, s.name AS full_name, s.date_of_birth, s.sex AS gender,
              c.class_name, s.specialty_id, sp.name AS specialty_name, f.name AS faculty_name
       FROM students s
       LEFT JOIN classes c ON s.class_id = c.id
       LEFT JOIN specialties sp ON s.specialty_id = sp.id
       LEFT JOIN faculties f ON sp.faculty_id = f.id
       WHERE s.id = $1 AND s.school_id = $2`,
      [studentId, schoolId],
      schoolId
    );
    return rows[0] || null;
  },

  // ═══════════════════════════════════════════════════════════════════
  // SUBJECTS
  // ═══════════════════════════════════════════════════════════════════
  getSubjectsBySpecialty: async (specialtyId, schoolId) => {
    const { rows } = await db.tenantQuery(
      `SELECT DISTINCT sub.id, sub.name, sub.coefficient
       FROM subjects sub
       JOIN subject_classes sc ON sub.id = sc.subject_id AND sc.school_id = $2
       JOIN classes c ON sc.class_name = c.class_name AND c.school_id = $2
       JOIN students st ON c.id = st.class_id AND st.school_id = $2
       WHERE st.specialty_id = $1
       ORDER BY sub.name`,
      [specialtyId, schoolId],
      schoolId
    );
    return rows;
  },

  getSubjectsByClassName: async (className, schoolId) => {
    const { rows } = await db.tenantQuery(
      `SELECT DISTINCT sub.id, sub.name, sub.coefficient
       FROM subjects sub
       JOIN subject_classes sc ON sub.id = sc.subject_id
       WHERE sc.class_name = $1 AND sc.school_id = $2
       ORDER BY sub.name`,
      [className, schoolId],
      schoolId
    );
    return rows;
  },

  // ═══════════════════════════════════════════════════════════════════
  // MARKS
  // ═══════════════════════════════════════════════════════════════════
  getAllStudentMarksForClass: async (className, schoolId) => {
    const { rows } = await db.tenantQuery(
      `SELECT m.student_id, s.name AS student_full_name, m.subject_id,
              subj.name AS subject_name, subj.coefficient,
              m.evaluation_type, m.score, m.submission_date
       FROM marks m
       JOIN students s ON m.student_id = s.id
       JOIN subjects subj ON m.subject_id = subj.id
       JOIN classes c ON s.class_id = c.id
       WHERE c.class_name = $1 AND s.school_id = $2`,
      [className, schoolId],
      schoolId
    );
    return rows;
  },

  getAllStudentMarksForClassAndTerm: async (classId, term, academicYear, schoolId) => {
    const termEvals = ReportCardModel._getEvaluationTypesForTerm(term);
    const { rows } = await db.tenantQuery(
      `SELECT m.student_id, m.subject_id, m.evaluation_type, m.score, m.submission_date,
              s.name AS student_full_name, subj.name AS subject_name, subj.coefficient
       FROM marks m
       JOIN students s ON m.student_id = s.id
       JOIN subjects subj ON m.subject_id = subj.id
       JOIN classes c ON s.class_id = c.id
       WHERE c.id = $1 AND s.school_id = $2
         AND m.evaluation_type = ANY($3::text[])`,
      [classId, schoolId, termEvals],
      schoolId
    );
    return rows;
  },

  getAllSubjectsForClass: async (classId, specialtyId, schoolId) => {
    const { rows } = await db.tenantQuery(
      `SELECT DISTINCT sub.id, sub.name, sub.coefficient
       FROM subjects sub
       JOIN subject_classes sc ON sub.id = sc.subject_id
       JOIN classes c ON sc.class_name = c.class_name
       WHERE c.id = $1 AND sc.school_id = $2
         AND (sub.for_all = true OR sub.id IN (
           SELECT subject_id FROM subject_specialties
           WHERE specialty_id = $3 AND school_id = $2
         ))
       ORDER BY sub.name`,
      [classId, schoolId, specialtyId],
      schoolId
    );
    return rows;
  },

  _getEvaluationTypesForTerm: (term) => {
    const map = {
      '1st Term': ['1st Evaluation', '2nd Evaluation'],
      '2nd Term': ['3rd Evaluation', '4th Evaluation'],
      '3rd Term': ['5th Evaluation', '6th Evaluation'],
      'Term 1': ['1st Evaluation', '2nd Evaluation'],
      'Term 2': ['3rd Evaluation', '4th Evaluation'],
      'Term 3': ['5th Evaluation', '6th Evaluation'],
    };
    return map[term] || [
      '1st Evaluation', '2nd Evaluation', '3rd Evaluation',
      '4th Evaluation', '5th Evaluation', '6th Evaluation',
    ];
  },

  // ═══════════════════════════════════════════════════════════════════
  // TERM DATES
  // ═══════════════════════════════════════════════════════════════════
  getTermDates: async (academicYear, term, schoolId) => {
    try {
      const { rows } = await db.tenantQuery(
        `SELECT start_date, end_date FROM academic_calendar
         WHERE academic_year = $1 AND term = $2 AND school_id = $3`,
        [academicYear, term, schoolId],
        schoolId
      );
      if (rows.length > 0) return rows[0];

      // Seed and try once more
      await ReportCardModel.generateAcademicCalendar(academicYear, schoolId);
      const { rows: newRows } = await db.tenantQuery(
        `SELECT start_date, end_date FROM academic_calendar
         WHERE academic_year = $1 AND term = $2 AND school_id = $3`,
        [academicYear, term, schoolId],
        schoolId
      );
      return newRows[0] || null;
    } catch (err) {
      console.error('Error fetching term dates:', err);
      return null;
    }
  },

  // ═══════════════════════════════════════════════════════════════════
  // STUDENTS BY CLASS
  // ═══════════════════════════════════════════════════════════════════
  getStudentsByClass: async (className, schoolId) => {
    const { rows } = await db.tenantQuery(
      `SELECT s.id, s.name
       FROM students s
       JOIN classes c ON s.class_id = c.id
       WHERE c.class_name = $1 AND s.school_id = $2
       ORDER BY s.name`,
      [className, schoolId],
      schoolId
    );
    return rows;
  },

  getClassId: async (className, schoolId) => {
    const { rows } = await db.tenantQuery(
      `SELECT id FROM classes WHERE class_name = $1 AND school_id = $2`,
      [className, schoolId],
      schoolId
    );
    return rows.length > 0 ? rows[0].id : null;
  },

  // ═══════════════════════════════════════════════════════════════════
  // CLASS AVERAGES
  // ═══════════════════════════════════════════════════════════════════
  getClassAverages: async (className, evaluationTypes, schoolId) => {
    const [eval1, eval2] = evaluationTypes;

    const { rows } = await db.tenantQuery(
      `WITH subject_averages AS (
         SELECT
           st.id AS student_id,
           s.id AS subject_id,
           s.coefficient,
           CASE
             WHEN COALESCE(m1.is_exempt, false) = true
              AND COALESCE(m2.is_exempt, false) = true
             THEN NULL
             ELSE (
               COALESCE(m1.score, 0) +
               COALESCE(m2.score, 0)
             )::numeric /
             NULLIF(
               (CASE WHEN m1.score IS NOT NULL THEN 1 ELSE 0 END) +
               (CASE WHEN m2.score IS NOT NULL THEN 1 ELSE 0 END),
               0
             )
           END AS subject_average
         FROM students st
         JOIN classes c ON c.id = st.class_id
         JOIN subject_classes sc
           ON sc.class_name = c.class_name
          AND sc.school_id = st.school_id
         JOIN subjects s
           ON s.id = sc.subject_id
         LEFT JOIN marks m1
           ON m1.student_id = st.id
          AND m1.subject_id = s.id
          AND m1.evaluation_type = $2
          AND m1.school_id = st.school_id
         LEFT JOIN marks m2
           ON m2.student_id = st.id
          AND m2.subject_id = s.id
          AND m2.evaluation_type = $3
          AND m2.school_id = st.school_id
         WHERE c.class_name = $1
           AND st.school_id = $4
       )
       SELECT
         student_id,
         SUM(subject_average * coefficient) /
         NULLIF(SUM(coefficient), 0) AS average
       FROM subject_averages
       WHERE subject_average IS NOT NULL
       GROUP BY student_id`,
      [className, eval1, eval2, schoolId],
      schoolId
    );

    return rows.map((r) => ({
      studentId: r.student_id,
      average: r.average === null ? null : Number(r.average),
    }));
  },

  // ═══════════════════════════════════════════════════════════════════
  // ATTENDANCE STATS
  // ═══════════════════════════════════════════════════════════════════
  getAttendanceStatsForStudent: async (studentId, academicYear, term, schoolId) => {
    try {
      const termDates = await ReportCardModel.getTermDates(academicYear, term, schoolId);
      if (!termDates) return { present: 0, absent: 0, percentage: 0 };

      const { rows } = await db.tenantQuery(
        `SELECT
            COUNT(*) FILTER (WHERE status = 'Present') AS present,
            COUNT(*) FILTER (WHERE status = 'Absent') AS absent,
            COUNT(*) AS total
         FROM student_attendances
         WHERE student_id = $1
           AND attendance_date BETWEEN $2 AND $3
           AND is_deleted = false`,
        [studentId, termDates.start_date, termDates.end_date],
        schoolId
      );
      const row = rows[0];
      const present = parseInt(row.present) || 0;
      const absent = parseInt(row.absent) || 0;
      const total = parseInt(row.total) || 0;
      const percentage = total > 0 ? ((present / total) * 100).toFixed(1) : 0;
      return { present, absent, percentage };
    } catch (err) {
      console.error('Error fetching attendance stats:', err);
      return { present: 0, absent: 0, percentage: 0 };
    }
  },

  // ═══════════════════════════════════════════════════════════════════
  // ANNUAL AVERAGES
  // ═══════════════════════════════════════════════════════════════════
  getAnnualClassAverages: async (className, schoolId) => {
    const { rows } = await db.tenantQuery(
      `WITH subject_terms AS (
         SELECT
           st.id AS student_id,
           s.id AS subject_id,
           s.coefficient,

           CASE
             WHEN COALESCE(m1.is_exempt, false)
              AND COALESCE(m2.is_exempt, false)
             THEN NULL
             ELSE (
               COALESCE(m1.score, 0) +
               COALESCE(m2.score, 0)
             )::numeric /
             NULLIF(
               (CASE WHEN m1.score IS NOT NULL THEN 1 ELSE 0 END) +
               (CASE WHEN m2.score IS NOT NULL THEN 1 ELSE 0 END),
               0
             )
           END AS term1_avg,

           CASE
             WHEN COALESCE(m3.is_exempt, false)
              AND COALESCE(m4.is_exempt, false)
             THEN NULL
             ELSE (
               COALESCE(m3.score, 0) +
               COALESCE(m4.score, 0)
             )::numeric /
             NULLIF(
               (CASE WHEN m3.score IS NOT NULL THEN 1 ELSE 0 END) +
               (CASE WHEN m4.score IS NOT NULL THEN 1 ELSE 0 END),
               0
             )
           END AS term2_avg,

           CASE
             WHEN COALESCE(m5.is_exempt, false)
              AND COALESCE(m6.is_exempt, false)
             THEN NULL
             ELSE (
               COALESCE(m5.score, 0) +
               COALESCE(m6.score, 0)
             )::numeric /
             NULLIF(
               (CASE WHEN m5.score IS NOT NULL THEN 1 ELSE 0 END) +
               (CASE WHEN m6.score IS NOT NULL THEN 1 ELSE 0 END),
               0
             )
           END AS term3_avg

         FROM students st
         JOIN classes c ON c.id = st.class_id
         JOIN subject_classes sc
           ON sc.class_name = c.class_name
          AND sc.school_id = st.school_id
         JOIN subjects s ON s.id = sc.subject_id

         LEFT JOIN marks m1
           ON m1.student_id = st.id AND m1.subject_id = s.id
          AND m1.evaluation_type = '1st Evaluation'
          AND m1.school_id = st.school_id
         LEFT JOIN marks m2
           ON m2.student_id = st.id AND m2.subject_id = s.id
          AND m2.evaluation_type = '2nd Evaluation'
          AND m2.school_id = st.school_id

         LEFT JOIN marks m3
           ON m3.student_id = st.id AND m3.subject_id = s.id
          AND m3.evaluation_type = '3rd Evaluation'
          AND m3.school_id = st.school_id
         LEFT JOIN marks m4
           ON m4.student_id = st.id AND m4.subject_id = s.id
          AND m4.evaluation_type = '4th Evaluation'
          AND m4.school_id = st.school_id

         LEFT JOIN marks m5
           ON m5.student_id = st.id AND m5.subject_id = s.id
          AND m5.evaluation_type = '5th Evaluation'
          AND m5.school_id = st.school_id
         LEFT JOIN marks m6
           ON m6.student_id = st.id AND m6.subject_id = s.id
          AND m6.evaluation_type = '6th Evaluation'
          AND m6.school_id = st.school_id

         WHERE c.class_name = $1
           AND st.school_id = $2
       ),
       subject_annual AS (
         SELECT
           student_id,
           subject_id,
           coefficient,
           (
             COALESCE(term1_avg, 0) +
             COALESCE(term2_avg, 0) +
             COALESCE(term3_avg, 0)
           ) /
           NULLIF(
             (CASE WHEN term1_avg IS NOT NULL THEN 1 ELSE 0 END) +
             (CASE WHEN term2_avg IS NOT NULL THEN 1 ELSE 0 END) +
             (CASE WHEN term3_avg IS NOT NULL THEN 1 ELSE 0 END),
             0
           ) AS annual_average
         FROM subject_terms
       )
       SELECT
         student_id,
         SUM(annual_average * coefficient) /
         NULLIF(SUM(coefficient), 0) AS annual_avg
       FROM subject_annual
       WHERE annual_average IS NOT NULL
       GROUP BY student_id`,
      [className, schoolId],
      schoolId
    );

    return rows.map((r) => ({
      studentId: r.student_id,
      annualAvg: r.annual_avg === null ? null : Number(r.annual_avg),
    }));
  },
};

module.exports = ReportCardModel;