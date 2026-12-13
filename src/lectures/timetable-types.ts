import { Schema, Types } from 'mongoose';

export type TimetableId = string | Types.ObjectId | Schema.Types.ObjectId;

/** One class's need for one subject, and who is expected to teach it. */
export interface Requirement {
  classId: string;
  className: string;
  subjectOfferingId: string;
  subjectName: string;
  gradeLevelId: string;
  teacherId: string | null;
  teacherName: string | null;
  periodsPerWeek: number;
  slotPreference?: string;
  assignedInOtherTerm?: string | null;
}

export type ProblemType =
  | 'no_working_days'
  | 'nothing_planned'
  | 'class_underfilled'
  | 'class_overbooked'
  | 'unstaffed_excluded'
  | 'teacher_overloaded'
  | 'subject_unassigned'
  | 'assignment_shared'
  | 'no_slot_left'
  | 'search_exhausted'
  | 'assignment_wrong_term'
  | 'assignment_pinned_elsewhere'
  | 'assignment_pin_conflict';

export interface Problem {
  type: ProblemType;
  message: string;
  blocking: boolean;
  [key: string]: unknown;
}

export interface Placement {
  classId: string;
  className: string;
  subjectOfferingId: string;
  subjectName: string;
  teacherId: string | null;
  teacherName: string | null;
  dayOfWeek: string;
  slot: number;
}

export interface TimetableCapacity {
  workingDays: string[];
  periodsPerDay: number;
  periodsByDay: Record<string, number>;
  maxPeriodsPerDay: number;
  slotsPerWeek: number;
  uniformWeek: boolean;
  scheduleConfigured: boolean;
}

export interface ClassCapacities {
  byClass: Map<string, TimetableCapacity>;
  school: TimetableCapacity;
}

/** Projected database rows; no schema or persisted field changes. */
export interface TimetableClass {
  _id: TimetableId;
  classId?: string;
  name: string;
  gradeLevelId: TimetableId;
  roomNumber?: string;
}

export interface TimetableTerm {
  _id: TimetableId;
  academicYearId: TimetableId;
  name?: string;
  order?: number;
}

export interface TimetableSubject {
  _id?: TimetableId;
  subjectName?: string;
}

export interface TimetableOffering {
  _id: TimetableId;
  subjectId: TimetableSubject;
  gradeLevelId: TimetableId;
  periodsPerWeek: number;
  slotPreference?: string;
}

export interface OtherTermOffering {
  _id: TimetableId;
  subjectId: TimetableId;
  gradeLevelId: TimetableId;
  termId?: { _id: TimetableId; name?: string };
}

export interface TimetableTeacher {
  _id: TimetableId;
  name: string;
  specialization?: string;
}

export interface TraceAssignment {
  _id: TimetableId;
  teacherId?: TimetableTeacher;
  classId?: TimetableId;
  subjectOfferingId?: {
    _id: TimetableId;
    subjectId?: TimetableSubject;
    gradeLevelId?: { _id: TimetableId; name?: string };
    termId?: { _id: TimetableId; name?: string };
  };
}

export interface OfferingAssignments {
  pinned: Map<string, string>;
  open: string[];
}

export interface ConflictingPin {
  subjectOfferingId: string;
  classId: string;
  teacherIds: string[];
}

export interface StrayPin {
  subjectOfferingId: string;
  subjectName: string;
  classId: string;
  teacherId: string;
}

export interface BuiltRequirements {
  term: TimetableTerm;
  classes: TimetableClass[];
  offerings: TimetableOffering[];
  requirements: Requirement[];
  sharedOfferings: { offering: TimetableOffering; teacherIds: string[] }[];
  teacherById: Map<string, TimetableTeacher>;
  byOffering: Map<string, OfferingAssignments>;
  conflictingPins: ConflictingPin[];
  strayPins: StrayPin[];
}

export interface ExistingLecture {
  _id: TimetableId;
  classId: TimetableId;
  teacherId?: TimetableId;
  dayOfWeek: string;
  slot: number;
}

export interface TimetableWriteFailure {
  className: string;
  subjectName: string;
  dayOfWeek: string;
  slot: number;
  reason: string;
}

/** Calls stay routed through the facade, including overrides in existing tests. */
export interface TimetableOperations {
  getCapacity(
    schoolId: TimetableId,
    stageId?: TimetableId,
  ): Promise<TimetableCapacity>;
  getCapacityByClass(
    schoolId: TimetableId,
    classIds: string[],
  ): Promise<ClassCapacities>;
  buildRequirements(
    termId: string,
    classIds?: string[],
  ): Promise<BuiltRequirements>;
  loadTeacherBlocks(termId: string): Promise<Set<string>>;
}
