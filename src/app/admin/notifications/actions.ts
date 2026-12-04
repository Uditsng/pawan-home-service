"use server";

import { createClient } from "@/utils/supabase/server";
import { createAdminClient } from "@/utils/supabase/admin";
import { requireAdmin } from "@/utils/supabase/auth-checks";
import { revalidatePath } from "next/cache";
import { sendNotification, drainNotificationDeliveries, refreshCampaignStats, countPendingDeliveries } from "@/lib/notifications";

// Campaign finalization shape read back from the DB after ledger drain.
interface CampaignSendResult {
  status: string;
  recipient_count: number;
  success_count: number;
  failure_count: number;
}

// Helper to check for missing database tables
function handleDbError(error: unknown) {
  if (!error) return;
  const errMsg = error instanceof Error ? error.message : String(error);
  const errCode =
    typeof error === "object" && error !== null && "code" in error
      ? String((error as Record<string, unknown>).code)
      : undefined;
  const isMissing =
    errCode === '42P01' ||
    errMsg.includes('relation "admin_notifications" does not exist') ||
    errMsg.includes('relation "notification_logs" does not exist') ||
    errMsg.includes('relation "notification_templates" does not exist') ||
    errMsg.includes('Could not find the table') ||
    errMsg.includes('schema cache');

  if (isMissing) {
    throw new Error(
      "DATABASE_SCHEMA_ERROR: The notification module database tables do not exist. " +
      "Please execute the DDL queries in the migration file supabase/migrations/20260630010000_notification_management.sql inside your Supabase Dashboard SQL Editor."
    );
  }
  throw new Error(errMsg);
}

/**
 * Fetch audience segment counts via lightweight exact count queries.
 * Prevents pulling thousands of user records into memory/payload.
 */
export async function getAdminAudienceStats(): Promise<{
  all: number;
  customers: number;
  partners: number;
  admins: number;
}> {
  await requireAdmin();
  const supabase = await createClient();

  try {
    const [allRes, custRes, partRes, adminRes] = await Promise.all([
      supabase.from("profiles").select("id", { count: "exact", head: true }).eq("status", "active"),
      supabase.from("profiles").select("id", { count: "exact", head: true }).eq("status", "active").eq("role", "customer"),
      supabase.from("profiles").select("id", { count: "exact", head: true }).eq("status", "active").eq("role", "partner"),
      supabase.from("profiles").select("id", { count: "exact", head: true }).eq("status", "active").eq("role", "admin"),
    ]);

    return {
      all: allRes.count ?? 0,
      customers: custRes.count ?? 0,
      partners: partRes.count ?? 0,
      admins: adminRes.count ?? 0,
    };
  } catch (err) {
    console.error("[getAdminAudienceStats] Error fetching counts:", err);
    return { all: 0, customers: 0, partners: 0, admins: 0 };
  }
}

/**
 * Fetch only active admin accounts for safe test notification dispatch.
 * Prevents accidental blasts to real customers or service professionals.
 */
export async function getAdminTestRecipients() {
  await requireAdmin();
  const supabase = await createClient();

  const { data, error } = await supabase
    .from("profiles")
    .select("id, full_name, email, role")
    .eq("status", "active")
    .eq("role", "admin")
    .order("full_name", { ascending: true })
    .limit(50);

  if (error) {
    console.error("[getAdminTestRecipients] Error:", error.message);
    return [];
  }
  return data || [];
}

/**
 * On-demand user search for custom recipient list targeting.
 * Returns up to 15 matching active users without dumping the full database.
 */
