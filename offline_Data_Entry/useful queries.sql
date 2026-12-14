-- =====================================================================
--  HayMedics Hospital - useful queries for DB Browser for SQLite
--  100% synthetic teaching data.
--
--  How to use:
--   1. Open DB Browser for SQLite > Open Database Read Only >
--      choose  data\haymedics.db  (inside the HayMedics folder).
--      "Read Only" means you cannot change anything by accident.
--   2. Click the "Execute SQL" tab, paste ONE query, press Ctrl+Enter.
--   3. You can do this while the app is running.
--
--  Tables:  patients (one row per person), visits (one row per visit),
--           diagnoses, facilities, lgas, bmi_bands, blood_groups (lookups),
--           raw_import (the original Excel rows), import_compare,
--           audit_log, users, settings.
--  Views (ready-joined, easiest to use):
--           v_visits        every visit with the patient's details
--           v_latest_visit  each patient's most recent visit
-- =====================================================================


-- ---------- 1. Getting to know the data ----------

-- 1.1 How many patients and visits?
SELECT (SELECT COUNT(*) FROM patients) AS patients,
       (SELECT COUNT(*) FROM visits)   AS visits,
       (SELECT MIN(visit_date) FROM visits) AS first_visit,
       (SELECT MAX(visit_date) FROM visits) AS last_visit;

-- 1.2 The first 20 visits, with names (dates are stored as yyyy-mm-dd so they sort correctly)
SELECT patient_id, full_name, visit_date, diagnosis_name, systolic_bp, diastolic_bp, bmi
FROM v_visits ORDER BY visit_date LIMIT 20;

-- 1.3 One patient's full history (change the ID)
SELECT visit_date, facility_name, weight_kg, height_m, bmi, bmi_category, systolic_bp, diastolic_bp,
       bp_category, fasting_glucose_mmolL, glucose_category, diagnosis_name, visit_type
FROM v_visits WHERE patient_id = 'SY-0078' ORDER BY visit_date;

-- 1.4 Find a patient by part of the name (LIKE ignores letter case; % means "anything")
SELECT patient_id, full_name, sex, date_of_birth, lga FROM patients WHERE full_name LIKE '%selva%';


-- ---------- 2. Counting and grouping ----------

-- 2.1 Visits per diagnosis, biggest first
SELECT diagnosis_name, disease_category, COUNT(*) AS visits
FROM visits GROUP BY diagnosis_code ORDER BY visits DESC;

-- 2.2 Visits per month (substr takes the "yyyy-mm" part of the date)
SELECT substr(visit_date, 1, 7) AS month, COUNT(*) AS visits,
       SUM(visit_type = 'New') AS new, SUM(visit_type = 'Follow-up') AS follow_up
FROM visits GROUP BY month ORDER BY month;

-- 2.3 Patients by sex and age group (age at their latest visit)
SELECT sex, age_group, COUNT(*) AS patients FROM v_latest_visit GROUP BY sex, age_group ORDER BY sex, age_group;

-- 2.4 Visits per LGA
SELECT COALESCE(lga, '(not recorded)') AS lga, COUNT(*) AS visits, COUNT(DISTINCT patient_id) AS patients
FROM v_visits GROUP BY lga ORDER BY visits DESC;


-- ---------- 3. Clinical questions ----------

-- 3.1 BMI categories (WHO bands from the lookup table)
SELECT bmi_category, COUNT(*) AS visits, ROUND(100.0 * COUNT(*) / (SELECT COUNT(*) FROM visits WHERE bmi IS NOT NULL), 1) AS pct
FROM visits WHERE bmi IS NOT NULL GROUP BY bmi_category ORDER BY MIN(bmi);

-- 3.2 BP categories (Normal <130/<85, High-normal, Hypertension >=140 or >=90, Crisis >=180 or >=120)
SELECT bp_category, COUNT(*) AS visits FROM visits WHERE bp_category IS NOT NULL GROUP BY bp_category;

-- 3.3 Hypertension prevalence: patients whose LATEST visit has BP >=140/90 or a hypertension diagnosis
SELECT COUNT(*) AS patients,
       SUM(bp_simple = 'High' OR diagnosis_code = 'HTN') AS hypertensive,
       ROUND(100.0 * SUM(bp_simple = 'High' OR diagnosis_code = 'HTN') / COUNT(*), 1) AS prevalence_pct
FROM v_latest_visit;

-- 3.4 BP control: patients with hypertension (latest visit) whose BP is now below 140/90
SELECT COUNT(*) AS htn_patients, SUM(bp_simple = 'Normal') AS controlled,
       ROUND(100.0 * SUM(bp_simple = 'Normal') / COUNT(*), 1) AS control_rate_pct
