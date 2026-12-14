# X-1d-b — Shared late-reason prompt and submission (`pendingLateReason`, `submitLateReason`)

Baseline: `7761250` on 14 December 2026 (`X-1d-a` committed on `main`). Work continues
on `main` at the user's request. No push or deployment is included.

## What moved

`src/common/presence/presence-late-reason.util.ts` holds the shared prompt and
submission rules with a teacher/staff profile (`LATE_REASON_SUBMISSION_PROFILES`):

- **Open-dialog filter & prompt**: `pendingLateReasonFilter` builds the 7-day
  lookback query (`lateReasonWindowStart(today)` to `today`, `lateMinutes > 0`,
  `lateReason: null`); `pendingLateReasonResult` shapes `{ pending: false }` or
  `{ pending: true, attendanceId, date, isToday, lateMinutes, checkInAt }`.
- **Single-submission guard & save**: `submitLateReasonRecord` enforces the 404
  (missing record), 400 (no lateness), and 409 (already submitted) checks, trims
  the reason, stamps `lateReasonAt` and `lateReasonStatus: 'pending'`, saves the
  document before announcing, and returns the exact response payload.
- **Admin announcements**: sends `سبب تأخير …` to school reviewers using the
  person type's notification type, fallback name, and `data` payload.

Each service keeps what is its own:

- which day counts as today (UTC day via `normalizeDate` for teachers; school
  calendar day via `staffCalendarDate` and `this.date` for staff);
- school settings and tenant scoping (`settings` / `scope` for staff);
- querying the record (`teacherAttendanceModel` vs `records`);
- resolving the reviewer list (`schoolAdminIds` vs `adminIds` excluding the
  submitter).

Controllers, routes, DTOs, module wiring, queries, and tenant scoping are
unchanged.

The moved code has no `: any` annotations or `as any` casts (BE-7).

| File | Before | After | Lines with `any` |
| --- | --- | --- | --- |
| `teacher-attendance.service.ts` | 1,715 | 1,655 | 64 → 57 |
| `staff-attendance.service.ts` | 1,370 | 1,310 | 61 → 54 |
| `presence-late-reason.util.ts` (new) | — | 206 | 0 |

## Behaviour preserved

| Concern | Teacher | Staff |
| --- | --- | --- |
| "Today" & default date | UTC day (`normalizeDate(new Date())`); ignores school timezone | School calendar day (`staffCalendarDate` in `settings.timezone`) |
| Missing `schoolId` / settings | Not checked in `pendingLateReason` / `submitLateReason` | Throws 403 (`سياق المدرسة مطلوب`) / 404 (`لم يتم العثور على إعدادات المدرسة`) |
| Explicit `dto.date` validation | `normalizeDate(dto.date)` (accepts ISO timestamps) | `this.date(dto.date)` (requires valid `YYYY-MM-DD`, else 400) |
| Missing `record.date` on `pendingLateReason` | `normalizeDate(record.date)` falls back to UTC today | `new Date(record.date)` |
| 404 / 400 / 409 texts | `لا يوجد سجل حضور لك في هذا التاريخ` / `لا يوجد تأخير مسجل في هذا اليوم` / `تم إرسال سبب التأخير لهذا اليوم بالفعل` | Same texts |
| Fallback person name | `'المعلم'` | `'الموظف'` |
| Admin recipients | `schoolAdminIds(user.schoolId)` (no exclusion) | `adminIds(user.schoolId, user.userId)` (excludes submitter) |
| Notification type & `data` | `late_reason_submitted`; `{ attendanceId, teacherId, teacherName, date, lateMinutes, reason, hasReason: true }` | `staff_late_reason_submitted`; `{ attendanceId, staffId, staffName, role, date, lateMinutes, reason, hasReason: true }` |
| Failed admin notification | Awaited outside `try/catch`; throws after saving (returns 500) | Caught and logged (`Could not announce staff late reason …`); returns 200 |

A new suite, `presence-late-reason-submit.characterization.spec.ts` (20 tests),
pins these shared rules and differences against both services. It passed against
the untouched services before anything moved.

## Verification

Database tests use explicitly configured local MongoDB test databases
(`NODE_ENV=test`, `MONGODB_URI`, `TEST_MONGODB_URI`, and the feature-specific
`TEST_*_MONGODB_URI` variables) and run serially. No production scripts or
production database were used.

| Check | Baseline (`7761250`) | After |
| --- | --- | --- |
| `npx jest --runInBand` | 130 suites, 2,002 tests passed | 131 suites, 2,022 tests passed |
| `npx tsc --noEmit -p tsconfig.json` | Passed | Passed |
| `npm run build` | Passed (`dist/scripts` absent) | Passed (`dist/scripts` absent) |
| New characterization suite on original services | 1 suite, 20 tests passed | Included in focused and full runs |
| Focused presence / teacher / staff suites | — | 21 suites, 507 tests passed |
| `npx eslint` (excluding `prettier/prettier`) | — | Only pre-existing `workDays` and `latenessNotTracked` in `teacher-attendance.service.ts` |

## Bugs found

- **Teacher `submitLateReason` throws after saving when admin notification fails**
  (`src/teacher-attendance/teacher-attendance.service.ts`, preserved via
  `swallowNoticeError: false` in `src/common/presence/presence-late-reason.util.ts`):
  confirmed by characterization test. `record.save()` persists `lateReason`,
  `lateReasonAt`, and `lateReasonStatus: 'pending'`, and then the rejected
  `notifications.notify` promise bubbles out uncaught (returning HTTP 500 to the
  caller, whose retry then hits 409 `تم إرسال سبب التأخير لهذا اليوم بالفعل`).
  Note: `NotificationsService.notify` itself catches Mongoose errors internally,
  so this surfaces if `schoolAdminIds` fails or a mocked/overridden notifier
  rejects. Staff `submitLateReason` wraps the notice block in `try/catch`.
- **Teacher `pendingLateReason` and `submitLateReason` (with no `dto.date`) use UTC
  today** (`normalizeDate(new Date())`), the same BE-3 UTC-"today" trap already
  flagged on check-in/check-out in X-1c.
- Duplicate Mongoose schema-index warnings (`userId`, `slug`) occurred in the
  baseline and are outside this change.

## Remaining work

- **X-1d-c**: `teacher-absence-sweep.service.ts` and
  `staff-absence-sweep.service.ts`.
- **BE-4 follow-up**: extract duplicated financial logic from
  `src/financial/bus.service.ts`, `trip.service.ts`, and
  `financial-record.service.ts`.
- **BE-7**: ongoing typing of code moved during refactors.
