/**
 * The states an absence excuse or a late reason moves through, kept once for
 * teacher and staff.
 *
 * No imports on purpose: schemas and DTOs read these while their classes are
 * being defined, so this file must not pull anything back into them.
 */

/**
 * Where an absence excuse stands with the school.
 *
 * 'marked_present' is the school's answer to "I was not absent": she was on a
 * trip with the students, or present and forgot to check in. Accepting that
 * as an excuse would record an excused absence for a day she worked, so the
 * school records her attendance instead and the excuse is closed this way.
 */
export const EXCUSE_STATUSES = ['pending', 'accepted', 'rejected', 'marked_present'] as const;
export type ExcuseStatus = (typeof EXCUSE_STATUSES)[number];

/** What a reviewer may rule, on an absence excuse or on a late reason. */
export const REVIEW_VERDICTS = ['accepted', 'rejected'] as const;
export type ReviewVerdict = (typeof REVIEW_VERDICTS)[number];

/** A late reason's stored state. A lateness nobody explained keeps null. */
export const LATE_REASON_STATUSES = ['pending', 'accepted', 'rejected'] as const;
export type LateReasonStatus = (typeof LATE_REASON_STATUSES)[number];

/**
 * The late-reason queue's filters. 'missing' is a lateness with no reason at
 * all: it matches none of the stored states, and is the one a director most
 * often wants to chase.
 */
export const LATE_REASON_QUEUE_STATUSES = ['pending', 'accepted', 'rejected', 'missing'] as const;
export type LateReasonQueueStatus = (typeof LATE_REASON_QUEUE_STATUSES)[number];
