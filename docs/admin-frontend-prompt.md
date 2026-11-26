# Build the 3D Golf admin panel frontend (Phase 1)

You are building the admin panel web app for **3D Golf**, a learning platform that sells golf certification courses. Admins and instructors use this panel. Students use a separate app that is not part of this task.

The backend API already exists and works. Your job is the frontend only. **Do not modify the backend.** If the API seems to be missing something or behaves differently from its documentation, stop and tell me rather than working around it.

## Read these first

The backend repository is at `d:\3DGolf\Admin\3DG_ADMIN_BE`. Before planning, read:

1. `d:\3DGolf\Admin\3DG_ADMIN_BE\README.md`: overview, endpoints, error codes.
2. `d:\3DGolf\Admin\3DG_ADMIN_BE\postman\3DG-LMS-API.postman_collection.json`: the API contract. Use only the **Admin portal** and **Public** folders. Each request's `description` lists its inputs, validation rules and error codes, and each request's `response` array has real example responses. Take response field names and shapes from those examples, not from guesses.

## Tech stack

Unless this repository already uses something else:

- React 18 + **JavaScript** (no TypeScript) + Vite, dev server on **port 5173**. Use `.jsx` for components and `.js` for everything else. Document the API data shapes and shared helpers with JSDoc comments (`@typedef`, `@param`, `@returns`) so editors can still autocomplete them. The backend's CORS settings and email links expect `http://localhost:5173`.
- React Router for routing.
- TanStack Query for server state; axios for HTTP.
- React Hook Form + zod for forms.
- Tailwind CSS + shadcn/ui for components (set it up for JavaScript: `"tsx": false` in `components.json`); lucide-react for icons.
- ESLint (with the React and React Hooks plugins) + Prettier.
- Vitest + React Testing Library for tests.
- API base URL from `VITE_API_BASE_URL` (default `http://localhost:3000`). Add a `.env.example`.

## How the API works (summary; the collection has the details)

- Admin endpoints are under `/api/admin`. Send `Authorization: Bearer <accessToken>`.
- **Login** (`POST /api/admin/auth/login`) returns `accessToken` (valid 15 minutes), `refreshToken` (valid 30 days, **single use**) and `user`.
- **Refresh** (`POST /api/admin/auth/refresh` with `{ refreshToken }`) returns a new access token **and a new refresh token**. The old refresh token stops working immediately. Reusing an old one ends the whole session.
- Every error has the shape `{ error: { code, message, details? } }`. Switch on `code`, never on `message`.
- `GET /api/admin/me` returns the user, their `role`, their `permissions` (an array of keys such as `users.read`) and their `preferences` (including `timezone`).
- Lists return `{ data, pagination: { page, pageSize, total, totalPages } }`.
- All timestamps are UTC ISO strings. Display them in the user's `preferences.timezone`.

## Requirements

### 1. Authentication and the API client

- Build one API client module. All requests go through it.
- Keep the access token in memory only. Keep the refresh token in `localStorage` so a page reload can restore the session. Put token storage behind one small module so it can later be switched to cookies.
- When any request fails with `401 TOKEN_EXPIRED`, call refresh **once**, store both new tokens, and replay the request. Concurrent requests that fail during a refresh must wait for that single refresh, not start their own. This is critical: two parallel refreshes with the same token will log the user out.
- On `401 SESSION_EXPIRED`, `UNAUTHENTICATED` or `INVALID_TOKEN` (including a failed refresh), clear the tokens and redirect to `/login`. Show "Your session has ended. Please log in again." and return the user to their original page after they log in.
- On `403 ACCOUNT_INACTIVE`, log out and show "This account has been deactivated. Contact an administrator."
- On app start, if a refresh token exists, refresh it and then load `/me` before rendering protected routes. Show a full-page loader meanwhile.
- **Logout** calls the API, then clears the tokens, even if the API call fails.

### 2. Public pages (no login required)

These pages are opened from links in emails, so their paths must match exactly:

| Route | Purpose | API |
|---|---|---|
| `/login` | Email + password | `POST /auth/login` |
| `/forgot-password` | Request a reset email. Always show the same success message. | `POST /auth/forgot-password` |
| `/reset-password?token=` | Choose a new password, then go to login | `POST /auth/reset-password` |
| `/accept-invite?token=` | Invited user sets their first password, then goes to login | `POST /auth/accept-invite` |
| `/confirm-email-change?token=` | Runs automatically on load and shows the result | `POST /auth/confirm-email-change` |

- A missing token, or `400 INVALID_TOKEN`, shows a clear "This link is invalid or has expired" state with a next step (for example, a link to forgot-password).
- Password fields: at least 8 characters with letters and numbers. Show the rules, add a show/hide toggle, and require a matching confirm field.
- Login errors: `INVALID_CREDENTIALS` shows "Incorrect email or password". `RATE_LIMITED` shows "Too many attempts, try again in a few minutes".

### 3. App shell

- A sidebar layout with the logged-in user's name and role, and a menu with My account and Log out.
- Show menu items only when the user has the permission:
  - Dashboard: everyone
  - Users: `users.read`
  - Roles & permissions: `users.read`
  - Audit log: `audit.read`
