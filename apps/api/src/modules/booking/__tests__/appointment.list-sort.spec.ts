import { AppointmentService } from '../application/appointment.service';

// TypeORM's SelectQueryBuilder keeps ORDER BY in an object keyed by the sort
// expression, so a second addOrderBy('a.startAt', …) overwrites the first.
// The admin list added `a.startAt DESC` as a stable tie-breaker after the
// requested sort — which, for sort=startAt, replaced the user's direction and
// made the date header a no-op (always newest first). Emulate that map here
// so the test fails the way the real builder does.
const build = () => {
  const orderBys: Record<string, string> = {};
  const addOrderBy = jest.fn((key: string, order: string): unknown => {
    orderBys[key] = order;
    return qb;
  });
  const qb = {
    leftJoin: jest.fn().mockReturnThis(),
    where: jest.fn().mockReturnThis(),
    andWhere: jest.fn().mockReturnThis(),
    addOrderBy,
    offset: jest.fn().mockReturnThis(),
    limit: jest.fn().mockReturnThis(),
    getManyAndCount: jest.fn().mockResolvedValue([[], 0]),
  };
  const appointments = { createQueryBuilder: jest.fn(() => qb) };
  const service = new AppointmentService(
    appointments as never,
    {} as never,
    {} as never,
    {} as never,
    { getTenantId: () => 't-1' } as never,
    {} as never,
    {} as never,
    {} as never,
    {} as never,
  );
  return { service, qb, orderBys };
};

describe('AppointmentService.listPaged ordering', () => {
  it('sorts by startAt ASC when asked — the tie-breaker must not flip it back to DESC', async () => {
    const { service, qb, orderBys } = build();
    await service.listPaged({ sort: 'startAt', order: 'asc' });

    expect(Object.entries(orderBys)).toEqual([
      ['a.startAt', 'ASC'],
      ['a.id', 'ASC'],
    ]);
    // Exactly one ORDER BY on a.startAt was issued
    const startAtCalls = qb.addOrderBy.mock.calls.filter(
      ([k]: [string, string]) => k === 'a.startAt',
    );
    expect(startAtCalls).toHaveLength(1);
  });

  it('sorts by startAt DESC by default', async () => {
    const { service, orderBys } = build();
    await service.listPaged({});
    expect(Object.entries(orderBys)).toEqual([
      ['a.startAt', 'DESC'],
      ['a.id', 'ASC'],
    ]);
  });

  it('keeps startAt DESC as the stable tie-breaker for other sort keys', async () => {
    const { service, orderBys } = build();
    await service.listPaged({ sort: 'patient', order: 'asc' });
    expect(Object.entries(orderBys)).toEqual([
      ['p.lastName', 'ASC'],
      ['p.firstName', 'ASC'],
      ['a.startAt', 'DESC'],
      ['a.id', 'ASC'],
    ]);
  });
});
