# HayMedics Hospital: offline patient data entry and analytics

A complete, offline patient register for a **fictional** hospital, built to teach healthcare professionals how to replace manual data cleaning with **clean data capture at the source**.

> **100% synthetic teaching data.** Every name, Patient ID, district (LGA) and facility is invented. No real patient or place.

## What it does
- **Mistake-proof input form**: patient search first (by name or ID, tolerant of spelling mistakes), units written inside the boxes, hard limits that block impossible values, soft warnings that need a "Confirm value" click, and duplicate-patient and same-day-visit checks.
- **Everything computed live and stored**: Patient ID (SY-0000), full name, age at visit and age group, BMI and WHO category, BP category (4 levels plus Normal/High), WHO glucose category, diagnosis and facility names, New/Follow-up, and clinical flags.
- **Imports the messy Excel history on first run** using the *same rules* as the form (`rules.js`), keeps every original row untouched, flags rather than guesses, and writes an Excel **Import Report** comparing the result with the spreadsheet's own cleaned sheet.
- **Live dashboard**: KPI cards, patient flow, BP-control gauge, BMI donut, facility performance, follow-up reminders, activity timeline, forecast, diagnoses by sex and age, LGA tiles, smoking vs BP. Every chart can be clicked to see the records, and every table exports to Excel or CSV.
- **Reports**: monthly summary, facility report, disease burden, data-quality report.
- **Roles** (Admin, Data Manager, Data Entry Clerk, Clinician/Viewer) checked on the server; hashed passwords; audit log of every change.
- **Backups**: compressed, every 30 minutes and at start-up; download and restore from the app.

## Stack
Node.js with its built-in `node:sqlite` (WAL mode, synchronous=FULL, one transaction per save), plain HTTP server, React and Chart.js bundled locally, so **no internet is needed**. Works on one laptop, and phones on the same Wi-Fi open it in a browser.

## Run it
1. Install Node.js 22.16 or newer (LTS) from nodejs.org.
2. Download this repository (green **Code** button > **Download ZIP**, then unzip) or
   `git clone https://github.com/HayMedics/Offline-patient-data-entry-and-analytics.git`
3. Windows: double-click `START.bat`. Other systems: `npm start`.
4. Open http://localhost:8090. The first run imports the Excel history and prints the starting sign-ins (also in `READ-ME-FIRST.txt`). Change those passwords in **Users** before real use.

Full guide: [`READ-ME-FIRST.txt`](READ-ME-FIRST.txt). SQL practice for DB Browser for SQLite: [`useful queries.sql`](useful%20queries.sql).

## Project layout
| Path | What it is |
|---|---|
| `rules.js` | All cleaning, validation and calculation rules, shared by the browser and the server |
| `importer.js` | First-run import of the Excel history and the Import Report |
| `api.js` | Every server action, with the roles allowed to use it |
| `db.js` | Tables, views, passwords, sessions, backups |
| `search.js` | Patient search (ID, name, spelling mistakes) |
| `xlsx.js` | Small Excel writer (no extra packages) |
| `server.js`, `setup.js` | Web server and first run |
| `src/` | The screens in readable React (JSX); `tools/build.sh` builds `public/app.js` |
| `public/` | What the browser loads, including `vendor/` libraries |
| `seed/` | The teaching Excel file and the same data as JSON |
| `reports/` | Import Report.xlsx |
| `test/` | `test_all.js` (116 checks) and `ui_entry.py` (35 browser checks) |

## Tests
```
npm test                    # 116 checks: import, rules, validation, roles, dashboard vs SQL, search, backup, 10,000-patient speed
python3 test/ui_entry.py    # 35 browser checks of the input form (needs Playwright and the app running)
```

## Licence
Code: [MIT](LICENSE), © 2026 HayMedics Academy. Bundled libraries in `public/vendor` keep their own licences (React and Chart.js: MIT; Font Awesome Free: CC BY 4.0 / SIL OFL 1.1 / MIT; Poppins: SIL OFL 1.1).

Built by HayMedics Academy for teaching AI-powered software development to healthcare professionals.
