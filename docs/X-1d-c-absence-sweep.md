# X-1d-c — Shared end-of-day absence sweep

Baseline: `980512e` on 14 December 2026 (`X-1d-b` committed on `main`). Work continues
on `main` at the user's request. No push or deployment is included.

## What moved

`src/common/presence/presence-sweep.util.ts` holds the shared absence-sweep
flow and `SWEEP_PROFILES` keyed by `PresencePersonType`:

- **Multi-school sweep**: `runSchoolSweep` loops active schools and isolates
  per-school errors so one school's failure never blocks another.
- **School-level readiness & margin**: checks `teacherCheckInEnabled` or
  `staffCheckInEnabled`, computes the school clock (`schoolNow`), and enforces
  the 30-minute margin (`ABSENCE_SWEEP_MARGIN_MINUTES`) — before opening tenant
  scope for teachers (school-wide schedule) or per person for staff
  (`scheduleFor` via `settingsForStaff`).
- **Tenant-scoped candidate selection & deduplication**: enters
  `tenantLocalStorage.run`, excludes anyone present, excused, already noticed,
  or (for teachers) on an approved full-day leave, skips non-working days
  (`worksOn`), start dates after end-of-day (`hireDate` / `createdAt`), and
  people who have never checked in.
- **Claim-first notice & push**: inserts the notice record first (swallowing
  `11000` duplicate-key races, rethrowing other errors), sends the excuse-
  required notification, logs notification failures without aborting, and runs
  the teacher-only post-claim absence-limit check (`onNoticeClaimed`).

Each service keeps what is its own:

- `@Cron` schedule and `running` overlap guard;
- querying active schools, people (`Teacher` vs `Admin` roles), attendance,
  excuses, notices, and teacher planned leaves;
- resolving `settingsForStaff` for staff members;
- calling `TeacherAttendanceService.alertTeacherAbsenceLimit` for teachers.

Controllers, routes, DTOs, module wiring, cron names, queries, and tenant
scoping are unchanged.

The moved code and both sweep services have zero `: any` annotations or
`as any` casts (BE-7).

| File | Before | After | Lines with `any` |
| --- | --- | --- | --- |
| `teacher-absence-sweep.service.ts` | 188 | 156 | 12 → 0 |
| `staff-absence-sweep.service.ts` | 163 | 119 | 13 → 0 |
| `presence-sweep.util.ts` (new) | — | 197 | 0 |

## Behaviour preserved

| Concern | Teacher | Staff |
| --- | --- | --- |
| Check-in switch | `teacherCheckInEnabled === true` | `staffCheckInEnabled === true` |
| End-of-day (+30 min) check | School schedule checked before tenant scope & queries | Per-person `settingsForStaff` checked after loading staff |
| People queried | `Teacher` (`isActive: true`) | `Admin` (`schoolId`, `role in ATTENDANCE_STAFF_ROLES`) |
| Start-date floor | `hireDate <= endOfDay` | `createdAt <= endOfDay` |
| Person schedule filter | `worksOn(teacher.workDays, date)` | `resolveDaySchedule(settingsForStaff(settings, person), date)` |
| Planned full-day leaves | Excluded when `leaveModel` is injected | Not applicable |
| Notification `type` | `teacher_absence_excuse_required` | `staff_absence_excuse_required` |
| Post-claim hook | `attendance.alertTeacherAbsenceLimit` (swallows errors) | None |
| Summary & error logs | `Asked N teacher(s)…` / `Sweep failed for school…` | `Asked N staff member(s)…` / `Staff sweep failed for school…` |

A new suite, `presence-sweep.characterization.spec.ts` (21 tests), pins these
shared rules and differences against both sweep services. It passed against the
untouched services before anything moved.

## Verification

Database tests use explicitly configured local MongoDB test databases
(`NODE_ENV=test`, `MONGODB_URI`, `TEST_MONGODB_URI`, and the feature-specific
`TEST_*_MONGODB_URI` variables) and run serially. No production scripts or
production database were used.

| Check | Baseline (`980512e`) | After |
| --- | --- | --- |
| `npx jest --runInBand` | 131 suites, 2,022 tests passed | 132 suites, 2,043 tests passed |
| `npx tsc --noEmit -p tsconfig.json` | Passed | Passed |
| `npm run build` | Passed (`dist/scripts` absent) | Passed (`dist/scripts` absent) |
| New characterization suite on original services | 1 suite, 21 tests passed | Included in focused and full runs |
| Focused presence / teacher / staff / planned-absence suites | — | 23 suites, 539 tests passed |
| `npx eslint` (excluding `prettier/prettier`) | — | Clean (0 errors, 0 warnings) |

## Bugs found

No new bugs were discovered in the absence sweeps. Duplicate Mongoose
schema-index warnings (`userId`, `slug`) occurred in the baseline and are
outside this change.

## Remaining work

- **BE-4 follow-up**: extract duplicated financial logic from
  `src/financial/bus.service.ts`, `trip.service.ts`, and
  `financial-record.service.ts`.
- **BE-7**: ongoing typing of code moved during refactors.