export async function searchUsersForNotificationAction(query: string) {
  await requireAdmin();
  if (!query || query.trim().length < 2) return [];
  const supabase = await createClient();
  const sanitized = query.replace(/[,()"'\\%_]/g, "").trim();
  if (!sanitized) return [];

  const { data, error } = await supabase
    .from("profiles")
    .select("id, full_name, email, role")
    .eq("status", "active")
    .or(`full_name.ilike.%${sanitized}%,email.ilike.%${sanitized}%`)
    .order("full_name", { ascending: true })
    .limit(15);

  if (error) {
    console.error("[searchUsersForNotificationAction] Error:", error.message);
    return [];
  }
  return data || [];
}

/**
 * Fetch user summaries by specific IDs for custom recipient chips.
 */
export async function getUsersByIdsAction(userIds: string[]) {
  await requireAdmin();
  if (!userIds || userIds.length === 0) return [];
  const supabase = await createClient();

  const { data, error } = await supabase
    .from("profiles")
    .select("id, full_name, email, role")
    .in("id", userIds.slice(0, 100));

  if (error) {
    console.error("[getUsersByIdsAction] Error:", error.message);
    return [];
  }
  return data || [];
}

/**
 * Fetch all customers, partners, and admins for targeting
 */
export async function getTargetAudienceUsers() {
  await requireAdmin();
  const supabase = await createClient();

  const { data, error } = await supabase
    .from("profiles")
    .select("id, full_name, email, role")
    .eq("status", "active")
    .order("full_name", { ascending: true });

  if (error) throw new Error(error.message);
  return data || [];
}

/**
 * Fetch categorized list of services for targeting (resolves true category name safely)
 */
export async function getActiveServicesCatalog() {
  await requireAdmin();
  const supabase = await createClient();

  const { data, error } = await supabase
    .from("services")
    .select(`
      id,
      title,
      category,
      subcategories (
        categories (
          category_name
        )
      )
    `)
    .eq("is_active", true)
    .order("title", { ascending: true });

  if (error) {
    // Fallback to basic select if join fails
    const { data: fallbackData, error: fbError } = await supabase
      .from("services")
      .select("id, title, category")
      .eq("is_active", true)
      .order("title", { ascending: true });

    if (fbError) throw new Error(fbError.message);
    return (fallbackData || []).map((s) => ({
      id: s.id,
      title: s.title,
      category: s.category || "Service",
    }));
  }

  return (data || []).map((s) => {
    const sub = s.subcategories as unknown as { categories?: { category_name?: string } | null } | null;
    const resolvedCat = sub?.categories?.category_name || s.category || "Service";
    return {
      id: s.id,
      title: s.title,
      category: resolvedCat,
    };
  });
}

/**
 * Get notification campaigns list (paginated, sorted, filtered)
 */
export async function getAdminNotifications(params: {
  search?: string;
  category?: string;
  priority?: string;
  status?: string;
  audience?: string;
  sortBy?: string;
  sortOrder?: 'asc' | 'desc';
  page?: number;
  pageSize?: number;
}) {
  await requireAdmin();
  const supabase = await createClient();
  const {
    search = "",
    category = "",
    priority = "",
    status = "",
    audience = "",
    sortBy = "created_at",
    sortOrder = "desc",
    page = 1,
    pageSize = 15,
  } = params;

  try {
    let query = supabase
      .from("admin_notifications")
      .select(`
        *,
        creator:profiles!admin_notifications_created_by_fkey(full_name)
      `, { count: "exact" });

    // Exclude hard-deleted items
    query = query.is("deleted_at", null);

    // Apply filters
    if (category) query = query.eq("category", category);
    if (priority) query = query.eq("priority", priority);
    if (status) query = query.eq("status", status);
    if (audience) query = query.eq("audience_type", audience);

    if (search) {
      const cleanSearch = search.replace(/[,()"'\\%_]/g, " ").trim();
      if (cleanSearch) {
        query = query.or(`title.ilike.%${cleanSearch}%,message.ilike.%${cleanSearch}%`);
      }
    }

    // Apply sorting
    query = query.order(sortBy, { ascending: sortOrder === "asc" });

    // Apply pagination
    const from = (page - 1) * pageSize;
    const to = from + pageSize - 1;
    query = query.range(from, to);

    const { data, count, error } = await query;
    if (error) handleDbError(error);

    return {
      notifications: data || [],
      totalCount: count || 0,
      isSchemaError: false,
    };
  } catch (err) {
    if ((err as Error).message.includes("DATABASE_SCHEMA_ERROR")) {
      return {
        notifications: [],
        totalCount: 0,
        isSchemaError: true,
      };
    }
    throw err;
  }
}

/**
 * Get detailed stats and logs for a specific campaign
 */
export async function getAdminNotificationDetails(id: string) {
  await requireAdmin();
  const supabase = await createClient();

  const { data: campaign, error: cError } = await supabase
    .from("admin_notifications")
    .select(`
      *,
      creator:profiles!admin_notifications_created_by_fkey(full_name)
    `)
    .eq("id", id)
    .single();

  if (cError) handleDbError(cError);

  // 1. Query modern notification_deliveries ledger first (joined with profiles)
  const { data: deliveries, error: dError } = await supabase
    .from("notification_deliveries")
    .select(`
      id,
      notification_id,
      user_id,
      fcm_token,
      platform,
      status,
      fcm_error_msg,
      created_at,
      user:profiles!notification_deliveries_user_id_fkey(full_name, email)
    `)
    .eq("campaign_id", id)
    .order("created_at", { ascending: false })
    .limit(100);

  if (!dError && deliveries && deliveries.length > 0) {
    const formattedLogs = deliveries.map((d) => ({
      id: d.id,
      notification_id: d.notification_id || id,
      user_id: d.user_id,
      device_token: d.fcm_token,
      platform: d.platform,
      status: d.status,
      failure_reason: d.fcm_error_msg,
      sent_at: d.created_at,
      user: Array.isArray(d.user) ? d.user[0] : d.user,
    }));

    return {
      campaign,
      logs: formattedLogs,
    };
  }

  // 2. Fallback to legacy notification_logs table for old historical campaigns
  const { data: logs, error: lError } = await supabase
    .from("notification_logs")
    .select(`
      *,
      user:profiles!notification_logs_user_id_fkey(full_name, email)
    `)
    .eq("notification_id", id)
    .order("sent_at", { ascending: false })
    .limit(100);

  if (lError) handleDbError(lError);

  return {
    campaign,
    logs: logs || [],
  };
}

/**
 * Create a new notification campaign
 */
export async function createAdminNotification(data: {
  title: string;
  message: string;
  image_url?: string;
  category: string;
  priority: string;
  audience_type: string;
  audience_filters?: Record<string, unknown>;
  deep_link?: string;
  status: 'draft' | 'scheduled';
  scheduled_at?: string | null;
  expires_at?: string | null;
}) {
  const adminUser = await requireAdmin();
  const supabase = await createClient();

  const { data: inserted, error } = await supabase
    .from("admin_notifications")
    .insert({
      ...data,
      created_by: adminUser.id,
      recipient_count: 0,
      success_count: 0,
      failure_count: 0,
    })
    .select()
    .single();

  if (error) handleDbError(error);

  revalidatePath("/admin/notifications");
  return inserted;
}

/**
 * Update an existing notification campaign (draft or scheduled only)
 */
export async function updateAdminNotification(
  id: string,
  data: {
    title: string;
    message: string;
    image_url?: string;
    category: string;
    priority: string;
    audience_type: string;
    audience_filters?: Record<string, unknown>;
    deep_link?: string;
    status: 'draft' | 'scheduled';
    scheduled_at?: string | null;
    expires_at?: string | null;
  }
) {
  await requireAdmin();
  const supabase = await createClient();

  const { data: updated, error } = await supabase
    .from("admin_notifications")
    .update({
      ...data,
      updated_at: new Date().toISOString(),
    })
    .eq("id", id)
    .select()
    .single();

  if (error) handleDbError(error);

  revalidatePath("/admin/notifications");
  revalidatePath(`/admin/notifications/${id}`);
  return updated;
}

/**
 * Duplicate a notification campaign (1-click clone)
 */
export async function duplicateAdminNotification(id: string) {
  const adminUser = await requireAdmin();
  const supabase = await createClient();

  const { data: source, error: fetchErr } = await supabase
    .from("admin_notifications")
    .select("*")
    .eq("id", id)
    .single();

  if (fetchErr) handleDbError(fetchErr);

  const { data: cloned, error: insertErr } = await supabase
    .from("admin_notifications")
    .insert({
      title: `${source.title} (Copy)`,
      message: source.message,
      image_url: source.image_url,
      category: source.category,
      priority: source.priority,
      audience_type: source.audience_type,
      audience_filters: source.audience_filters,
      deep_link: source.deep_link,
      status: "draft",
      created_by: adminUser.id,
      recipient_count: 0,
      success_count: 0,
      failure_count: 0,
    })
    .select()
    .single();

  if (insertErr) handleDbError(insertErr);

  revalidatePath("/admin/notifications");
  return cloned;
}

/**
 * Archive campaign
 */
export async function archiveAdminNotification(id: string) {
  await requireAdmin();
  const supabase = await createClient();

  const { error } = await supabase
    .from("admin_notifications")
    .update({ status: "archived", updated_at: new Date().toISOString() })
    .eq("id", id);

  if (error) handleDbError(error);

  revalidatePath("/admin/notifications");
  revalidatePath(`/admin/notifications/${id}`);
}

/**
 * Restore archived campaign to draft
 */
export async function restoreAdminNotification(id: string) {
  await requireAdmin();
  const supabase = await createClient();

  const { error } = await supabase
    .from("admin_notifications")
    .update({ status: "draft", updated_at: new Date().toISOString() })
    .eq("id", id);

  if (error) handleDbError(error);

  revalidatePath("/admin/notifications");
  revalidatePath(`/admin/notifications/${id}`);
}

/**
 * Soft delete campaign
 */
export async function softDeleteAdminNotification(id: string) {
  await requireAdmin();
  const supabase = await createClient();

  const { error } = await supabase
    .from("admin_notifications")
    .update({ deleted_at: new Date().toISOString() })
    .eq("id", id);

  if (error) handleDbError(error);

  revalidatePath("/admin/notifications");
}

/**
 * Cancel scheduled campaign
 */
export async function cancelScheduledNotification(id: string) {
  await requireAdmin();
  const supabase = await createClient();

  const { error } = await supabase
    .from("admin_notifications")
    .update({ status: "cancelled", updated_at: new Date().toISOString() })
    .eq("id", id);

  if (error) handleDbError(error);

  revalidatePath("/admin/notifications");
  revalidatePath(`/admin/notifications/${id}`);
}

/**
 * Send test notification to target device
 */
export async function sendTestNotificationAction(params: {
  title: string;
  message: string;
  image_url?: string;
  deep_link?: string;
  targetUserId: string;
}) {
  await requireAdmin();
  
  // Call standard notification pipeline
  await sendNotification({
    userIds: params.targetUserId,
    title: `[TEST] ${params.title}`,
    body: params.message,
    type: "general",
    metadata: {
      is_test: true,
      dispatch_nonce: Date.now().toString(),
      image_url: params.image_url || null,
      deep_link: params.deep_link || null,
    },
  });

  return { success: true };
}

/**
 * Send an entire broadcast campaign to targeted users immediately (foreground execution)
 */
export async function sendNotificationCampaignAction(campaignId: string) {
  await requireAdmin();
  const supabaseAdmin = createAdminClient();

  // 1. Fetch campaign
  const { data: campaign, error: fetchError } = await supabaseAdmin
    .from("admin_notifications")
    .select("*")
    .eq("id", campaignId)
    .single();

  if (fetchError) handleDbError(fetchError);

  if (campaign.status === "completed" || campaign.status === "sending") {
    throw new Error("This campaign has already been sent or is currently sending.");
  }

  // 2. Mark sending (lease enables crash recovery by a later worker)
  await supabaseAdmin
    .from("admin_notifications")
    .update({
      status: "sending",
      lease_expires_at: new Date(Date.now() + 15 * 60 * 1000).toISOString(),
    })
    .eq("id", campaignId);

  try {
    // 3. Resolve targeted audience in paginated batches to bypass PostgREST 1000-row cap
    let targetUserIds: string[] = [];
    const audienceType = campaign.audience_type;

    if (audienceType === "selected") {
      targetUserIds = campaign.audience_filters?.userIds || [];
    } else {
      const batchSize = 1000;
      let from = 0;
      let hasMore = true;

      while (hasMore) {
        let userQuery = supabaseAdmin
          .from("profiles")
          .select("id")
          .eq("status", "active")
          .order("id", { ascending: true })
          .range(from, from + batchSize - 1);

        if (audienceType === "customers") {
          userQuery = userQuery.eq("role", "customer");
        } else if (audienceType === "partners") {
          userQuery = userQuery.eq("role", "partner");
        } else if (audienceType === "admins") {
          userQuery = userQuery.eq("role", "admin");
        }

        const { data: users, error: userError } = await userQuery;
        if (userError) throw userError;

        if (users && users.length > 0) {
          users.forEach((u) => targetUserIds.push(u.id));
          from += batchSize;
          if (users.length < batchSize) hasMore = false;
        } else {
          hasMore = false;
        }
      }
    }

    if (targetUserIds.length === 0) {
      await supabaseAdmin
        .from("admin_notifications")
        .update({
          status: "failed",
          recipient_count: 0,
          success_count: 0,
          failure_count: 0,
          updated_at: new Date().toISOString(),
        })
        .eq("id", campaignId);
      throw new Error("Recipient list is empty. Verify your target filters.");
    }

    // 4. Check for spam: warn if another campaign of same type was sent in last 1 hour
    const oneHourAgo = new Date(Date.now() - 60 * 60 * 1000).toISOString();
    const { data: recentSent } = await supabaseAdmin
      .from("admin_notifications")
      .select("id")
      .eq("status", "completed")
      .eq("category", campaign.category)
      .gt("created_at", oneHourAgo)
      .limit(1);

    const hasSpamWarning = recentSent && recentSent.length > 0;

    // 6. Enqueue recipient notifications (ledger-backed). Token presence and
    //    per-device status are recorded as notification_deliveries rows; the
    //    drain worker below / cron handles the actual FCM dispatch.
    const chunkSize = 500;
    const dispatchNonce = Date.now().toString();

    for (let i = 0; i < targetUserIds.length; i += chunkSize) {
      const chunk = targetUserIds.slice(i, i + chunkSize);

      // Dispatch via FCM + User Inbox Database (idempotency built-in)
      await sendNotification({
        userIds: chunk,
        title: campaign.title,
        body: campaign.message,
        type: "general",
        metadata: {
          campaign_id: campaign.id,
          dispatch_nonce: dispatchNonce,
          image_url: campaign.image_url || null,
          deep_link: campaign.deep_link || null,
        },
      });

      // No per-recipient log rows here — delivery state lives in
      // notification_deliveries and is finalised from ledger truth below.
    }

    // 7. Drain inline so "send now" completes promptly. Claims are global
    //    FIFO (oldest first); any other queued campaign rows get dispatched
    //    too, which is safe because claim RPCs use FOR UPDATE SKIP LOCKED.
    const maxDrainPasses = Math.ceil(targetUserIds.length / 200) * 2 + 5;
    let stillPending = 0;
    for (let pass = 0; pass < maxDrainPasses; pass++) {
      await drainNotificationDeliveries({ batchSize: 450 });
      stillPending = await countPendingDeliveries(supabaseAdmin, campaignId);
      if (stillPending === 0) break;
    }

    // 8. Finalise from ledger truth (honest counters; marks completed only
    //    when every delivery row is terminal).
    await refreshCampaignStats(supabaseAdmin, campaignId);
    if (stillPending > 0) {
      await supabaseAdmin
        .from("admin_notifications")
        .update({
          status: "sending",
          lease_expires_at: new Date(Date.now() + 15 * 60 * 1000).toISOString(),
          updated_at: new Date().toISOString(),
        })
        .eq("id", campaignId);
    }

    const { data: final, error: finalErr } = await supabaseAdmin
      .from("admin_notifications")
      .select("status, recipient_count, success_count, failure_count")
      .eq("id", campaignId)
      .single();

    if (finalErr) handleDbError(finalErr);
    const result = (final || {}) as CampaignSendResult;

    revalidatePath("/admin/notifications");
    revalidatePath(`/admin/notifications/${campaignId}`);

    return {
      success: true,
      status: result.status,
      recipients: result.recipient_count,
      successCount: result.success_count,
failureCount: result.failure_count,
      spamWarning: hasSpamWarning,
    };
  } catch (err) {
    console.error("[sendCampaign] Error:", err);
    await supabaseAdmin
      .from("admin_notifications")
      .update({
        status: "failed",
        updated_at: new Date().toISOString(),
      })
      .eq("id", campaignId);

    revalidatePath("/admin/notifications");
    revalidatePath(`/admin/notifications/${campaignId}`);
    throw err;
  }
}

/**
 * ─── TEMPLATES CRUD OPERATIONS ──────────────────────────────
 */

export async function getNotificationTemplates() {
  await requireAdmin();
  const supabase = await createClient();

  const { data, error } = await supabase
    .from("notification_templates")
    .select("*")
    .order("name", { ascending: true });

  if (error) handleDbError(error);
  return data || [];
}

export async function saveNotificationTemplate(data: {
  id?: string;
  name: string;
  title: string;
  message: string;
  image_url?: string;
  category: string;
  priority: string;
  deep_link?: string;
}) {
  const adminUser = await requireAdmin();
  const supabase = await createClient();

  if (data.id) {
    const { data: updated, error } = await supabase
      .from("notification_templates")
      .update({
        name: data.name,
        title: data.title,
        message: data.message,
        image_url: data.image_url || null,
        category: data.category,
        priority: data.priority,
        deep_link: data.deep_link || null,
        updated_at: new Date().toISOString(),
      })
      .eq("id", data.id)
      .select()
      .single();

    if (error) handleDbError(error);
    return updated;
  } else {
    const { data: inserted, error } = await supabase
      .from("notification_templates")
      .insert({
        name: data.name,
        title: data.title,
        message: data.message,
        image_url: data.image_url || null,
        category: data.category,
        priority: data.priority,
        deep_link: data.deep_link || null,
        created_by: adminUser.id,
      })
      .select()
      .single();

    if (error) handleDbError(error);
    return inserted;
  }
}

export async function deleteNotificationTemplate(id: string) {
  await requireAdmin();
  const supabase = await createClient();

  const { error } = await supabase
    .from("notification_templates")
    .delete()
    .eq("id", id);

  if (error) handleDbError(error);
}

/**
 * Bulk Action Handlers
 */
export async function bulkArchiveNotifications(ids: string[]) {
  await requireAdmin();
  const supabase = await createClient();

  const { error } = await supabase
    .from("admin_notifications")
    .update({ status: "archived", updated_at: new Date().toISOString() })
    .in("id", ids);

  if (error) handleDbError(error);
  revalidatePath("/admin/notifications");
}

export async function bulkDeleteNotifications(ids: string[]) {
  await requireAdmin();
  const supabase = await createClient();

  const { error } = await supabase
    .from("admin_notifications")
    .update({ deleted_at: new Date().toISOString() })
    .in("id", ids);

  if (error) handleDbError(error);
  revalidatePath("/admin/notifications");
}

export async function bulkRestoreNotifications(ids: string[]) {
  await requireAdmin();
  const supabase = await createClient();

  const { error } = await supabase
    .from("admin_notifications")
    .update({ status: "draft", updated_at: new Date().toISOString() })
    .in("id", ids);

  if (error) handleDbError(error);
  revalidatePath("/admin/notifications");
}
