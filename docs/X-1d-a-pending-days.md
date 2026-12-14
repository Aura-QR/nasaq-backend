# X-1d-a — Shared pending absence days (`pendingDays`)

Baseline: `ddaa61e` on 14 December 2026 (`X-1c` committed on `main`). Work continues
on `main` at the user's request. No push or deployment is included.

## What moved

`src/common/presence/presence-pending-days.util.ts` holds the shared
`findPendingAbsenceDays` helper and `PENDING_DAYS_PROFILES` keyed by
`PresencePersonType`:

- **Self check-in switch**: checks `teacherCheckInEnabled` or
  `staffCheckInEnabled` and returns the corresponding Arabic disabled message.
- **Lookback window and floors**: starts at `today - (days - 1)` in the
  school's clock (`schoolNow`), raised to the person's first recorded
  attendance date and their start floor (`hireDate` for teachers, `createdAt`
  for staff).
- **End-of-day cutoff**: includes `today` only once `schoolDayHasEnded` passes
  for that day's resolved schedule (`settings` for teachers, `settingsForStaff`
  for staff), and returns `'لا توجد أيام غياب'` when `start > end`.
- **Working days and exclusions**: computes `workingDatesBetween`, applies
  person-specific filtering (`Teacher.workDays` for teachers), excludes
  recorded attendance, existing excuses, and (for teachers) approved full-day
  planned absences, and returns dates newest-first.

Each service keeps what is its own:

- parsing and validating `user?.userId` (`toObjectId` vs `oid`);
- loading school settings (teacher treats missing `schoolId`/settings as
  disabled; staff throws 403/404);
- resolving `settingsForStaff` for staff members;
- querying the attendance, excuse, and planned-leave collections.

Controllers, routes, DTOs, module wiring, queries, and tenant scoping are
unchanged.

The moved code has no `: any` annotations or `as any` casts (BE-7).

| File | Before | After | Lines with `any` |
| --- | --- | --- | --- |
| `teacher-absence-excuse.service.ts` | 569 | 540 | 26 → 19 |
| `staff-absence-excuse.service.ts` | 450 | 445 | 30 → 24 |
| `presence-pending-days.util.ts` (new) | — | 146 | 0 |

## Behaviour preserved

| Concern | Teacher | Staff |
| --- | --- | --- |
| Missing `schoolId` | Empty list (`تسجيل حضور المعلمين غير مفعّل في المدرسة`) | 403 `سياق المدرسة مطلوب` |
| Missing school settings | Empty list (`تسجيل حضور المعلمين غير مفعّل في المدرسة`) | 404 `لم يتم العثور على إعدادات المدرسة` |
| Check-in switch & message | `teacherCheckInEnabled`; «تسجيل حضور المعلمين غير مفعّل في المدرسة» | `staffCheckInEnabled`; «تسجيل حضور الموظفين غير مفعّل في المدرسة» |
| Person start-date floor | `Teacher.hireDate` | `Admin.createdAt` |
| Schedule & working weekdays | School `workSchedule` filtered by `Teacher.workDays` | `settingsForStaff(settings, person)` (own `workSchedule` & `endTime`) |
| Approved full-day planned absences | Excluded when the teacher did not check in | Not applicable |
| Empty `workingDays` in `[start, end]` | Returns `'لا توجد أيام غياب'` before range queries | Queries range and returns `'أيام غياب بلا عذر'` with `data: []` |

A new suite, `presence-pending-days.characterization.spec.ts` (29 tests), pins
these shared rules and differences against both services. It passed against
the untouched services before anything moved.

## Verification

Database tests use explicitly configured local MongoDB test databases
(`NODE_ENV=test`, `MONGODB_URI`, `TEST_MONGODB_URI`, and the feature-specific
`TEST_*_MONGODB_URI` variables) and run serially. No production scripts or
production database were used.

| Check | Baseline (`ddaa61e`) | After |
| --- | --- | --- |
| `npx jest --runInBand` | 129 suites, 1,973 tests passed | 130 suites, 2,002 tests passed |
| `npx tsc --noEmit -p tsconfig.json` | Passed | Passed |
| `npm run build` | Passed (`dist/scripts` absent) | Passed (`dist/scripts` absent) |
| New characterization suite on original services | 1 suite, 29 tests passed | Included in focused and full runs |
| Focused presence / teacher / staff / planned-absence suites | — | 21 suites, 498 tests passed |
| `npx eslint` (excluding `prettier/prettier`) | — | Only pre-existing `schoolId` in `TeacherAbsenceExcuseService.list` |

## Bugs found

No new bugs were discovered in `pendingDays`. Duplicate Mongoose schema-index
warnings (`userId`, `slug`) occurred in the baseline and are outside this
change.

## Remaining work

- **X-1d-b**: `submitLateReason` and `pendingLateReason` in
  `teacher-attendance.service.ts` and `staff-attendance.service.ts` (including
  verifying whether a failed admin notice in teacher `submitLateReason` returns
  500 after saving).
- **X-1d-c**: `teacher-absence-sweep.service.ts` and
  `staff-absence-sweep.service.ts`.
- **BE-4 follow-up**: extract duplicated financial logic from
  `src/financial/bus.service.ts`, `trip.service.ts`, and
  `financial-record.service.ts`.
- **BE-7**: ongoing typing of code moved during refactors.
