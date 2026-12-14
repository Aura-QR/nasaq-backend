# X-1b — Shared excuse and late-reason status rules

Baseline: `00b581b` on 14 December 2026, the commit that added the excuse
characterization tests on top of X-1a. `main` and the fetched `origin/main`
matched, and the working tree was clean. No push or deployment is included.

## What moved

- `src/common/presence/presence-statuses.ts`: the excuse states
  (`pending`, `accepted`, `rejected`, `marked_present`), the two verdicts,
  the stored late-reason states and the four late-reason queue filters. It has
  no imports, so schemas and DTOs can read it while their classes are defined.
- `src/common/presence/presence-review.util.ts`: one implementation of each
  review rule, with a small teacher/staff profile:
  - an excuse is ruled on once: invalid id → 400, missing → 404, already
    ruled → 409 (`findPendingExcuse`, `assertExcusePending`);
  - a late reason can be ruled on when the record exists, has a reason, and
    its status is `pending` or was never set (`assertLateReasonReviewable`);
  - a refusal must carry a note, and the note is trimmed (`reviewNoteFor`);
  - stamping the status, reviewer, reviewer name, time and note
    (`stampExcuseReview`, `stampLateReasonReview`);
  - the verdict and marked-present messages, notification titles, bodies and
    payloads, and the late-reason review response;
  - the late-reason queue's status filter (`lateReasonQueueFilter`).

Both excuse services and both attendance services now use these rules. The
schemas keep their status enums but read them from the shared constants.
`EXCUSE_STATUSES` and `ExcuseStatus` are still exported from the teacher excuse
schema. `LATE_REASON_VERDICTS` and `STAFF_LATE_REASON_VERDICTS` are still
exported from their DTO files. The four DTOs keep their class names and
Swagger shapes, and read their `@IsIn` values from the shared constants.

Each service keeps what is its own: how it finds the record within the school,
how it reads the reviewer's id, the staff own-record and own-excuse checks, its
log lines, its response shape, and the staff-only parts (marking present
writes an attendance record; the school can record an excuse that is accepted
at once). Controllers, routes, module wiring, database queries, tenant
scoping and permissions are unchanged.

The moved code has no explicit `any` annotations or `as any` casts (BE-7).
The touched services gained none.

| File | Before | After |
| --- | --- | --- |
| `teacher-attendance.service.ts` | 1,883 lines | 1,848 lines |
| `staff-attendance.service.ts` | 1,477 lines | 1,447 lines |
| `teacher-absence-excuse.service.ts` | 580 lines | 569 lines |
| `staff-absence-excuse.service.ts` | 458 lines | 450 lines |
| `presence-review.util.ts` (new) | — | 258 lines |
| `presence-statuses.ts` (new) | — | 34 lines |

## Behaviour preserved

| Concern | Teacher | Staff |
| --- | --- | --- |
| Reviewer name stamped | `name`, else `''` | `name`, else `username`, else `''` |
| Ruling on your own excuse or lateness | Allowed (reviewers are admins) | 403 with the existing Arabic messages |
| Order of checks, late reason | 404 → no reason → 409 → note | 404 → no reason → 409 → own record → note |
| Excuse review response | `{ id, status, reviewNote, reviewedAt }` | Full excuse view |
| Marked-present message | «سُجِّل حضور المعلم …» | «سُجِّل حضور الموظف …» |
| Notification types | `teacher_absence_excuse_reviewed`, `late_reason_reviewed` | `staff_absence_excuse_reviewed`, `staff_late_reason_reviewed` |
| Excuse id parsing | `Types.ObjectId.isValid` | 24-hex pattern (same result for strings with this bson version) |
| Log lines | Unchanged | Unchanged |

Shared by both, and now written once: the 409 texts «تمت مراجعة هذا العذر
بالفعل» and «تمت مراجعة هذا السبب بالفعل», «اذكر سبب رفض العذر»,
«تم قبول العذر» / «تم رفض العذر», the absence, lateness and marked-present
notification wording, save-before-notify, and that a failed notification
never undoes a saved ruling.

A new characterization suite, `presence-late-reason.characterization.spec.ts`,
runs every late-reason case against both services. It covers the response for
a missing record, a reason with no status, every order of checks, exact
notification payloads, notes left out of the body, the reviewer-name fallback,
save and notification failures, the queue filter for each status (an unknown
status included) and exact DTO messages. The excuse characterization spec
committed in `00b581b` gained one test that pins the exact DTO validation
messages. Both specs passed, 99 tests, against the original services before
anything moved.

## Verification

Database tests use explicitly configured local MongoDB test databases
(`NODE_ENV=test`, `MONGODB_URI`, `TEST_MONGODB_URI` and the feature-specific
`TEST_*_MONGODB_URI` variables) and run serially. No production scripts or
production database were used.

| Check | Baseline (`00b581b`) | After |
| --- | --- | --- |
| `npm test -- --runInBand` | 127 suites, 1,851 tests passed | 128 suites, 1,903 tests passed |
| `npx tsc --noEmit -p tsconfig.json` | Passed | Passed |
| `npm run build` | Passed | Passed |
| Characterization specs on original services | 2 suites, 99 tests passed | Included in focused and full runs |
| Focused presence/teacher/staff suites | — | 18 suites, 388 tests passed |
| Production build excludes `dist/scripts` | BE-2 already implemented | Confirmed absent |

Screenshots: not applicable to this backend extraction.

## Bugs found (not fixed here)

- `src/teacher-attendance/teacher-attendance.controller.ts:123`: the Swagger
  `@ApiQuery` for `GET teacher-attendance/absence-excuses` lists `status` as
  `pending | accepted | rejected` only. The DTO accepts `marked_present` and
  the service filters by it, so a client generated from the OpenAPI document
  cannot ask for closed-as-present excuses. This affects documentation only;
  the endpoint works.
- The staff reviewer-name fallback to `username` never fires in practice,
  because `JwtStrategy.validate` does not copy `username` onto the request
  user. `AuthService.displayName` already falls back to the username when it
  signs `name`, and a token signed without `name` stamps `''` on both sides. The profile
  and tests keep the difference as it is written; whether to remove or fix it
  is the owner's call.
- Duplicate schema-index warnings occurred in the baseline and are outside
  this change.

## Remaining X-1 work

X-1c: share check-in, check-out and late-minute orchestration, with the
person-specific configuration and every API response kept as they are. The
two `pendingDays` implementations (which unexplained days to ask about) are
still parallel, and can move with X-1c or follow it.
