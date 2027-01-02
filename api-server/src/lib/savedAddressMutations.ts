import crypto from "node:crypto";
import { db } from "@workspace/db";
import { savedAddressesTable } from "@workspace/db/schema";
import { and, asc, eq, sql } from "drizzle-orm";
import type { CanonicalLocation } from "./locationIntegrity";

export class SavedAddressError extends Error {
  constructor(readonly status: number, message: string) {
    super(message);
  }
}

type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0];

// All three mutations acquire the same parent row before reading children.
// A single account's writes are serialized across API processes; unrelated
// accounts can proceed concurrently, and rollback releases the lock.
async function lockAccount(tx: Tx, userId: string) {
  const result = await tx.execute(sql`SELECT id FROM users WHERE id = ${userId} FOR UPDATE`);
  if (!result.rows.length) throw new SavedAddressError(404, "Account not found");
}

function listAddresses(tx: Tx, userId: string) {
  return tx.select().from(savedAddressesTable)
    .where(eq(savedAddressesTable.userId, userId))
    .orderBy(asc(savedAddressesTable.createdAt), asc(savedAddressesTable.id));
}

function comparable(address: string) {
  return address.trim().replace(/\s+/g, " ").toLowerCase();
}

export async function createSavedAddress(userId: string, label: string, icon: string, location: CanonicalLocation) {
  return db.transaction(async (tx) => {
    await lockAccount(tx, userId);
    const existing = await listAddresses(tx, userId).limit(10);
    if (existing.length >= 10) throw new SavedAddressError(409, "You can save up to 10 addresses");
    if (existing.some((item) => comparable(item.address) === comparable(location.formattedAddress))) {
      throw new SavedAddressError(409, "This address is already saved");
    }
    const [saved] = await tx.insert(savedAddressesTable).values({
      id: crypto.randomUUID(), userId, label, icon,
      address: location.formattedAddress,
      isDefault: existing.length === 0 || !existing.some((item) => item.isDefault),
      latitude: location.latitude, longitude: location.longitude,
      locationCity: location.city, locationArea: location.area, locationProvince: location.province,
      locationCountryCode: location.countryCode, locationSource: location.source,
      locationAccuracy: location.accuracy, locationConfirmedAt: location.confirmedAt,
    }).returning();
    return saved;
  });
}

export async function setDefaultSavedAddress(userId: string, id: string) {
  return db.transaction(async (tx) => {
    await lockAccount(tx, userId);
    const owner = eq(savedAddressesTable.userId, userId);
    const target = and(owner, eq(savedAddressesTable.id, id));
    const [existing] = await tx.select({ id: savedAddressesTable.id }).from(savedAddressesTable).where(target);
    if (!existing) throw new SavedAddressError(404, "Address not found");
    // One statement, scoped to the authenticated account.
    await tx.update(savedAddressesTable)
      .set({ isDefault: sql`${savedAddressesTable.id} = ${id}`, updatedAt: new Date() })
      .where(owner);
    return listAddresses(tx, userId);
  });
}

export async function removeSavedAddress(userId: string, id: string) {
  return db.transaction(async (tx) => {
    await lockAccount(tx, userId);
    const owner = eq(savedAddressesTable.userId, userId);
    const [removed] = await tx.delete(savedAddressesTable)
      .where(and(owner, eq(savedAddressesTable.id, id))).returning({ id: savedAddressesTable.id });
    if (!removed) throw new SavedAddressError(404, "Address not found");
    const remaining = await listAddresses(tx, userId);
    if (remaining.length && remaining.filter((item) => item.isDefault).length !== 1) {
      const next = remaining.find((item) => item.isDefault) || remaining[0];
      await tx.update(savedAddressesTable)
        .set({ isDefault: sql`${savedAddressesTable.id} = ${next.id}`, updatedAt: new Date() })
        .where(owner);
      return listAddresses(tx, userId);
    }
    return remaining;
  });
}
