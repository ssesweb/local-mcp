import { createHash, randomBytes, randomUUID } from "node:crypto";

// Authentication and room-management authorization are the caller's responsibility.
export function createRoomInviteRepository(db, { now = () => Date.now() } = {}) {
  const digest = (token) => createHash("sha256").update(String(token), "utf8").digest("hex");
  const get = (id) => db.prepare("SELECT * FROM room_invites WHERE id = ?").get(id) || null;
  const transaction = (fn) => {
    db.exec("BEGIN IMMEDIATE");
    try { const value = fn(); db.exec("COMMIT"); return value; }
    catch (error) { db.exec("ROLLBACK"); throw error; }
  };
  function create({ roomId, expiresAt, maxUses = 1, requiresApproval = true }) {
    if (!roomId || !Number.isFinite(expiresAt) || expiresAt <= now() || !Number.isSafeInteger(maxUses) || maxUses < 1) {
      throw new Error("Invalid invitation settings");
    }
    if (!db.prepare("SELECT id FROM collab_rooms WHERE id = ?").get(roomId)) throw new Error("Room not found");
    const id = randomUUID();
    const credential = randomBytes(32).toString("base64url");
    db.prepare("INSERT INTO room_invites (id, room_id, credential_digest, expires_at, max_uses, requires_approval, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)")
      .run(id, roomId, digest(credential), expiresAt, maxUses, requiresApproval ? 1 : 0, now());
    return { id, roomId, credential, expiresAt, maxUses, requiresApproval: Boolean(requiresApproval) };
  }
  function requestJoin({ credential, identityId, displayName = "" }) {
    if (!credential || !identityId) throw new Error("Invitation and identity are required");
    return transaction(() => {
      const invite = db.prepare("SELECT * FROM room_invites WHERE credential_digest = ?").get(digest(credential));
      if (!invite || invite.revoked_at !== null || Number(invite.expires_at) <= now()) {
        throw new Error("Invitation unavailable");
      }
      let guest = db.prepare("SELECT * FROM guest_identities WHERE room_id = ? AND identity_id = ?").get(invite.room_id, identityId);
      if (guest) {
        const previous = db.prepare("SELECT * FROM room_join_requests WHERE invite_id = ? AND guest_identity_id = ? AND status IN ('pending', 'approved') ORDER BY created_at DESC LIMIT 1")
          .get(invite.id, guest.id);
        if (previous) return { requestId: previous.id, status: previous.status, guestId: guest.id, roomId: invite.room_id };
      }
      if (invite.use_count >= invite.max_uses) throw new Error("Invitation unavailable");
      if (!guest) {
        const id = randomUUID();
        db.prepare("INSERT INTO guest_identities (id, room_id, identity_id, display_name, created_at) VALUES (?, ?, ?, ?, ?)")
          .run(id, invite.room_id, identityId, String(displayName).slice(0, 100), now());
        guest = { id };
      }
      const id = randomUUID();
      const status = invite.requires_approval ? "pending" : "approved";
      if (status === "approved") db.prepare("UPDATE room_invites SET use_count = use_count + 1 WHERE id = ?").run(invite.id);
      db.prepare("INSERT INTO room_join_requests (id, room_id, invite_id, guest_identity_id, status, created_at, resolved_at) VALUES (?, ?, ?, ?, ?, ?, ?)")
        .run(id, invite.room_id, invite.id, guest.id, status, now(), status === "approved" ? now() : null);
      return { requestId: id, status, guestId: guest.id, roomId: invite.room_id };
    });
  }
  function resolve(requestId, approve) {
    return transaction(() => {
      const request = db.prepare("SELECT * FROM room_join_requests WHERE id = ?").get(requestId);
      if (!request || request.status !== "pending") throw new Error("Pending request not found");
      if (approve) {
        const res = db.prepare("UPDATE room_invites SET use_count = use_count + 1 WHERE id = ? AND revoked_at IS NULL AND expires_at > ? AND use_count < max_uses").run(request.invite_id, now());
        if (res.changes !== 1) throw new Error("Invitation unavailable");
      }
      const status = approve ? "approved" : "rejected";
      db.prepare("UPDATE room_join_requests SET status = ?, resolved_at = ? WHERE id = ?").run(status, now(), requestId);
      return { requestId, status, roomId: request.room_id, guestId: request.guest_identity_id };
    });
  }
  function revoke(id) {
    return db.prepare("UPDATE room_invites SET revoked_at = ? WHERE id = ? AND revoked_at IS NULL").run(now(), id).changes === 1;
  }
  return { create, requestJoin, resolve, revoke, get };
}