FROM v_latest_visit WHERE diagnosis_code = 'HTN' AND bp_simple IS NOT NULL;

-- 3.5 Glucose in the diabetes range (>=7.0 mmol/L) but NOT diagnosed with T2DM
SELECT patient_id, full_name, visit_date, fasting_glucose_mmolL, diagnosis_name
FROM v_visits WHERE fasting_glucose_mmolL >= 7.0 AND diagnosis_code <> 'T2DM' ORDER BY fasting_glucose_mmolL DESC;

-- 3.6 Hypertensive crisis readings (urgent review)
SELECT patient_id, full_name, visit_date, systolic_bp, diastolic_bp, facility_name
FROM v_visits WHERE bp_category = 'Hypertensive crisis' ORDER BY visit_date DESC;

-- 3.7 Smokers vs non-smokers: % with high BP
SELECT smoker, COUNT(*) AS visits, ROUND(100.0 * SUM(bp_simple = 'High') / COUNT(*), 1) AS pct_high_bp
FROM visits WHERE smoker IS NOT NULL AND bp_simple IS NOT NULL GROUP BY smoker;

-- 3.8 Facility comparison
SELECT facility_name, COUNT(*) AS visits,
       ROUND(100.0 * SUM(bp_simple = 'High') / NULLIF(SUM(bp_simple IS NOT NULL), 0), 1) AS pct_high_bp,
       ROUND(100.0 * SUM(bmi >= 30) / NULLIF(SUM(bmi IS NOT NULL), 0), 1) AS pct_obese,
       ROUND(AVG(bmi), 1) AS avg_bmi
FROM visits GROUP BY facility_code ORDER BY visits DESC;

-- 3.9 Patients due for follow-up: latest visit had high BP or diabetes-range glucose, more than 28 days ago
SELECT patient_id, full_name, visit_date AS last_visit, systolic_bp, diastolic_bp, fasting_glucose_mmolL,
       CAST(julianday('now') - julianday(visit_date) AS INTEGER) AS days_since
FROM v_latest_visit
WHERE (bp_category IN ('Hypertension', 'Hypertensive crisis') OR glucose_category = 'Diabetes range')
  AND julianday('now') - julianday(visit_date) > 28
ORDER BY days_since DESC;


-- ---------- 4. Data quality and the Excel import ----------

-- 4.1 What happened to each Excel row
SELECT outcome, COUNT(*) AS rows FROM raw_import GROUP BY outcome ORDER BY rows DESC;

-- 4.2 An original Excel row, exactly as the clerk typed it (json_extract reads one field)
SELECT row_no, json_extract(raw_json, '$.Full_Name') AS typed_name, json_extract(raw_json, '$.Weight_g') AS typed_weight,
       outcome, flags FROM raw_import WHERE row_no = 42;

-- 4.3 Rows rejected as duplicates
SELECT row_no, patient_id, reason FROM raw_import WHERE outcome = 'Rejected' ORDER BY row_no;

-- 4.4 Visits with data-quality notes
SELECT patient_id, full_name, visit_date, dq_flags FROM v_visits WHERE dq_flags <> '[]' ORDER BY patient_id;

-- 4.5 Unknown codes still waiting for a decision
SELECT 'Diagnosis' AS type, diagnosis_code AS code, COUNT(*) AS visits FROM visits WHERE diagnosis_name = 'Unknown code' GROUP BY diagnosis_code
UNION ALL
SELECT 'Facility', facility_code, COUNT(*) FROM visits WHERE facility_name = 'Unknown code' GROUP BY facility_code;

-- 4.6 Where this system and the spreadsheet's Clean_Data (2) disagree, and why
SELECT column_name, explanation, COUNT(*) AS cells FROM import_compare GROUP BY column_name, explanation ORDER BY column_name;

-- 4.7 Completeness: % of visits with every required field and known codes
SELECT source, COUNT(*) AS visits, ROUND(100.0 * SUM(complete) / COUNT(*), 1) AS pct_complete FROM visits GROUP BY source;


-- ---------- 5. Who did what ----------

-- 5.1 Latest 50 changes (create, edit, backup, restore)
SELECT at, user_name, action, entity, entity_id, note FROM audit_log ORDER BY id DESC LIMIT 50;

-- 5.2 Visits entered through the form, per staff member
SELECT entered_by_name, COUNT(*) AS visits, MIN(created_at) AS first, MAX(created_at) AS last
FROM visits WHERE source = 'form' GROUP BY entered_by_name;
