# X-1a — Shared presence rates and report-period maths

Baseline: `92140da` on 14 December 2026. `main` and the fetched `origin/main`
matched, and the working tree was clean before recording the completed
timetable verification and starting this extraction. Work continues on `main`
at the user's request. No push or deployment is included.

## What moved

- `src/common/presence/presence-calendar.util.ts`: the existing school clock,
  weekday, expected-weekday and ended-day helpers.
- `src/common/presence/presence-rates.util.ts`: unchanged percentage rounding,
  absence complements, punctuality denominators, pooled rates, day snapshots
  and weekday aggregation.
- `src/common/presence/presence-summary.util.ts`: common report periods,
  per-person expected dates, snapshot-based absence totals and missing-date
  lists. An explicit `teacher` or `staff` profile preserves the current
  differences between the two reports.
- `src/common/presence/presence-types.ts`: typed calendar settings, profiles,
  projected attendance counts and period inputs.

Both attendance services now use the shared period and absence maths. Teacher
rates use the shared percentage helpers. Staff currently exposes no percentage
fields, so its response continues to omit them. Old imports from
`teacher-presence.util.ts` and `attendance-rates.util.ts` remain valid through
re-exports; the helper implementations exist once in the common presence core.

The moved code has no explicit `any` annotations or `as any` casts (BE-7).
Database queries, tenant scoping, permissions, controllers, DTOs, person lookup,
check-in/out, excuse decisions and notifications are unchanged.

## Behaviour preserved

| Concern | Teacher report | Staff report |
| --- | --- | --- |
| Report horizon | Completed school days only; today joins at the configured end time | Every scheduled day in the requested range, including unfinished/future days |
| Individual schedule | School dates filtered to a teacher's `workDays` | Existing staff schedule adapter, including personal working days and hours |
| Absence total | Snapshot count adjusted for uncounted days; own-weekday teachers use missing dates | Snapshot count on working days |
| Excuse count | Existing capped `daysAbsentExcused` and `daysAbsentUnexcused` fields | Existing uncapped `daysExcused` field |
| Reversed range | Empty working period | Existing Arabic 400 response |
| Invalid timezone | Existing school-clock error | Summary still does not validate the timezone through the teacher clock |
| Percentage fields | Existing per-person and overview rates | No added fields |

Eight additional service-level characterization cases passed against the
original services before extraction. They pin these differences, the exact
school end-time boundary, Riyadh's UTC-midnight edge, holidays, the complete
missing-date lists, and the existing response keys. Existing rate tests also
retain one-decimal rounding, null denominators, weighted pooling and the
attendance/absence complement.

## Verification

Database tests use explicitly configured local MongoDB test databases and run
serially. No production scripts or production database were used.

| Check | Baseline | After |
| --- | --- | --- |
| `npm test -- --runInBand` | 125 suites, 1,796 tests passed | 126 suites, 1,804 tests passed |
| `npx tsc --noEmit -p tsconfig.json` | Passed | Passed |
| `npm run build` | Passed | Passed |
| New compatibility cases on original services | 1 suite, 8 tests passed | Included in focused and full runs |
| Focused teacher/staff/presence tests | Existing suites included in baseline | 17 suites, 290 tests passed |
| Production build excludes `dist/scripts` | BE-2 already implemented | Confirmed absent |

Screenshots: not applicable to this backend extraction.

## Bugs found (not fixed here)

- `StaffAttendanceService.getSummary` counts unfinished and future scheduled
  days as absences, while the teacher report excludes them until each school
  day has ended. A report requested at 00:30 Riyadh on Monday through Tuesday
  already includes those Monday/Tuesday days on the staff side. The explicit
  staff profile and compatibility test retain this behaviour; changing it
  requires a separate bug fix.
- Duplicate schema-index warnings occurred in the baseline and are outside
  this change.

## Remaining X-1 work

This is the rate/period extraction only. Next, share the excuse status rules,
then check-in/out and late-minute orchestration, retaining person-specific
configuration and every existing API response. The teacher/staff services can
be split further along those responsibilities without combining these phases
into one large change.
