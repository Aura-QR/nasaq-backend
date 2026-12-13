import { BadRequestException } from '@nestjs/common';
import { Types } from 'mongoose';

/**
 * Throws a 400 unless `id` is a valid ObjectId.
 *
 * The message is part of the API contract, so the wording each service had
 * when it kept its own copy is preserved, down to the name it passes:
 *
 *   validateObjectId(id)                      → «صيغة المعرف غير صحيحة»
 *   validateObjectId(id, 'الطالب')            → «صيغة الطالب غير صحيحة»
 *   validateObjectId(id, 'معرف exam')         → «صيغة معرف exam غير صحيحة»
 *   validateObjectId(id, 'Student ID', { showValue: true })
 *                                             → «صيغة Student ID غير صحيحة: <id>»
 */
export function validateObjectId(id: string, name = 'المعرف', options: { showValue?: boolean } = {}): void {
  if (!Types.ObjectId.isValid(id)) {
    const value = options.showValue ? `: ${id}` : '';
    throw new BadRequestException(`صيغة ${name} غير صحيحة${value}`);
  }
}
