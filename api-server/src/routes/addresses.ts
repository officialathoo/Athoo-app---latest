import { Router, type Response } from "express";
import { db } from "@workspace/db";
import { savedAddressesTable } from "@workspace/db/schema";
import { asc, eq } from "drizzle-orm";
import { requireAuth, AuthRequest } from "../middlewares/auth";
import { assertLocationInActiveServiceArea, LocationIntegrityError, parseCanonicalLocation } from "../lib/locationIntegrity";
import { createSavedAddress, removeSavedAddress, SavedAddressError, setDefaultSavedAddress } from "../lib/savedAddressMutations";
import { parseSavedAddressBody } from "../lib/savedAddressValidation";

const router = Router();

function respondError(res: Response, error: unknown, fallback: string) {
  if (error instanceof LocationIntegrityError) {
    return res.status(error.status).json({ error: error.message, code: error.code });
  }
  if (error instanceof SavedAddressError) {
    return res.status(error.status).json({ error: error.message });
  }
  return res.status(500).json({ error: fallback });
}

router.get("/", requireAuth, async (req: AuthRequest, res: Response) => {
  try {
    const addresses = await db.select().from(savedAddressesTable)
      .where(eq(savedAddressesTable.userId, req.user!.userId))
      .orderBy(asc(savedAddressesTable.createdAt), asc(savedAddressesTable.id));
    res.json({ addresses });
  } catch {
    res.status(500).json({ error: "Failed to load addresses" });
  }
});

router.post("/", requireAuth, async (req: AuthRequest, res: Response) => {
  try {
    const input = parseSavedAddressBody(req.body);
    if (!input) {
      res.status(400).json({ error: "Enter a valid label, address and location." });
      return;
    }
    const canonicalLocation = parseCanonicalLocation(input, { requireFresh: true });
    await assertLocationInActiveServiceArea(canonicalLocation);
    const address = await createSavedAddress(req.user!.userId, input.label, input.icon, canonicalLocation);
    res.json({ address });
  } catch (error) {
    respondError(res, error, "Failed to add address");
  }
});

router.patch("/:id/default", requireAuth, async (req: AuthRequest, res: Response) => {
  try {
    const addresses = await setDefaultSavedAddress(req.user!.userId, req.params.id);
    res.json({ addresses });
  } catch (error) {
    respondError(res, error, "Failed to set default address");
  }
});

router.delete("/:id", requireAuth, async (req: AuthRequest, res: Response) => {
  try {
    const addresses = await removeSavedAddress(req.user!.userId, req.params.id);
    res.json({ addresses });
  } catch (error) {
    respondError(res, error, "Failed to delete address");
  }
});

export default router;
