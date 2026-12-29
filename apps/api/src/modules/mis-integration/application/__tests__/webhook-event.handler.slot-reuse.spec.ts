import { ConflictException } from '@nestjs/common';
import { AppointmentSource, AppointmentStatus, Role, SlotStatus } from '@telemed/shared-types';
import { FindOperator } from 'typeorm';
import { Appointment } from '../../../booking/domain/entities/appointment.entity';
import { Slot } from '../../../booking/domain/entities/slot.entity';
import { WebhookEventHandler } from '../webhook-event.handler';

// Regression for CDB 2026-12-29: DocDream cancelled appointment 439359 and
// re-booked the same doctor/time as 439526. The handler found the cancelled
// row on the slot, adopted it and issued fresh invites — the patient opened
// the new link and saw "Зустріч скасовано". A cancelled row must not be
// treated as the booking on its slot.

const TENANT = 't-1';
const CONNECTOR = 'docdream';
const START = '2026-12-29T13:00:00.000Z';
const END = '2026-12-29T13:30:00.000Z';

const anonymousPayload = (externalAppointmentId: string) => ({
  externalAppointmentId,
  doctorExternalId: 'doc-ext-1',
  doctorFirstName: 'Юлія',
  doctorLastName: 'Ізірінська',
  doctorSpecialization: 'Терапевт',
  startAt: START,
  endAt: END,
  isAnonymousPatient: true,
});

const makeSlot = (overrides: Partial<Slot> = {}): Slot =>
  ({
    id: 'slot-1',
    tenantId: TENANT,
    doctorId: 'doc-1',
    serviceTypeId: 'svc-1',
    startAt: new Date(START),
    endAt: new Date(END),
    status: SlotStatus.OPEN,
    sourceIsMis: true,
    externalSlotId: '439359',
    heldUntil: null,
    ...overrides,
  }) as unknown as Slot;

const makeAppt = (overrides: Partial<Appointment> = {}): Appointment =>
  ({
    id: 'appt-cancelled',
    tenantId: TENANT,
    slotId: 'slot-1',
    patientId: null,
    isAnonymousPatient: true,
    doctorId: 'doc-1',
    serviceTypeId: 'svc-1',
    source: AppointmentSource.MIS,
    status: AppointmentStatus.CANCELLED_BY_PROVIDER,
    startAt: new Date(START),
    endAt: new Date(END),
    misDocumentUploadUrl: null,
    ...overrides,
  }) as unknown as Appointment;

// Emulates the DB for `apptRepo.findOne({ where: { slotId, status } })`:
// returns the first row on the slot that passes the status filter, so a
// handler that forgets the filter gets the cancelled row back.
const matchesStatusFilter = (
  filter: AppointmentStatus | FindOperator<AppointmentStatus> | undefined,
  status: AppointmentStatus,
): boolean => {
  if (filter === undefined) return true;
  if (!(filter instanceof FindOperator)) return filter === status;
  // Not(In([...]))
  expect(filter.type).toBe('not');
  const inner = filter.child as FindOperator<AppointmentStatus>;
  expect(inner.type).toBe('in');
  return !(inner.value as unknown as AppointmentStatus[]).includes(status);
};

interface BuildArgs {
  slot: Slot | null;
  appointmentsOnSlot: Appointment[];
  // APPOINTMENT external-id mapping already present → idempotent re-POST path
  mappedAppointment?: Appointment;
}

