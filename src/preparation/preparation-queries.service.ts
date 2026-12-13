import { PreparationActor, PreparationRequest } from './preparation-types';
import {
  NotFoundException,
  ForbiddenException,
  BadRequestException,
} from '@nestjs/common';
import { FilterQuery, Types } from 'mongoose';
import { Preparation } from './schemas/preparation.schema';
import { PreparationPerson } from './preparation-types';
import { PaginationDto } from 'src/pagination/dto/pagination.dto';
import { getPagination } from 'src/pagination/common/paginationUtils';
import {
  isPreparationComplete,
  completionGapMessages,
} from './preparation-completion';
import { startOfWeek } from './utils/week.util';
import { PreparationRules, PreparationDeps } from './preparation-rules';

/**
 * Query keys `GET /preparation` understands. Anything else is a client bug,
 * and used to be answered with an empty 200 — which reads as "no results"
 * when it actually means "I have no such field". The frontend grew a whole
 * fallback chain around that (`teacherId` → `lectureId` → `lecture`), so the
 * aliases below are kept working rather than rejected.
 */
const FILTER_ALIASES: Record<string, string> = {
  teacherId: 'submittedBy',
  lectureId: 'lecture',
};

const TEXT_FILTERS = ['name', 'lessonTitle'];

const EXACT_FILTERS = [
  'lecture',
  'subject',
  'submittedBy',
  'classId',
  'termId',
  'reviewStatus',
];

const WEEK_FILTERS = ['weekOf', 'weekFrom', 'weekTo'];

const IGNORED_KEYS = ['page', 'limit'];

const ALLOWED_FILTERS = [
  ...TEXT_FILTERS,
  ...EXACT_FILTERS,
  ...WEEK_FILTERS,
  ...Object.keys(FILTER_ALIASES),
];

/** Filtered and individual preparation reads, including student projections. */
export class PreparationQueriesService {
  constructor(
    private readonly deps: () => PreparationDeps,
    private readonly rules: PreparationRules,
  ) {}
  private get preparationModel() {
    return this.deps().preparationModel;
  }
  private get content() {
    return this.deps().content;
  }

  /**
   * Turns query params into a Mongo filter, rejecting anything it does not
   * understand.
   *
   * The previous version assigned every unrecognised key straight into the
   * query (`query[key] = value`), so `?classId=x` — a field that does not
   * exist on this collection — matched nothing and came back as a cheerful
   * empty 200. "No results" and "no such filter" are very different answers.
   */
  private buildFilterQuery(
    filters: Record<string, unknown>,
    user?: PreparationActor,
  ) {
    const query: FilterQuery<Preparation> = {};
    const unknown: string[] = [];

    for (const [rawKey, value] of Object.entries(filters || {})) {
      if (value === undefined || value === null || value === '') continue;
      if (IGNORED_KEYS.includes(rawKey)) continue;

      if (!ALLOWED_FILTERS.includes(rawKey)) {
        unknown.push(rawKey);
        continue;
      }

      const key = FILTER_ALIASES[rawKey] ?? rawKey;
      const stringValue = String(value);

      if (TEXT_FILTERS.includes(key)) {
        query[key] = { $regex: stringValue, $options: 'i' };
      } else if (key === 'weekOf') {
        // Any day inside the week resolves to the same anchor, so the client
        // can send whatever date the user picked.
        query.weekOf = startOfWeek(stringValue);
      } else if (key === 'weekFrom' || key === 'weekTo') {
        query.weekOf = query.weekOf ?? {};
        if (typeof query.weekOf !== 'object' || query.weekOf instanceof Date) {
          // An exact weekOf was already given; a range on top of it is a
          // contradiction, so let the exact one win rather than build a
          // filter that silently matches nothing.
          continue;
        }
        query.weekOf[key === 'weekFrom' ? '$gte' : '$lte'] = startOfWeek(
          stringValue,
          key,
        );
      } else {
        query[key] = stringValue;
      }
    }

    if (unknown.length > 0) {
      throw new BadRequestException(
        `فلتر غير معروف: ${unknown.join(', ')}. الفلاتر المتاحة: ${ALLOWED_FILTERS.join(', ')}`,
      );
    }

    // A teacher only ever sees their own, whatever they asked for.
    if (user?.role === 'TEACHER') {
      query.submittedBy = user.userId;
    }

    return query;
  }

