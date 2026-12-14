# BE-4 follow-up — Shared financial section payment and record-lookup helpers

Baseline: `bfc2b0a` on 14 December 2026 (`X-1d-c` committed on `main`). Work continues
on `main` at the user's request. No push or deployment is included.

## What moved

`src/financial/section-payments.ts` extracts the near-identical section logic
previously copied across `bus.service.ts`, `trip.service.ts`, and
`financial-record.service.ts`:

- **Record lookup (`buildStudentRecordQuery`, `findStudentRecordOrThrow`)**:
  validates `studentId` and optional `academicYearId` via `validateObjectId`,
  fetches the latest `StudentFinancialRecord`, and throws `NotFoundException`
  (`لا يوجد سجل مالي لهذا الطالب`) when absent. Replaces `BusService.getRecord`,
  `TripService.getRecord`, and the repeated query/lookup in
  `FinancialRecordService` (`payTuition`, `refundTuition`,
  `switchTuitionInstallmentPlan`).
- **Installment payment (`applyInstallmentPayment`)**: locates the installment,
  enforces not-already-paid and positive remaining-balance checks with the
  exact Arabic messages, appends the `'payment'` entry, updates `paidAmount`,
  installment `status`, `section.totalPaid`, and `section.status`. Replaces the
  identical logic in `BusService.pay`, `TripService.pay`, and
  `FinancialRecordService.payTuition`.
- **Installment refund (`applyInstallmentRefund`)**: locates the installment,
  enforces `paidAmount > 0` and `1..paidAmount` bounds with the exact Arabic
  messages, appends the `'refund'` entry (defaulting `paidAt` to now when
  `refundedAt` is omitted), decrements `paidAmount`, and updates installment and
  section status/totals. Replaces the identical logic in `BusService.refund`,
  `TripService.refund`, and `FinancialRecordService.refundTuition`.
- **Fee status & payment presence (`computeSectionFeeStatus`, `hasAnySectionPayment`)**:
  shared status rollup (`FinancialRecordService.computeFeeStatus` delegates to
  `computeSectionFeeStatus` so existing callers keep working) and section-level
  payment-history check (`BusService.hasAnyBusPayment` and
  `FinancialRecordService.switchTuitionInstallmentPlan`).

Controllers, routes, DTOs, schemas, module wiring, queries, and tenant scoping
are unchanged.

The extracted helper has zero `: any` annotations or `as any` casts (BE-7).

| File | Before | After | Lines with `any` |
| --- | --- | --- | --- |
| `bus.service.ts` | 356 | 284 | 14 → 11 |
| `trip.service.ts` | 425 | 365 | 27 → 18 |
| `financial-record.service.ts` | 995 | 912 | 60 → 55 |
| `section-payments.ts` (new) | — | 175 | 0 |

## Behaviour preserved

| Concern | Tuition (`FinancialRecordService`) | Bus (`BusService`) | Trip (`TripService`) |
| --- | --- | --- | --- |
| Pre-payment / pre-refund guard | None (always present on record) | `record.bus.enrolled` must be true (`الطالب غير مسجل في خدمة الباص`) | `validateObjectId(tripId, 'الرحلة')` before record lookup; trip must exist (`الرحلة غير موجودة`) |
| Missing record error | 404 `لا يوجد سجل مالي لهذا الطالب` | Same | Same |
| Missing installment error | 404 `القسط رقم N غير موجود` | Same | Same |
| Already paid / amount error | 400 `القسط رقم N تم سداده بالفعل` / `المبلغ يجب أن يكون بين 1 و R جنيه (المتبقي من القسط)` | Same | Same |
| Refund guard & amount error | 400 `لا توجد مدفوعات مسجلة على القسط رقم N لاستردادها` / `المبلغ المسترد يجب أن يكون بين 1 و P جنيه (المبلغ المدفوع حالياً من القسط)` | Same | Same |
| Payment-presence guard | Blocks `switchTuitionInstallmentPlan` if any payment entry exists | Blocks `switchPlan` / plan change on `enroll` if any payment entry exists | — |
| Success messages | `تم تسجيل دفعة القسط بنجاح` / `تم تسجيل استرداد المبلغ بنجاح` | `تم تسجيل دفعة الباص بنجاح` / `تم تسجيل استرداد مبلغ الباص بنجاح` | `تم تسجيل دفعة الرحلة بنجاح` / `تم تسجيل استرداد مبلغ الرحلة بنجاح` |

A new suite, `section-payments.characterization.spec.ts` (18 tests), pins all
shared validation, error texts, status rollups, and section-specific guards
across all three services. It passed against the untouched services before
anything moved.

## Verification

Database tests use explicitly configured local MongoDB test databases
(`NODE_ENV=test`, `MONGODB_URI`, `TEST_MONGODB_URI`, and the feature-specific
`TEST_*_MONGODB_URI` variables) and run serially. No production scripts or
production database were used.

| Check | Baseline (`bfc2b0a`) | After |
| --- | --- | --- |
| `npx jest --runInBand` | 132 suites, 2,043 tests passed | 133 suites, 2,061 tests passed |
| `npx tsc --noEmit -p tsconfig.json` | Passed | Passed |
| `npm run build` | Passed (`dist/scripts` absent) | Passed (`dist/scripts` absent) |
| New characterization suite on original services | 1 suite, 18 tests passed | Included in financial and full runs |
| Focused `src/financial/` suites | — | 12 suites, 112 tests passed |
| `npx eslint` (excluding `prettier/prettier`) | — | Clean (0 errors, 0 warnings) |

## Bugs found

No new bugs were discovered in this extraction. Duplicate Mongoose schema-index
warnings (`userId`, `slug`) occurred in the baseline and are outside this
change.

## Remaining work

- **BE-7**: ongoing typing of code moved during refactors (no standalone sweeps).
