# Excel data import

Open **Admin → Data import** and select a master-data type. The page shows the templates available to your account. Importing requires the same permission as creating that record in its department screen.

1. Download a fresh `.xlsx` template. The first sheet contains the headers and an example row. The **Help** sheet explains allowed values and references.
2. Replace the example with real records. Keep the column names and their order. Enter dates as `YYYY-MM-DD` and store identifiers with leading zeros as text. Use values in cells. Formulas are refused.
3. Upload the workbook and select **Dry run**. Correct the errors listed by Excel row number and run the check again. A dry run leaves master records unchanged.
4. After a successful check, select **Import** within one hour using that same file and account. The application checks every row again. If any row fails, the entire file rolls back.
5. Verify the file name, SHA-256 checksum, row count, user and time in the import log. The same workbook bytes can only be imported once per company, even under a different file name.

## Load order

| Import | Prepare first |
| --- | --- |
| Units of measure, warehouses | Use distinct codes. |
| Items | Create the base unit, category and any tax code referenced by ID. |
| Unit conversions, locations | Create the units, item where applicable, and warehouse referenced by ID. |
| Customers and vendors | Check tax IDs, payment terms and vendor bank and withholding details against the source records. |
| Customer contacts and addresses, vendor contacts | Import the parties first. Use their ERP record IDs. |
| Approved vendor source proposals | Create the vendor and item first. Attach evidence and obtain the usual QA approval after importing the proposal. |
| Price lists and price-list lines | Create the customer and applicable items. Import the list before its lines. |

Limit each workbook to 500 data rows and 500,000 bytes. Split larger files by type and load them in dependency order. Items, customers and vendors that start in draft still need their usual activation. Check the resulting records in the department screen before using them in transactions.

## Opening balances

Finance Manager sets the go-live date in **Admin → Settings** using `fin.opening_date`. The date must be in an open fiscal period. Once the company posts its first opening import, its go-live date is fixed. Finance should verify the account mappings and the placeholder Opening Balance Equity account before importing.

- **Opening customer and vendor invoices.** Finance Manager imports active parties' unpaid invoices using the original invoice number, invoice date, due date, original PKR amount and outstanding PKR. The outstanding amount posts to AR or AP against Opening Balance Equity. Verify it in the appropriate ageing, ledger and receipt or payment allocation screen. Opening invoices have no new invoice PDF or FBR submission. Reverse corrections as Finance Manager with e-signature meaning **REVERSED**, after reversing or cancelling any dependent settlements. Recheck any replacement workbook before importing it.
- **Opening stock.** Warehouse Manager enters item and location IDs, lot number, disposition, quantity in base units, unit cost and date fields. Customer-owned stock requires the owner ID and zero unit cost. A System Admin attaches each legacy evidence PDF to the company record and shares its attachment ID with Warehouse. For **APPROVED**, obtain QC Manager sign-off. For **HOLD** or **RELEASED**, obtain QA Manager sign-off. A released lot needs its original batch number and evidence of prior batch closure and QA release. Use **QUARANTINE** for lots awaiting a new disposition. Warehouse starts the import, then Finance and any required quality signers authorize the checked workbook. Compare the inventory valuation with the inventory GL and verify imported lot status and expiry before use.
