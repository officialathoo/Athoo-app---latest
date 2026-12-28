import assert from "node:assert/strict";
import { after, test } from "node:test";
import { db, pool } from "@workspace/db";
import { usersTable, savedAddressesTable } from "@workspace/db/schema";
import { eq } from "drizzle-orm";
import { createSavedAddress, removeSavedAddress, setDefaultSavedAddress, SavedAddressError } from "../../src/lib/savedAddressMutations";

const url = new URL(process.env.DATABASE_URL || "");
assert.equal(url.hostname, "127.0.0.1");
assert.equal(url.pathname, "/athoo_queue_ci");
after(() => pool.end());

const id = "saved-address-ci-account-a";
const other = "saved-address-ci-account-b";
const location = (n: number) => ({
  formattedAddress: `House ${n}, Street 2, Isolated Fixture`, city: "Test City", area: "Test Area",
  province: null, countryCode: "PK", latitude: 33.7, longitude: 73.1, accuracy: null,
  source: "pin", confirmedAt: new Date(),
});
const list = (userId: string) => db.select().from(savedAddressesTable).where(eq(savedAddressesTable.userId, userId));

test("concurrent address creation, default switching and deletion preserve tenant isolation and limits", async () => {
  await db.insert(usersTable).values([
    { id, name: "Isolated A", phone: "03000000891", publicId: "CT00891", role: "customer", accountStatus: "active" },
    { id: other, name: "Isolated B", phone: "03000000892", publicId: "CT00892", role: "customer", accountStatus: "active" },
  ]);
  const duplicates = await Promise.allSettled(Array.from({ length: 20 }, () => createSavedAddress(id, "Home", "map-pin", location(1))));
  assert.equal(duplicates.filter((r) => r.status === "fulfilled").length, 1);
  for (const result of duplicates) if (result.status === "rejected") {
    assert.ok(result.reason instanceof SavedAddressError);
    assert.equal(result.reason.status, 409);
  }
  const created = await Promise.allSettled(Array.from({ length: 20 }, (_, i) => createSavedAddress(id, "Place", "map-pin", location(i + 2))));
  assert.equal(created.filter((r) => r.status === "fulfilled").length, 9);
  for (const result of created) if (result.status === "rejected") {
    assert.ok(result.reason instanceof SavedAddressError);
    assert.equal(result.reason.status, 409);
  }
  const addresses = await list(id);
  assert.equal(addresses.length, 10);
  assert.equal(addresses.filter((a) => a.isDefault).length, 1);
  const foreign = await createSavedAddress(other, "Home", "map-pin", location(1));
  for (const change of [setDefaultSavedAddress, removeSavedAddress]) {
    await assert.rejects(change(id, foreign.id), (e: unknown) => e instanceof SavedAddressError && e.status === 404);
  }
  assert.equal((await list(other)).length, 1);
  assert.equal((await list(other))[0].isDefault, true);
  assert.equal((await list(id)).filter((a) => a.isDefault).length, 1);
  const victim = addresses[0].id;
  const mixed = await Promise.allSettled([
    ...Array.from({ length: 20 }, (_, i) => setDefaultSavedAddress(id, addresses[i % addresses.length].id)),
    removeSavedAddress(id, victim),
  ]);
  for (const result of mixed) if (result.status === "rejected") {
    assert.ok(result.reason instanceof SavedAddressError);
    assert.equal(result.reason.status, 404);
  }
  const remaining = await list(id);
  assert.equal(remaining.length, 9);
  assert.equal(remaining.filter((a) => a.isDefault).length, 1);
  assert.equal(remaining.some((a) => a.id === victim), false);
  // Delete every remaining address in parallel: no orphaned default and no
  // unexpected 500/deadlock. Then first new address must be default again.
  await Promise.all(remaining.map((a) => removeSavedAddress(id, a.id)));
  assert.equal((await list(id)).length, 0);
  assert.equal((await createSavedAddress(id, "New home", "map-pin", location(42))).isDefault, true);
  assert.equal((await list(other))[0].id, foreign.id);
});
