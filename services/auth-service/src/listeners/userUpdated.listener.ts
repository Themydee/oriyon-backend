import { db } from "../index";
import { authUsers, refreshTokens } from "../db/schema";

export async function handleUserUpdated(payload: Record<string, unknown>) {
  const { userId, role, assignedState, assignedLga, assignedZone, isActive, blacklistReason } =
    payload as unknown as {
      userId: string;
      role?: string;
      assignedState?: string | null;
      assignedLga?: string | null;
      assignedZone?: string | null;
      isActive?: boolean;
      blacklistReason?: string | null;
    };

  if (!userId) {
    console.error("[auth-service][handleUserUpdated] Missing userId in payload:", payload);
    return;
  }

  try {
    const { eq } = await import("drizzle-orm");

    const updateData: any = { updatedAt: new Date() };
    if (role !== undefined) updateData.role = role as any;
    if (assignedState !== undefined) updateData.assignedState = assignedState;
    if (assignedLga !== undefined) updateData.assignedLga = assignedLga;
    if (assignedZone !== undefined) updateData.assignedZone = assignedZone;
    if (isActive !== undefined) updateData.isActive = isActive;
    if (blacklistReason !== undefined) updateData.blacklistReason = blacklistReason;

    await db.update(authUsers).set(updateData).where(eq(authUsers.id, userId));

    // Deactivated: end existing sessions now. (Refresh also checks isActive;
    // this just removes the tokens instead of leaving them until expiry.)
    if (isActive === false) {
      await db.delete(refreshTokens).where(eq(refreshTokens.userId, userId));
    }

    console.log(`[auth-service][handleUserUpdated] Synced auth record for ${userId}`);
  } catch (err) {
    console.error("[auth-service][handleUserUpdated] Error:", err);
    throw err;
  }
}
