# BE-5 — Split TimetableService by responsibility

Baseline: `3f7ddc7`, the preparation checkpoint committed on `main` at the user's
request on 13 December 2026. The timetable work also stays on `main`, as requested.
No push or deployment is included.

## What moved

- `timetable.service.ts` remains the public facade. Its seven public methods,
  eleven injected models, optional substitution model and existing type exports
  remain available to callers. Controllers and module wiring are unchanged.
- `timetable-capacity.service.ts` resolves school, stage and per-class capacity.
- `timetable-requirements.service.ts` expands teaching plans, resolves pinned and
  shared assignments, and traces assignment diagnostics.
- `timetable-feasibility.service.ts` reports class and teacher capacity problems.
- `timetable-generation.service.ts` coordinates preview and commit decisions.
- `timetable-search.service.ts` contains the existing bounded search, including
  teacher availability, occupied cells, scoring and backtracking.
- `timetable-persistence.service.ts` checks future cover assignments before
  replacement and retains the existing per-lecture write and failure reporting.
- `timetable-rules.ts` holds teacher blocks, class-plan checks and grid rendering.
- `timetable-types.ts` and `timetable-dependencies.ts` describe the projected rows,
  placements, capacities, diagnostics and component dependencies.

The facade follows the composition pattern already used for preparation, exams,
duty and attendance. Internal calls to public methods still go through the
facade; model dependencies are resolved at use time. Existing tests that replace
models or construct the service directly keep working.

All new files are below 400 lines. The moved code has no explicit `any`
annotations or `as any` casts (BE-7).

## Behaviour

No intended API or database behaviour change. Preview responses, grid order,
stage-specific day lengths, teacher resolution, constraint checks, skip/replace
decisions, cover safeguards, write order, messages and partial write-failure
reports retain their previous behaviour. No notification logic was changed.

The search keeps its 200,000-step budget, six-candidate backtracking limit,
deterministic tiebreaks and soft daily-subject preferences. Failed planning still
prevents commit; database write errors still preserve earlier successful writes
and allow later writes, as before.

Four additional characterization cases pin the complete unstaffed preview
response, exact missing-term error, duplicate-key failure report and generic
write-failure report. The 96 timetable/stage-capacity tests passed against the
original service before extraction and against the facade after extraction.

## Verification

All database tests use local MongoDB and run serially. `NODE_ENV=test`,
`MONGODB_URI`, `TEST_MONGODB_URI` and feature-specific test MongoDB variables were
explicitly set to local test databases.

| Check | Baseline | After |
| --- | --- | --- |
| `npm test -- --runInBand` | 125 suites, 1,792 tests passed | Pending |
| `npx tsc --noEmit -p tsconfig.json` | Passed | Passed during focused verification; final check pending |
| `npm run build` | Passed | Pending |
| Timetable and stage-capacity suites, including new cases | 2 suites, 96 tests passed on original service | 2 suites, 96 tests passed |
| Production build excludes `dist/scripts` | Already implemented by BE-2 | Pending |

Screenshots: not applicable to this backend refactor.

## Bugs found (not fixed here)

- `src/lectures/timetable-generation.service.ts`, failed-write diagnostic: every
  database write failure is described as a slot conflict, including errors whose
  code is not `11000`. For example, a generic write error retains its original
  reason inside `failures` while the top-level message still claims a conflict.
  The generic failure characterization test pins this existing response; changing
  it belongs in a separate bug fix.
- Duplicate schema-index warnings also occurred in the baseline and were not
  changed in this refactor.

## Remaining plan

The listed BE-5 services have now been split, with teacher and staff attendance
reserved for X-1. X-1 starts with shared rate and period calculations, followed
by excuse status rules, then check-in/out and late minutes. BE-7 continues as
those services are split.