  async filtering(
    filters: Record<string, unknown>,
    pagination: PaginationDto = {},
    user?: PreparationActor,
    req?: PreparationRequest,
  ) {
    const query = this.buildFilterQuery(filters, user);

    if (user?.role === 'STUDENT') {
      const scoped = { $and: [query, await this.content.studentFilter(user)] };
      const totalDocs = await this.preparationModel.countDocuments(scoped);
      const page = getPagination(pagination.page, pagination.limit, totalDocs);
      let rowsQuery = this.preparationModel
        .find(scoped)
        .sort({ createdAt: -1 });
      const paginated =
        pagination.page !== undefined || pagination.limit !== undefined;
      if (paginated) rowsQuery = rowsQuery.skip(page.skip).limit(page.limit);
      const data = (await rowsQuery).map((row) =>
        this.content.studentProjection(row),
      );
      return paginated
        ? { data, totalDocs, totalPages: page.totalPages }
        : data;
    }

    const total = await this.preparationModel.countDocuments(query).exec();

    const paginationMate = getPagination(
      pagination.page,
      pagination.limit,
      total,
    );

    const isPaginationRequested =
      pagination.page !== undefined || pagination.limit !== undefined;

    let preparationsQuery = this.preparationModel
      .find(query)
      .sort({ createdAt: -1 })
      .populate('submittedBy', 'name email')
      // The row stores classId precisely so the class survives the archiving
      // cron. Not resolving it here threw that away and left the column blank.
      .populate('classId', 'name roomNumber gender academicYearId');

    if (isPaginationRequested) {
      preparationsQuery = preparationsQuery
        .skip(paginationMate.skip)
        .limit(paginationMate.limit);
    }

    const preparations = await preparationsQuery.exec();

    //only populate lecture/subject for docs that still have ObjectId refs (not yet cleaned by cron)
    const toPopulate = preparations.filter(
      (p) =>
        Types.ObjectId.isValid(p.lecture as unknown as Types.ObjectId) &&
        String(p.lecture).length === 24,
    );
    if (toPopulate.length > 0) {
      await this.preparationModel.populate(toPopulate, [
        {
          path: 'lecture',
          populate: {
            path: 'classId',
            select: 'name academicYearId roomNumber gender',
          },
        },
        { path: 'subject', populate: { path: 'subjectId' } },
      ]);
    }
    const toPopulateSubject = preparations.filter(
      (p) =>
        !toPopulate.includes(p) &&
        Types.ObjectId.isValid(p.subject as unknown as Types.ObjectId) &&
        String(p.subject).length === 24,
    );
    if (toPopulateSubject.length > 0) {
      await this.preparationModel.populate(toPopulateSubject, [
        { path: 'subject', populate: { path: 'subjectId' } },
      ]);
    }
    const totalDocs = paginationMate.total;
    const totalPages = paginationMate.totalPages;

    const baseUrl =
      req?.protocol && req?.host ? `${req.protocol}://${req.host}` : '';

    /*
     * `isComplete` answers the only question the teacher's screens ask of a
     * row: is this finished, or is it still a draft? It is the same rule
     * `submit()` enforces. Reporting it here is what lets those pages stop
     * fetching every preparation individually to work it out for themselves.
     */
    const counts = await this.content.resourceCounts(
      preparations.map((preparation) => preparation._id),
    );
    const preparationsWithUrls = preparations.map((preparation) => {
      const resourcesCount = counts.get(String(preparation._id)) ?? 0;
      return {
        ...this.rules.addUrlsToFiles(preparation, baseUrl),
        // The row shows "٣ تكليف" and the page has no other way to know: list
        // rows do not carry `resources`. It is the same count `isComplete`
        // was computed from, so it costs nothing to say it out loud.
        resourcesCount,
        isComplete: isPreparationComplete(preparation, resourcesCount),
        // Not just "unfinished" but which of the four requirements is
        // missing, so the list can say why rather than show a bare mark.
        completionGaps: completionGapMessages(preparation, resourcesCount),
      };
    });

    if (isPaginationRequested) {
      return {
        data: preparationsWithUrls,
        totalDocs,
        totalPages,
      };
    }

    return preparationsWithUrls;
  }

  async findOne(id: string, req?: PreparationRequest) {
    if (req?.user?.role === 'STUDENT')
      return this.content.studentView(id, req.user);
    const preparation = await this.preparationModel
      .findById(id)
      .populate('submittedBy', 'name email')
      .populate('lessonId')
      .populate('digitalContentIds')
      .exec();
    if (!preparation) {
      throw new NotFoundException(`التحضير ذو المعرف ${id} غير موجود`);
    }

    if (
      req?.user?.role === 'TEACHER' &&
      String(
        (preparation.submittedBy as unknown as PreparationPerson)?._id ??
          preparation.submittedBy,
      ) !== String(req.user.userId)
    )
      throw new ForbiddenException();

    //only populate lecture/subject if they are still ObjectId refs
    if (
      Types.ObjectId.isValid(
        preparation.lecture as unknown as Types.ObjectId,
      ) &&
      String(preparation.lecture).length === 24
    ) {
      await this.preparationModel.populate(preparation, [
        {
          path: 'lecture',
          populate: {
            path: 'classId',
            select: 'name academicYearId roomNumber gender',
          },
        },
      ]);
    }
    if (
      Types.ObjectId.isValid(
        preparation.subject as unknown as Types.ObjectId,
      ) &&
      String(preparation.subject).length === 24
    ) {
      await this.preparationModel.populate(preparation, [
        { path: 'subject', populate: { path: 'subjectId' } },
      ]);
    }

    const baseUrl =
      req?.protocol && req?.host ? `${req.protocol}://${req.host}` : '';
    const preparationWithUrls = this.rules.addUrlsToFiles(preparation, baseUrl);
    const details = await this.content.details(id);

    /*
     * Why this row is not finished, in the teacher's words.
     *
     * Opening a preparation showed the form and nothing else, so a row that
     * was saved but empty — no lesson picked, no objectives, no digital
     * content — looked identical to a finished one. The schedule marked it
     * missing, the teacher saw a saved preparation, and the disagreement read
     * as a broken system rather than an unfinished form.
     *
     * The rule is the same one submit() enforces; this only says it out loud.
     */
    const resourcesCount = details.resourcesCount ?? 0;

    return {
      ...preparationWithUrls,
      ...details,
      isComplete: isPreparationComplete(preparationWithUrls, resourcesCount),
      completionGaps: completionGapMessages(
        preparationWithUrls,
        resourcesCount,
      ),
    };
  }
}