const build = (args: BuildArgs) => {
  const externalIdRows: Record<string, string | undefined> = {
    DOCTOR: 'doc-1',
    APPOINTMENT: args.mappedAppointment?.id,
  };
  const externalIds = {
    findOne: jest.fn(async ({ where }: { where: { entityType: string } }) => {
      const internalId = externalIdRows[where.entityType];
      return internalId ? { internalId } : null;
    }),
    create: jest.fn((d: unknown) => d),
    save: jest.fn(async (d: unknown) => d),
  };
  const doctors = {
    findOne: jest.fn().mockResolvedValue({
      id: 'doc-1',
      userId: 'user-doc-1',
      firstName: 'Юлія',
      lastName: 'Ізірінська',
      basePrice: '0',
    }),
    save: jest.fn(async (d: unknown) => d),
  };
  const users = { update: jest.fn().mockResolvedValue(undefined) };
  const memberships = { findOne: jest.fn().mockResolvedValue({ id: 'm-1' }) };
  const doctorProfiles = { findOne: jest.fn().mockResolvedValue({ id: 'dtp-1' }) };
  const services = { findOne: jest.fn().mockResolvedValue({ id: 'svc-1' }) };
  const tenants = {
    findOne: jest.fn().mockResolvedValue({ id: TENANT, isPlatform: false, subdomain: 'cdb' }),
  };

  const slotRepo = {
    findOne: jest.fn().mockResolvedValue(args.slot),
    create: jest.fn((d: Partial<Slot>) => d as Slot),
    save: jest.fn(async (s: Slot) => ({ ...s, id: s.id ?? 'slot-created' })),
  };
  const apptRepo = {
    findOne: jest.fn(
      async ({
        where,
      }: {
        where: { slotId: string; status?: AppointmentStatus | FindOperator<AppointmentStatus> };
      }) =>
        args.appointmentsOnSlot.find(
          (a) => a.slotId === where.slotId && matchesStatusFilter(where.status, a.status),
        ) ?? null,
    ),
    create: jest.fn((d: Partial<Appointment>) => d as Appointment),
    save: jest.fn(async (a: Appointment) => ({ ...a, id: a.id ?? 'appt-created' })),
  };
  const dataSource = {
    transaction: jest.fn(async <T>(cb: (em: unknown) => Promise<T>) =>
      cb({
        getRepository: jest.fn((entity: unknown) =>
          entity === Slot ? slotRepo : entity === Appointment ? apptRepo : undefined,
        ),
      }),
    ),
  };

  // Top-level appointments repo: only used by the idempotent re-POST path.
  const appointments = {
    findOne: jest.fn().mockResolvedValue(args.mappedAppointment ?? null),
    update: jest.fn().mockResolvedValue(undefined),
  };
  const consultations = {
    ensureForAppointment: jest.fn(async (appointmentId: string) => ({
      id: `session-for-${appointmentId}`,
    })),
  };
  const invites = {
    issue: jest.fn(async ({ role }: { role: string }) => `token-${role.toLowerCase()}`),
  };
  const config = {
    patientAppUrl: 'https://patient.medview.test',
    doctorAppUrl: 'https://doctor.medview.test',
  };

  const handler = new WebhookEventHandler(
    externalIds as never,
    doctors as never,
    {} as never, // patients — anonymous payloads never touch it
    {} as never, // slots (top-level) — handler uses em.getRepository
    services as never,
    appointments as never,
    users as never,
    memberships as never,
    tenants as never,
    doctorProfiles as never,
    consultations as never,
    invites as never,
    {} as never, // passwords — only for brand-new users
    dataSource as never,
    config as never,
  );

  return { handler, slotRepo, apptRepo, externalIds, invites, consultations, memberships };
};

