import { AppointmentStatus } from '@telemed/shared-types';

// Statuses in which an appointment no longer occupies its slot. A cancelled
// or no-show appointment keeps `slot_id` for history, but the slot goes back
// to OPEN and another appointment may be booked onto it — the MIS does
// exactly that when it "reschedules" as cancel + create at the same time.
//
// Mirrored by the partial unique index `uq_appointment_slot_active`
// (migration 1700000023000): only appointments OUTSIDE this set must be
// unique per slot. Keep the two lists in sync.
export const SLOT_RELEASING_STATUSES: readonly AppointmentStatus[] = [
  AppointmentStatus.CANCELLED_BY_PATIENT,
  AppointmentStatus.CANCELLED_BY_PROVIDER,
  AppointmentStatus.NO_SHOW_PATIENT,
  AppointmentStatus.NO_SHOW_PROVIDER,
  AppointmentStatus.REFUNDED,
];

export const occupiesSlot = (status: AppointmentStatus): boolean =>
  !SLOT_RELEASING_STATUSES.includes(status);
