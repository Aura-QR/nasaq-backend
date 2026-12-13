# BE-5 — Split PreparationService by responsibility

Continued from the unfinished preparation extraction at `f5ae70b` on 13 December
2026. Work remains on `main` at the user's explicit request. The user authorized
committing this verified preparation checkpoint before starting the timetable
refactor. No push or deployment is part of this change.

## What moved

- `preparation.service.ts` keeps all ten public methods and the existing four
  injected dependencies. It delegates to the components below, following the
  composition pattern already used for exams, duty and attendance.
- `preparation-authoring.service.ts`: single and bulk creation, upload copies and
  temporary-file cleanup.
- `preparation-queries.service.ts`: filtering, pagination and individual reads,
  including student projections.
- `preparation-weekly.service.ts`: timetable slots, missing preparations and
  teacher coverage summaries.
- `preparation-updates.service.ts`: review outcomes, edits, deletion and files.
- `preparation-rules.ts`: mutation permissions, review resets, file moves,
  response presentation and lecture-reference handling.
- `preparation-types.ts`: request actors, uploaded files, populated references,
  archived snapshots and mutable update fields. The extracted files contain no
  explicit `any` annotations or `as any` casts (BE-7).

Every extracted file is below 600 lines. Controllers, schemas, routes, DTO
validation and module wiring are unchanged. Dependencies are resolved through
the facade at use time, preserving existing tests that replace a dependency.

## Behaviour

No intended user-visible or API change. Arabic messages, school and teacher
scoping, review transitions, file ownership, archived lecture snapshots,
completion counts and pagination retain their existing behaviour. The update
path still normalizes the caller's DTO in place.

Four additional characterization tests cover successful file removal, the exact
missing-file error, the cross-device upload fallback (`EXDEV`) and propagation
of other filesystem errors. All 60 preparation tests, including these additions,
were run against the committed monolithic service before verifying the facade.

## Verification

Baseline source: `f5ae70b`. All database tests use local MongoDB and run serially.
`NODE_ENV=test`, `MONGODB_URI`, `TEST_MONGODB_URI` and the feature-specific test
MongoDB environment variables were explicitly set to local test databases.

| Check | Baseline | After |
| --- | --- | --- |
| `npm test -- --runInBand` | 125 suites, 1,788 tests passed | 125 suites, 1,792 tests passed |
| `npx tsc --noEmit -p tsconfig.json` | Passed | Passed |
| `npm run build` | Passed | Passed |
| Additional characterization tests on original service | 1 suite, 60 tests passed | Included in full suite |
| Production build excludes `dist/scripts` | Already implemented by BE-2 | Confirmed absent |

Screenshots: not applicable to this backend-only extraction.

## Bugs found (not fixed here)

No new bugs identified during this extraction. Existing schema-index warnings
also occurred in the baseline and remain outside this change.

## Remaining work in the supplied refactor plan

The timetable generator remains under BE-5. Teacher and staff attendance belong
to X-1 and should be handled in its prescribed sequence. BE-7 remains ongoing
when those services are split. This change does not claim completion of those
remaining items.
