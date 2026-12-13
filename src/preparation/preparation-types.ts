import { Schema, Types } from 'mongoose';
import { Preparation } from './schemas/preparation.schema';
import { Lecture } from '../lectures/schemas/lecture.schema';
import { UpdatePreparationDto } from './dto/update-preparation.dto';

export interface PreparationActor {
  role?: string;
  userId?: string;
  name?: string;
  email?: string;
}

export interface PreparationRequest {
  protocol?: string;
  host?: string;
  user?: PreparationActor;
}

export type PreparationId = string | Types.ObjectId | Schema.Types.ObjectId;

export interface PreparationPerson {
  _id: PreparationId;
  name?: string;
  email?: string;
}

export interface PreparationClass {
  _id: PreparationId;
  name?: string;
  academicYearId?: PreparationId;
  gender?: string;
  roomNumber?: string;
}

export interface PreparationOffering {
  _id: PreparationId;
  subjectId?: {
    _id?: PreparationId;
    subjectName?: string;
    isActivity?: boolean;
  };
  gradeLevelId?: { _id?: PreparationId; name?: string };
}

/** Friday's archive replaces lecture references with snapshots. */
export interface PreparationLecture {
  _id?: PreparationId;
  classId?: PreparationId | PreparationClass;
  dayOfWeek?: string;
}

export type PreparationFile = Preparation['files'][number] & { url?: string };

/** The existing update path normalizes weekOf on the caller's DTO in place. */
export type PreparationChanges = Omit<UpdatePreparationDto, 'weekOf'> & {
  weekOf?: string | Date;
  subject?: Preparation['subject'];
  classId?: Preparation['classId'];
  termId?: Preparation['termId'];
  isWeekEstimated?: boolean;
  files?: PreparationFile[];
};

export type PreparationRecord = Omit<
  Preparation,
  'lecture' | 'subject' | 'submittedBy' | 'classId' | 'files'
> & {
  _id: Types.ObjectId;
  lecture: PreparationId | PreparationLecture;
  subject: PreparationId | PreparationOffering;
  submittedBy: PreparationId | PreparationPerson;
  classId: PreparationId | PreparationClass;
  files: PreparationFile[];
};

export type PreparationPresentation = Omit<PreparationRecord, 'weekOf'> & {
  weekOf: Date | string;
  lessonDate?: string;
  roomNumber?: string;
  gender?: string;
  class?: PreparationClass;
};

export type SerializedPreparation = Omit<PreparationPresentation, 'weekOf'> & {
  weekOf: string;
};

export type WeeklyLecture = Omit<
  Lecture,
  'classId' | 'subjectOfferingId' | 'teacherId'
> & {
  _id: Types.ObjectId;
  classId: PreparationClass;
  subjectOfferingId: PreparationOffering;
  teacherId?: PreparationPerson;
};

export interface PreparationTeacherSummary {
  teacher: { _id: string; name: string };
  total: number;
  submitted: number;
  missing: number;
}