describe('WebhookEventHandler.handleOnlineAppointment — slot with a cancelled appointment', () => {
  it('creates a NEW appointment when the only row on the slot is cancelled', async () => {
    const cancelled = makeAppt();
    const { handler, slotRepo, apptRepo, externalIds, invites } = build({
      slot: makeSlot({ status: SlotStatus.OPEN }),
      appointmentsOnSlot: [cancelled],
    });

    const result = await handler.handleOnlineAppointment(
      TENANT,
      CONNECTOR,
      anonymousPayload('439526'),
    );

    // A fresh row, not the cancelled one
    expect(result.appointmentId).toBe('appt-created');
    expect(result.appointmentId).not.toBe(cancelled.id);
    expect(apptRepo.save).toHaveBeenCalledTimes(1);
    expect(apptRepo.save).toHaveBeenCalledWith(
      expect.objectContaining({
        slotId: 'slot-1',
        status: AppointmentStatus.CONFIRMED,
        source: AppointmentSource.MIS,
        isAnonymousPatient: true,
        startAt: new Date(START),
        endAt: new Date(END),
      }),
    );

    // The slot (reopened by cancel) is booked again, no second slot is minted
    expect(slotRepo.create).not.toHaveBeenCalled();
    expect(slotRepo.save).toHaveBeenCalledWith(
      expect.objectContaining({ id: 'slot-1', status: SlotStatus.BOOKED, heldUntil: null }),
    );

    // New external id maps to the new row; invites + session belong to it
    expect(externalIds.save).toHaveBeenCalledWith(
      expect.objectContaining({
        entityType: 'APPOINTMENT',
        internalId: 'appt-created',
        externalId: '439526',
      }),
    );
    expect(result.consultationSessionId).toBe('session-for-appt-created');
    for (const call of invites.issue.mock.calls) {
      expect(call[0]).toMatchObject({ appointmentId: 'appt-created' });
    }
    expect(result.patientInviteUrl).toBe('https://cdb.patient.medview.test/i/token-patient');
    expect(result.doctorInviteUrl).toBe('https://cdb.doctor.medview.test/i/token-doctor');
  });

  it('still adopts a LIVE appointment on the slot instead of duplicating it', async () => {
    const live = makeAppt({
      id: 'appt-live',
      status: AppointmentStatus.CONFIRMED,
      source: AppointmentSource.PLATFORM,
    });
    const { handler, slotRepo, apptRepo } = build({
      slot: makeSlot({ status: SlotStatus.BOOKED }),
      appointmentsOnSlot: [makeAppt(), live],
    });

    const result = await handler.handleOnlineAppointment(
      TENANT,
      CONNECTOR,
      anonymousPayload('439527'),
    );

    expect(result.appointmentId).toBe('appt-live');
    expect(apptRepo.create).not.toHaveBeenCalled();
    // Adoption flips PLATFORM → MIS so MIS-scoped admins can see it
    expect(apptRepo.save).toHaveBeenCalledWith(
      expect.objectContaining({ id: 'appt-live', source: AppointmentSource.MIS }),
    );
    expect(slotRepo.save).not.toHaveBeenCalled();
  });

  it('creates slot + appointment from scratch when the time is new', async () => {
    const { handler, slotRepo, apptRepo } = build({ slot: null, appointmentsOnSlot: [] });

    const result = await handler.handleOnlineAppointment(
      TENANT,
      CONNECTOR,
      anonymousPayload('439528'),
    );

    expect(slotRepo.create).toHaveBeenCalledWith(
      expect.objectContaining({ status: SlotStatus.BOOKED, externalSlotId: '439528' }),
    );
    // Created BOOKED already — no second save to re-book it
    expect(slotRepo.save).toHaveBeenCalledTimes(1);
    expect(apptRepo.save).toHaveBeenCalledWith(
      expect.objectContaining({ slotId: 'slot-created', status: AppointmentStatus.CONFIRMED }),
    );
    expect(result.appointmentId).toBe('appt-created');
  });

  it('refuses a re-POST of an externalAppointmentId that maps to a cancelled appointment', async () => {
    const cancelled = makeAppt();
    const { handler, apptRepo } = build({
      slot: makeSlot(),
      appointmentsOnSlot: [cancelled],
      mappedAppointment: cancelled,
    });

    await expect(
      handler.handleOnlineAppointment(TENANT, CONNECTOR, anonymousPayload('439359')),
    ).rejects.toBeInstanceOf(ConflictException);
    expect(apptRepo.save).not.toHaveBeenCalled();
  });

  it('issues doctor memberships through the existing path (sanity)', async () => {
    const { handler, memberships } = build({ slot: null, appointmentsOnSlot: [] });
    await handler.handleOnlineAppointment(TENANT, CONNECTOR, anonymousPayload('439529'));
    expect(memberships.findOne).toHaveBeenCalledWith({
      where: { userId: 'user-doc-1', tenantId: TENANT, role: Role.DOCTOR },
    });
  });
});
