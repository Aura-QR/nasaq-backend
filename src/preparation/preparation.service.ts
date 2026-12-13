import { Injectable } from '@nestjs/common';
import { InjectModel } from '@nestjs/mongoose';
import { Model } from 'mongoose';
import { Preparation } from './schemas/preparation.schema';
import { Lecture } from '../lectures/schemas/lecture.schema';
import { Teacher } from '../teachers/schemas/teacher.schema';
import { PreparationContentService } from './preparation-content.service';
import { PreparationRules, PreparationDeps } from './preparation-rules';
import { PreparationAuthoringService } from './preparation-authoring.service';
import { PreparationQueriesService } from './preparation-queries.service';
import { PreparationWeeklyService } from './preparation-weekly.service';
import { PreparationUpdatesService } from './preparation-updates.service';

/** Keeps the existing API and injected dependencies while delegating each responsibility. */
@Injectable()
export class PreparationService {
  private readonly authoring: PreparationAuthoringService;
  private readonly queries: PreparationQueriesService;
  private readonly weekly: PreparationWeeklyService;
  private readonly updates: PreparationUpdatesService;

  constructor(
    @InjectModel(Preparation.name)
    private readonly preparationModel: Model<Preparation>,
    @InjectModel(Lecture.name) private readonly lectureModel: Model<Lecture>,
    @InjectModel(Teacher.name) private readonly teacherModel: Model<Teacher>,
    private readonly content: PreparationContentService,
  ) {
    // Resolve dependencies at use time so replacements reach every component.
    const deps = (): PreparationDeps => ({
      preparationModel: this.preparationModel,
      lectureModel: this.lectureModel,
      teacherModel: this.teacherModel,
      content: this.content,
    });
    const rules = new PreparationRules(deps);
    this.authoring = new PreparationAuthoringService(deps, rules);
    this.queries = new PreparationQueriesService(deps, rules);
    this.weekly = new PreparationWeeklyService(deps, rules);
    this.updates = new PreparationUpdatesService(deps, rules);
  }

  create(
    ...args: Parameters<PreparationAuthoringService['create']>
  ): ReturnType<PreparationAuthoringService['create']> {
    return this.authoring.create(...args);
  }

  createBulk(
    ...args: Parameters<PreparationAuthoringService['createBulk']>
  ): ReturnType<PreparationAuthoringService['createBulk']> {
    return this.authoring.createBulk(...args);
  }

  filtering(
    ...args: Parameters<PreparationQueriesService['filtering']>
  ): ReturnType<PreparationQueriesService['filtering']> {
    return this.queries.filtering(...args);
  }

  findOne(
    ...args: Parameters<PreparationQueriesService['findOne']>
  ): ReturnType<PreparationQueriesService['findOne']> {
    return this.queries.findOne(...args);
  }

  getWeekly(
    ...args: Parameters<PreparationWeeklyService['getWeekly']>
  ): ReturnType<PreparationWeeklyService['getWeekly']> {
    return this.weekly.getWeekly(...args);
  }

  review(
    ...args: Parameters<PreparationUpdatesService['review']>
  ): ReturnType<PreparationUpdatesService['review']> {
    return this.updates.review(...args);
  }

  update(
    ...args: Parameters<PreparationUpdatesService['update']>
  ): ReturnType<PreparationUpdatesService['update']> {
    return this.updates.update(...args);
  }

  delete(
    ...args: Parameters<PreparationUpdatesService['delete']>
  ): ReturnType<PreparationUpdatesService['delete']> {
    return this.updates.delete(...args);
  }

  addFiles(
    ...args: Parameters<PreparationUpdatesService['addFiles']>
  ): ReturnType<PreparationUpdatesService['addFiles']> {
    return this.updates.addFiles(...args);
  }

  removeFile(
    ...args: Parameters<PreparationUpdatesService['removeFile']>
  ): ReturnType<PreparationUpdatesService['removeFile']> {
    return this.updates.removeFile(...args);
  }
}
