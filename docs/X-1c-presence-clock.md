# X-1c — Shared check-in, check-out and late-minute rules

Baseline: `b6896ce` on 14 December 2026, the X-1b commit. Work continues on
`main` at the user's request. No push or deployment is included.

## What moved

`src/common/presence/presence-clock.util.ts` holds each check-in and
check-out rule once, with a small teacher/staff profile:

- **Self check-in open**: the person type's switch is on and the school's
  location is set (`assertSelfCheckInOpen`).
- **On site**: distance from the school, within the radius (150 metres when
  unset) or on a school network, read from `req.ip` only (`checkSite`). A
  person neither near nor on the network is refused with the distance in the
  message (`assertOnSite`); a teacher's remote-learning day excuses this
  at check-in and check-out.
- **Arriving**: lateness, the day's expected minutes and whether it is a
  working day (`arrivalFigures`), the `lateReasonRequired` flag, the stored
  location of a self check-in (`locationCheckIn`), and the reset of a
  check-in entered or corrected by hand (`manualCheckIn`).
- **Leaving**: time worked (`workMinutesBetween`), the «بإذن» flag from an
  approved استئذان (`earlyLeaveApproval`), the stored location of a self
  check-out (`locationCheckOut`) and the reset of a corrected check-out
  (`manualCheckOut`).
- **Back from a استئذان**: the check-out fields cleared to reopen the day
  (`reopenedCheckOut`), what the leave records about the return
  (`leaveReturnStamp`), the school's clock (`presenceClock`) and the notice
  (`leaveReturnedNotification`).
- **The late-reason window**: `LATE_REASON_LOOKBACK_DAYS` (7) and the first
  day still asked about (`lateReasonWindowStart`). The teacher service still
  exports `LATE_REASON_LOOKBACK_DAYS`.

The early-leave minutes themselves still come from the existing
`computeEarlyLeaveMinutes` in `attendance.utils`. Lateness comes from
`computeLateMinutes` through `arrivalFigures`.

In the teacher service, three copies of the readiness and on-site checks
(check-in, check-out, return) are now one private `selfServiceSettings` plus
the shared site check. The staff service's `verifyLocation` delegates to the
same rules. The teacher `computeWorkMinutes` and the staff `workMinutes`
helpers are gone; both services call `workMinutesBetween`.

Each service keeps what is its own:

- which day counts as today;
- how the person, the record and the leave are found;
- the duplicate responses;
- remote-learning days (teachers only);
- the lateness notices at check-in (teachers only);
- the early-leave lookup;
- how the record is written: a document save for teachers, a guarded
  `findOneAndUpdate` for staff.

Controllers, routes, DTOs, module wiring, queries and tenant scoping are
unchanged.

The moved code has no explicit `any` annotations or `as any` casts (BE-7). The
leave schemas already declare the return fields, so the `(leave as any)` and
`null as any` casts on that path are gone.

| File | Before | After | Lines with `any` |
| --- | --- | --- | --- |
| `teacher-attendance.service.ts` | 1,848 | 1,715 | 80 → 62 |
| `staff-attendance.service.ts` | 1,447 | 1,370 | 71 → 61 |
| `presence-clock.util.ts` (new) | — | 311 | 0 |

## Behaviour preserved

| Concern | Teacher | Staff |
| --- | --- | --- |
| School settings missing | 400 | 404 (same Arabic message) |
| Disabled message | «التسجيل الذاتي غير مفعّل» | «التسجيل الذاتي للإداريين والمشرفين غير مفعّل» |
| Stored location accepted | Any number, `NaN` included | Finite numbers only |
| Duplicate check-in vs location | Duplicate (409) checked first | Location (403) checked first |
| Remote-learning day | Excuses check-in and check-out, not the return | Not applicable |
| Duplicate responses | `{ status: false, message, data: { … } }` with summary fields | `{ message, data: { alreadyChecked…, record } }` |
| Check-out under 30 s before check-in | Rounded first: `-0` minutes | Refused (400) |
| Clock with no timezone | UTC (invalid zone also falls back to UTC) | Asia/Riyadh |
| Return notice | `leave_returned`, «عادت … / خرجت … وعادت …», every reader | `staff_leave_returned`, «عاد … / خرج … وعاد …», excluding the person |
| Lateness notice at check-in | Admins told, teacher asked | None |
| Writing a check-out | Document save | `findOneAndUpdate` guarded on `checkOutAt: null` |

