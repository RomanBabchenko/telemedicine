import { MigrationInterface, QueryRunner } from 'typeorm';

// `uq_appointment_slot` made slot_id unique across ALL appointments, so a
// cancelled appointment pinned its slot forever even though cancel() flips
// the slot back to OPEN. When a MIS re-booked the same doctor/time after a
// cancel (DocDream "reschedules" as cancel + create), the webhook handler
// found the dead row on the slot, adopted it, and issued fresh invites for
// an appointment the patient could never join ("Зустріч скасовано" at the
// scheduled time — CDB, 2026-12-29). Platform booking of a reopened slot
// would have hit the same constraint with a 500.
//
// Replace the constraint with a partial unique index that ignores the
// statuses in which an appointment no longer occupies its slot. The list
// must match SLOT_RELEASING_STATUSES in
// modules/booking/domain/appointment-slot-release.ts.
export class ReleaseSlotFromCancelledAppointments1700000023000 implements MigrationInterface {
  name = 'ReleaseSlotFromCancelledAppointments1700000023000';

  public async up(q: QueryRunner): Promise<void> {
    await q.query(`ALTER TABLE appointments DROP CONSTRAINT IF EXISTS uq_appointment_slot`);
    await q.query(
      `CREATE UNIQUE INDEX uq_appointment_slot_active ON appointments (slot_id)
        WHERE status NOT IN (
          'CANCELLED_BY_PATIENT', 'CANCELLED_BY_PROVIDER',
          'NO_SHOW_PATIENT', 'NO_SHOW_PROVIDER', 'REFUNDED'
        )`,
    );
    // The dropped constraint doubled as the lookup index for slot_id;
    // cancelled rows fall outside the partial index, so keep a plain one.
    await q.query(`CREATE INDEX idx_appointment_slot ON appointments (slot_id)`);
  }

  public async down(q: QueryRunner): Promise<void> {
    await q.query(`DROP INDEX IF EXISTS idx_appointment_slot`);
    await q.query(`DROP INDEX IF EXISTS uq_appointment_slot_active`);
    // Fails if a slot already carries a cancelled + a live appointment —
    // that is the data this migration exists to allow; resolve by hand.
    await q.query(`ALTER TABLE appointments ADD CONSTRAINT uq_appointment_slot UNIQUE (slot_id)`);
  }
}
