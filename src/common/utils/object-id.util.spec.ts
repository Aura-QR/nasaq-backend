import { BadRequestException } from '@nestjs/common';
import { Types } from 'mongoose';
import { validateObjectId } from './object-id.util';

function thrown(run: () => void): unknown {
  try {
    run();
  } catch (error) {
    return error;
  }
  return undefined;
}

describe('validateObjectId', () => {
  it.each([new Types.ObjectId().toHexString(), '507f1f77bcf86cd799439011'])('accepts %s', (id) => {
    expect(() => validateObjectId(id)).not.toThrow();
    expect(() => validateObjectId(id, 'الطالب', { showValue: true })).not.toThrow();
  });

  // The four wordings the services' own copies used; each is part of the API's error text.
  it.each([
    [() => validateObjectId('bad'), 'صيغة المعرف غير صحيحة'],
    [() => validateObjectId('bad', 'الطالب'), 'صيغة الطالب غير صحيحة'],
    [() => validateObjectId('bad', 'معرف exam'), 'صيغة معرف exam غير صحيحة'],
    [() => validateObjectId('bad', 'Student ID', { showValue: true }), 'صيغة Student ID غير صحيحة: bad'],
    [() => validateObjectId(undefined, 'Student ID', { showValue: true }), 'صيغة Student ID غير صحيحة: undefined'],
  ])('throws a 400 with the exact message (%#)', (run, message) => {
    const error = thrown(run);

    expect(error).toBeInstanceOf(BadRequestException);
    expect((error as BadRequestException).getResponse()).toEqual({
      statusCode: 400,
      message,
      error: 'Bad Request',
    });
  });

  it.each([undefined, null, '', '123', 'zzzzzzzzzzzzzzzzzzzzzzzz'])('rejects %j', (id) => {
    expect(thrown(() => validateObjectId(id as string))).toBeInstanceOf(BadRequestException);
  });
});