A new suite, `presence-clock.characterization.spec.ts` (70 tests), runs these
cases against both services:

- every readiness message;
- the exact radius boundary and the 150-metre default;
- network-only check-ins and teacher remote days;
- the order of the duplicate and location checks;
- the exact check-in, check-out, manual-entry and correction payloads and
  responses, with and without an approved early leave;
- the work-minute rounding edge;
- the concurrent staff check-out;
- the return from leave: reopening, the leave stamp, recipients, notice text,
  the time-zone fallbacks and a failed notice.

It passed against the original services before anything moved.

## Verification

Database tests use explicitly configured local MongoDB test databases
(`NODE_ENV=test`, `MONGODB_URI`, `TEST_MONGODB_URI` and the feature-specific
`TEST_*_MONGODB_URI` variables) and run serially. No production scripts or
production database were used.

| Check | Baseline (`b6896ce`) | After |
| --- | --- | --- |
| `npm test -- --runInBand` | 128 suites, 1,903 tests passed | 129 suites, 1,973 tests passed |
| `npx tsc --noEmit -p tsconfig.json` | Passed | Passed |
| `npm run build` | Passed | Passed |
| New characterization suite on original services | 1 suite, 70 tests passed | Included in focused and full runs |
| Focused presence/teacher/staff suites | — | 19 suites, 458 tests passed |
| Production build excludes `dist/scripts` | BE-2 already implemented | Confirmed absent |

Screenshots: not applicable to this backend extraction.

## Bugs found (not fixed here)

- **Teacher "today" is the UTC day.** Teacher check-in, check-out and return
  from leave use `normalizeDate(new Date())`; staff use the school's calendar
  day. A teacher checking in at 02:30 Riyadh is filed under the previous day,
  or refused as a duplicate («تم تسجيل حضورك اليوم بالفعل») when that day
  already has a record. This is the UTC "today" trap described under BE-3.
- **Teacher check-in accepts a school location stored as `NaN`.** The
  distance becomes `NaN`, the GPS check fails silently, only the network check
  can pass, and `NaN` is stored as `distanceMeters`. Staff refuse such a
  location with «لم يتم تحديد موقع المدرسة بعد».
- **Teacher work minutes can be `-0`.** A check-out less than 30 seconds
  before the check-in is rounded to `-0` and stored, where staff refuse it.
  It needs a check-in stamped after the server's clock, so it is rare.
- **Teacher return-from-leave notices read a school with no timezone as
  UTC.** For a Riyadh school with no timezone set, «خرجت الساعة … وعادت
  الساعة …» shows times three hours early. Staff read the same school as
  Riyadh.
- Duplicate schema-index warnings occurred in the baseline and are outside
  this change.

## Remaining X-1 work

The three phases of the plan are done: periods and rates (X-1a), excuse and
late-reason status rules (X-1b), and check-in, check-out and late minutes
(X-1c). These parallel pieces are still written twice:

- `pendingDays` in the two absence-excuse services: which unexplained days to
  ask about;
- late-reason submission and the pending prompt (`submitLateReason`,
  `pendingLateReason`), apart from the shared window;
- the two absence sweeps (`teacher-absence-sweep.service.ts`,
  `staff-absence-sweep.service.ts`).

Each could follow as its own small step. The duplicate-response shapes and the
teacher-only remote and lateness-notice paths are API or product differences,
not duplication, and stay.
