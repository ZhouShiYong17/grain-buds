# 小满 · Grain Buds

Grain Buds is a Windows desktop application for reconciling personal bank and credit card statements. It runs a local web server and opens in your browser. Import statements, review uncertain classifications and track spending, investments and net worth. The interface supports English and Chinese.

**Why Grain Buds?** The name comes from 小满 (Xiǎomǎn), the Chinese solar term when grains begin to fill. We chose it because financial well-being grows much the same way, one small habit at a time.

## Install on Windows

1. Install [Node.js](https://nodejs.org/) (22.12 or later in the 22.x line, or a newer supported LTS) with npm, and [uv](https://docs.astral.sh/uv/getting-started/installation/) for Python. Open a new PowerShell window and check `node --version`, `npm.cmd --version` and `uv --version`.
2. Download the repository using **Code → Download ZIP** and extract it, or clone it using Git. Choose a writable local folder where you want to keep the application and its data.
3. Double-click **Repair Finance Manager.bat** for the first installation. It downloads Python 3.12 and locked Python dependencies, installs frontend dependencies, builds the interface and launches the application. Internet access is required for setup.
4. For subsequent launches, double-click **Start Finance Manager.bat**. The launcher opens the correct local URL in your default browser. The usual address is `http://127.0.0.1:8765/`.
5. Use **Stop Finance Manager.bat** when finished. Closing the browser tab leaves the local service running.

## Try a fictional ledger first

Select demo mode on the welcome screen to explore a populated ledger. Change the month on the overview, open a spending category and follow it to individual transactions. Exit demo mode before adding personal statements. To try the actual import process with generated files, run this command from the project root after installation:

```powershell
.\backend\.venv\Scripts\python.exe backend/scripts/make_samples.py
```

Open the generated `samples/README.md` for file descriptions and test PDF passwords. The generator produces fictional statements, including scanned pages, password-protected PDFs, spreadsheets and examples with deliberate discrepancies.

## Import and reconcile a statement

1. Open **Statement Import**. Drop in a PDF, spreadsheet, CSV or supported statement image. Multiple files can be imported together. Keep each source statement available for comparison.
2. Enter a protected PDF's password in the local prompt. PDF passwords are held in memory. For a spreadsheet, check the date, description, debit, credit and currency columns when the app requests a mapping.
3. Check the detected institution, product, currency, account suffix and statement period. One bank PDF may describe several accounts. A repeated file can be flagged as a duplicate.
4. Open **Import History** and compare the opening balance, deposits, withdrawals and closing balance with the source. For a deposit account, opening balance plus credits minus debits should equal closing balance. Missing balances and unfamiliar layouts can limit what the application can verify.
5. Open **Review Center** for uncertain categories, transfer matches, duplicate candidates or reconciliation differences. Check the original transaction before accepting a suggestion. An empty review queue and a reconciled statement answer different questions.

PDFs are read locally using PyMuPDF. Pages with too little text can be rendered for RapidOCR. The parser uses column positions and bank-specific layouts to reconstruct transactions. DBS and OCBC layouts receive specific handling. Recognition of a bank name does not guarantee support for every product or statement layout.

## Categorize and correct transactions

Search **Transactions** by merchant or description and filter by account or period. Open a transaction for its source, category, purpose and related records. When correcting a classification, use the single-transaction scope for one-off purchases. Review the affected matches before applying a correction to historical transactions or creating a rule for future imports.

The matcher looks for both sides of transfers between your accounts and credit card repayments. For a received-and-forwarded PayNow payment, the importer can recognize a unique same-day equal payment or two receipts from one payer forwarded in full within two days in the same new statement section. Ambiguous cases need review. Confirm wallet top-ups, refunds and reimbursements against your own records, especially where a second account or original purchase has not been imported.

## Read the dashboard and reports

- **Overview and spending.** Select a month and inspect account filters and statement coverage. Net savings is recognized income less recognized spending. Money moving into and out of accounts can include transfers and other movements, so net cash flow can differ from savings.
- **Cards.** Check the statement date, due date, repayments and remaining amount. A later statement may be needed to verify payment. A credit card purchase and the payment of its bill represent different events.
- **Investments and net worth.** Purchases and sales record cash movement. Quantities, valuations and cost basis determine which holding and gain figures can be shown. Check each value's date and whether a balance is estimated. A missing cost basis can leave profit unknown.
- **Budgets and recurring payments.** Review spending by category, set budgets and inspect recurring-payment suggestions against actual statements.
- **Reports.** Select a period and filters, preview the report, then export. Reports and CSV exports can contain readable financial information. Choose a private destination.

## Optional AI and privacy

Local parsing, review and accounting are available without an external AI subscription. For local-only use, select **No AI** for all tasks in advanced AI settings. To use an external provider, sign into a supported provider CLI on your own machine, select it in AI settings, review the consent screen and verify the connection.

| Feature | Information an enabled external provider may receive |
| --- | --- |
| Document layout assistance | Page and line positions, column roles and sign markers |
| Classification and transfer review | Filtered merchant words, account type, direction, currency, amount range and matching signals |
| Monthly briefing | Exact calculated totals, category spending and other monthly aggregates |
| Assistant and report wording | Questions, verified answers or report summaries that can contain amounts |

The document-layout request uses structural markers. Original PDF files and PDF passwords stay local. Text filtering can miss personal names. Some AI tasks can run as part of import when enabled. Keep the local service bound to the loopback interface.

## Back up, restore and update

**FinanceData** holds the working ledger, encryption keys, retained statements and backups. Keep it private. Use Application Settings to configure an app password. Choose your statement retention setting before importing if you want to keep originals for later reprocessing.

- **Same Windows account.** With the personal ledger unlocked, run **Backup Finance Manager.bat** for a local snapshot. Its protection depends on the Windows user keys.
- **Another computer or Windows account.** Use **Data Management → Portable encrypted backup**, include originals if needed and store the backup and its password securely. The password is required for recovery.
- **Restore.** Select the backup in Data Management, check it and perform a test restore. Verify balances and transaction counts before replacing the current ledger. Back up the current ledger first.
- **Update.** Make a portable backup, stop the service, update the application source in place and run Repair to install dependencies and rebuild. Preserve the existing FinanceData directory throughout.

## Troubleshooting

| Symptom | What to check |
| --- | --- |
| First launch fails or the web application is missing | Confirm uv and npm are on PATH in a new terminal. Run Repair and read the first failing installation or build step. |
| Default URL does not open | Start the app again and use the URL opened by the launcher. Another process can occupy the default port. |
| Wrong month or apparently missing transactions | Check demo mode, selected month, account filters, import status and statement coverage. |
| PDF imports with missing rows | Compare the extracted records with the PDF. Scans, mixed image/text pages and unfamiliar tables can require review. Use a bank CSV export if available and check for duplicates. |
| Import is waiting for a password or mapping | Reopen the job and supply the requested password or verify spreadsheet columns. |
| AI tasks fail | Check the selected provider, CLI sign-in and subscription quota, or select local processing. Review import history before retrying. |
| Local snapshot fails after migration | Use a password-protected portable backup made on the original Windows account. |

## Development

The Python backend uses FastAPI, SQLAlchemy, SQLCipher and Alembic. The frontend uses React, TypeScript and Vite. The Windows launcher is in `backend/launcher.py`. After installing dependencies, run these commands from the repository root:

```powershell
.\backend\.venv\Scripts\python.exe backend/scripts/make_samples.py
.\backend\.venv\Scripts\python.exe -m pytest backend/tests -q
Set-Location frontend
npm.cmd run typecheck
npm.cmd run build
```

The included tests use generated inputs and temporary ledgers. Keep financial exports, local databases, private statements and encryption keys outside any contribution.
