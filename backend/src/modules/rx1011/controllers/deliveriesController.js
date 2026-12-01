import { withTransaction } from "../db/pool.js";
import { createDispenseReturn } from "./dispenseReturnsService.js";

export async function returnDelivery(req, res) {
  const result = await withTransaction((client) => createDispenseReturn(client, req.user, req.body));
  return res.status(201).json({ ok: true, ...result });
}