- Route guards must check the same permissions. A forbidden route shows a 403 page.
- Build a `usePermission(key)` hook and a `<Can permission="...">` component, and use them for buttons too (for example, hide "Invite user" without `users.manage`).
- The Dashboard is a simple welcome page for now. Its real content comes in a later phase.

### 4. Users (`/users`, `/users/:id`)

- **List** (`GET /users`):
  - a table of name, email, role, status badge, last login and created date
  - a debounced search box (`q`), role and status filters, a sort selector and pagination
  - filters, sort and page stored in the URL query string so links and the back button work
  - loading, empty ("No users match these filters") and error states
- **Invite user** (`POST /users`): a dialog with email, first name, last name, optional phone and role. Offer the admin role only if the current user is an admin. Show field errors from `details[]` and `409 EMAIL_TAKEN` on the email field.
- **User detail** (`GET /users/:id`): profile fields and status, plus:
  - **Edit** (`PATCH /users/:id`): name, phone, role. Send only changed fields. Disable the role field when viewing yourself.
  - **Deactivate / Activate**: with a confirmation dialog. Deactivating explains that the user is signed out everywhere immediately. Hide these on your own account.
  - **Resend invitation**: only when status is `pending`.
  - **Send password reset**: only when status is `active`.
  - **Sign out everywhere**: with a confirmation dialog.
  - **History tab**: `GET /audit-logs?entityType=user&entityId=<id>`, showing who did what and when, with before/after values.
- Show write actions only with `users.manage`. Only admins can manage admin accounts: hide or disable those actions for non-admins (the API returns `403` anyway).
- After any change, refresh the affected queries and show a toast.

### 5. Roles & permissions (`/roles`)

- List the roles (`GET /roles`) and all permissions with their descriptions (`GET /roles/permissions`).
- The admin role (`fullAccess: true`) is read-only: all boxes checked and disabled, with the note "Admins always have full access".
- For other roles, show a checkbox per permission, grouped by key prefix (`users.*`, `courses.*`, and so on), and a Save button. Save sends the **whole list** (`PUT /roles/:name/permissions`).
- Allow editing only with `roles.manage`. Warn about unsaved changes when leaving the page.

### 6. Audit log (`/audit-logs`)

- A table of time, actor (name and email), action, entity, and an expandable before/after diff.
- Filters: action, entity type, entity id, and a date range (`from` / `to` as ISO strings with offset). Pagination. Filters stored in the URL.

### 7. My account (`/account`)

Tabs:

- **Profile** (`PATCH /me`): first name, last name, phone.
- **Security**:
  - Change password (`POST /me/change-password`). On success, explain that other devices were signed out.
  - Change email (`POST /me/change-email`). On success, show "Check your new inbox to confirm".
- **Preferences** (`PATCH /me/preferences`):
  - language (from `GET /api/public/languages`)
  - time zone (a searchable list from `Intl.supportedValuesOf('timeZone')`)
  - the email notification toggles
  - changing the time zone updates date display across the app immediately
- **Sessions** (`GET /me/sessions`): each device as a readable browser/OS (parsed from `userAgent`), IP address, last active time, and a "This device" badge. Actions: "Sign out" per session (`DELETE /me/sessions/:id`) and "Sign out all other devices" (`POST /me/sessions/revoke-others`).

### 8. Cross-cutting

- One error-to-UI helper. `VALIDATION_ERROR` maps `details[].field` onto form fields; other codes become a toast or inline message using the API's `message`.
- One date formatting helper that uses the user's time zone.
- Disable submit buttons while a request is running, so a double click can't send it twice.
- Accessible: label every form input, keep focus inside dialogs, make everything work by keyboard, and keep colour contrast at AA.
- Responsive down to tablet width. The sidebar collapses on small screens.

## Out of scope

Courses, enrolments, assessments, payments, certificates, reports and the student app all come in later phases. Do not add placeholder pages for them. Profile photo upload is also out of scope, because the API doesn't support it yet.

## How to work

1. Read the documents listed above, then give me a short plan: folder structure, the routes, and how token refresh works. Wait for my OK before building.
2. Build in this order: project setup, API client and auth, public pages, app shell, Users, Roles, Audit log, My account. Keep each step working.
3. Test against the real backend. To run it:
   ```
   cd d:\3DGolf\Admin\3DG_ADMIN_BE
   npm run db:migrate
   npm run db:seed
   npm run dev
   ```
   The seed creates the admin account set by `SEED_ADMIN_EMAIL` / `SEED_ADMIN_PASSWORD` in the backend's `.env`. Emails are printed in the backend terminal: copy the links from there to test invite, reset and email change.
4. Write tests for the API client: refresh on `TOKEN_EXPIRED`, only one refresh for concurrent failures, logout on `SESSION_EXPIRED`. Also test the permission helpers and the error-to-form mapping.
5. Run the linter and the tests, and make sure `npm run build` succeeds, before telling me a step is done.

## Definition of done

- Every screen above works against the running backend, including its error states.
- An instructor account (create one with Invite user) sees only what their permissions allow.
- Leaving the app idle for more than 15 minutes and then clicking around works without a visible logout, thanks to the silent refresh.
- Deactivating a user from another browser logs that user out on their next request.
- The production build succeeds, lint passes with no warnings, and tests pass.
- A README with setup steps, environment variables and the folder structure.
