# Changes applied (surgical update)

## 1. Legal documents (global / international)
- **Terms** (`pages/terms.js`): Replaced “Applicable Kenyan Law…” with jurisdiction-agnostic “Applicable Law and International Requirements”.
- **Privacy** (`pages/privacy.js`): Replaced “Kenya Data Protection Requirements” with general data-protection wording applicable to users in any country.
- **Code of Conduct** (`pages/conduct.js`): Removed Kenya-only law references; language now applies worldwide.

## 2. Registration
- **Country** remains **mandatory**.
- **University/College** added as a **single optional** field.
- Institution list is **country-driven** via `lib/data/institutions.js` (Kenya, Uganda, Tanzania, Rwanda, Venezuela, Nigeria, Ghana, South Africa, US, UK, India, Ethiopia, Zambia, Zimbabwe, Egypt, Canada, Australia, Germany, UAE, and fallback “Other / Not listed” with free text).
- **CV** remains optional.
- Value stored in `users.task_submissions._profile.universityCollege` (no DB schema migration).
- `lib/auth.js` and `pages/api/db.js` `registerUser` updated to accept and persist `universityCollege`.

## 3. Daily task limit (3 per 24 hours)
- Enforced **server-side** in:
  - `pages/api/submit-task.js`
  - `pages/api/db.js` (`submitTask` case)
- Counts completed submissions in `task_submissions` with `submittedAt` within the last 24 hours (ignores `_` meta keys).
- Survives refresh / logout-login; returns HTTP 429 / clear error message when limit is hit.

## 4. Admin – remove task creation
- Removed **Create Task** UI and `createTask` handler from:
  - `pages/admin.js`
  - `admin.js`
- Offer-batch launcher and edit/delete of existing tasks retained.

## 5. Forex / trading
- No forex or currency-trading modules were present in this codebase. Investment deposit → manage → withdraw paths left intact.

## 6. Institutions visibility
- Canonical list: `lib/data/institutions.js`.
- User-selected institutions appear on user records under `task_submissions._profile.universityCollege` for admin review of users.

## Not changed
- Existing investment, withdrawal, M-Pesa, Paystack, agent, and premium flows.
- Database schema (no new columns required).
- App structure / redesign avoided.
