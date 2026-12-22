"use client";

import { useEffect, useState, useRef, useCallback, useMemo } from "react";
import { useRouter, usePathname } from "next/navigation";
import { createClient } from "@/utils/supabase/client";
import type { AppNotification } from "@/lib/types";
import type { RealtimePostgresChangesPayload, AuthChangeEvent, Session } from "@supabase/supabase-js";
import { Capacitor } from "@capacitor/core";
import { playJobAlertTone } from "@/lib/sound";
import { IN_APP_AUDIBLE_TYPES, shouldChimeInApp } from "@/lib/notifications/types";
import type { Portal } from "@/lib/notifications/types";
import { reportNotificationReceipt } from "@/app/actions/notification-receipts";
import { formatNotificationTime } from "@/utils/dateFormat";

// ─── Icon Map ────────────────────────────────────────────
const typeIcons: Record<string, string> = {
  new_job_offer: "campaign",
  booking_created: "receipt_long",
  booking_confirmed: "check_circle",
  partner_assigned: "work",
  partner_reassigned: "swap_horiz",
  service_started: "play_circle",
  service_completed: "task_alt",
  booking_cancelled: "cancel",
  extension_requested: "timer",
  general: "info",
};

const typeColors: Record<string, string> = {
  new_job_offer: "bg-emerald-500/10 text-emerald-600",
  booking_created: "bg-blue-500/10 text-blue-600",
  booking_confirmed: "bg-indigo-500/10 text-indigo-600",
  partner_assigned: "bg-cyan-500/10 text-cyan-600",
  partner_reassigned: "bg-amber-500/10 text-amber-600",
  service_started: "bg-purple-500/10 text-purple-600",
  service_completed: "bg-emerald-500/10 text-emerald-600",
  booking_cancelled: "bg-red-500/10 text-red-600",
  extension_requested: "bg-orange-500/10 text-orange-600",
  general: "bg-gray-500/10 text-gray-600",
};


// ─── Time Ago with Absolute Fallback ────────────────────────────────────────────────
function formatNotificationTimeWithFallback(dateStr: string): string {
  const seconds = Math.floor(
    (Date.now() - new Date(dateStr).getTime()) / 1000
  );
  if (seconds < 60) return "Just now";
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes}m ago`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours}h ago`;
  const days = Math.floor(hours / 24);
  if (days < 7) return `${days}d ago`;
  // Fallback to absolute IST timestamp for older notifications
  return formatNotificationTime(dateStr);
}

// ─── Notification Bell Component ────────────────────────────

const PAGE_SIZE = 15;

export default function NotificationBell({ userId: initialUserId = null }: { userId?: string | null }) {
  const router = useRouter();
  const pathname = usePathname();
  // Portal gate for role-aware in-app chimes (canonical CHANNELS source).
  const portal: Portal = pathname.startsWith("/partner")
    ? "partner"
    : pathname.startsWith("/admin")
      ? "admin"
      : pathname.startsWith("/customer")
        ? "customer"
        : "other";
  const [notifications, setNotifications] = useState<AppNotification[]>([]);
  const [unreadCount, setUnreadCount] = useState(0);
  const [isOpen, setIsOpen] = useState(false);
  const [loading, setLoading] = useState(false);
  const [hasMore, setHasMore] = useState(true);
  const [page, setPage] = useState(0);
  const [userId, setUserId] = useState<string | null>(initialUserId);
  const dropdownRef = useRef<HTMLDivElement>(null);

  const supabase = useMemo(() => createClient(), []);

  // ─── Fetch notifications ────────────────────────────────────
  const fetchNotifications = useCallback(
    async (pageNum: number, append = false) => {
      if (!userId) return;
      setLoading(true);
      const from = pageNum * PAGE_SIZE;
      const to = from + PAGE_SIZE - 1;

      const { data, error } = await supabase
        .from("notifications")
        .select("*")
        .eq("user_id", userId)
        .order("created_at", { ascending: false })
        .range(from, to);

      if (!error && data) {
        const typed = data as AppNotification[];
        setNotifications((prev) => (append ? [...prev, ...typed] : typed));
        setHasMore(typed.length === PAGE_SIZE);
      }
      setLoading(false);
    },
    [supabase, userId]
  );

  // ─── Fetch unread count ─────────────────────────────────────
  const fetchUnreadCount = useCallback(async () => {
    if (!userId) return;
    const { count, error } = await supabase
      .from("notifications")
      .select("id", { count: "exact", head: true })
      .eq("user_id", userId)
      .eq("is_read", false);

    if (!error && count !== null) {
      setUnreadCount(count);
    }
  }, [supabase, userId]);

  // ─── Handle Auth State Changes ──────────────────────────────
  useEffect(() => {
    const fetchUnread = async (uid: string) => {
      const { count, error } = await supabase
        .from("notifications")
        .select("id", { count: "exact", head: true })
        .eq("user_id", uid)
        .eq("is_read", false);

      if (!error && count !== null) {
        setUnreadCount(count);
      }
    };

    const getInitialUser = async () => {
      // Server layouts pass the userId so we skip a network getUser() here.
      // Fallback (client-only admin shell): read the local session, which is
      // persisted locally and does not hit the Auth server. RLS still scopes
      // every notification query to the real user.
      if (initialUserId) {
        fetchUnread(initialUserId);
        return;
      }
      const { data: { session } } = await supabase.auth.getSession();
      if (session?.user) {
        setUserId(session.user.id);
        fetchUnread(session.user.id);
      }
    };
    void getInitialUser();

    const { data: { subscription } } = supabase.auth.onAuthStateChange((_event: AuthChangeEvent, session: Session | null) => {
      if (session?.user) {
        setUserId(session.user.id);
        fetchUnread(session.user.id);
      } else {
        setUserId(null);
        setNotifications([]);
        setUnreadCount(0);
      }
    });

    return () => {
      subscription.unsubscribe();
    };
  }, [supabase, initialUserId]);

  // ─── Realtime Postgres Changes Subscription ────────────────
  useEffect(() => {
    if (!userId) return;

    const isDev = process.env.NODE_ENV === "development";

    const channel = supabase
      .channel(`user-notifications-${userId}`)
      .on(
        "postgres_changes",
        {
          event: "*",
          schema: "public",
          table: "notifications",
          filter: `user_id=eq.${userId}`,
        },
        (payload: RealtimePostgresChangesPayload<AppNotification>) => {
          if (isDev) {
            console.log(`[Notification Pipeline] [3. REALTIME_EMIT] Event: ${payload.eventType}, User: ${userId}`, payload);
          }

          if (payload.eventType === "INSERT") {
            const newNotif = payload.new as AppNotification;
            setNotifications((prev) => [newNotif, ...prev]);
            setUnreadCount((c) => c + 1);

            // ── Role-aware in-app alert for urgent notifications ──────────
            // When an urgent notification arrives while the user is actively
            // using the app (foreground), FCM suppresses the system tray
            // notification. We compensate with a Web Audio alert tone and a
            // brief visual flash on the bell button so they never miss it.
            // Mirrors the OS channel rule: job alerts chime for partners,
            // critical alerts chime for everyone.
            if (shouldChimeInApp(newNotif.type, portal)) {
              // On native, the OS local notification (scheduled in MobileSetup)
              // already plays the alert sound, so only chime on the web build
              // to avoid a doubled/overlapping alert tone.
              if (!Capacitor.isNativePlatform()) {
                playJobAlertTone(4);
              }
              const bellBtn = document.getElementById("notification-bell-trigger");
              if (bellBtn) {
                bellBtn.classList.add("ring-2", "ring-secondary", "ring-offset-1");
                setTimeout(() => bellBtn.classList.remove("ring-2", "ring-secondary", "ring-offset-1"), 4000);
              }
            }
          } else if (payload.eventType === "DELETE") {
            const oldNotif = payload.old as { id: string };
            setNotifications((prev) => prev.filter((n) => n.id !== oldNotif.id));
            fetchUnreadCount();
          } else if (payload.eventType === "UPDATE") {
            const updatedNotif = payload.new as AppNotification;
            setNotifications((prev) =>
              prev.map((n) => (n.id === updatedNotif.id ? updatedNotif : n))
            );
            fetchUnreadCount();
          }
        }
      )
      .subscribe((status: string, err?: Error) => {
        if (isDev) {
          console.log(`[Notification Realtime] Subscription status: ${status}`, err || "");
        }
      });

    return () => {
      supabase.removeChannel(channel);
    };
  }, [userId, supabase, fetchUnreadCount, portal]);

  // ─── Cache Invalidation Event Listener ──────────────────────
  useEffect(() => {
    if (!userId) return;

    const handleInvalidation = () => {
      console.log("[Notification Bell] phs-cache-invalidated event received. Refreshing unread count.");
      void fetchUnreadCount();
      if (isOpen) {
        setPage(0);
        void fetchNotifications(0);
      }
    };

    window.addEventListener("phs-cache-invalidated", handleInvalidation);
    return () => {
      window.removeEventListener("phs-cache-invalidated", handleInvalidation);
    };
  }, [userId, isOpen, fetchUnreadCount, fetchNotifications]);


  // ─── Click outside to close ─────────────────────────────────
  useEffect(() => {
    function handleClickOutside(e: MouseEvent) {
      if (
        dropdownRef.current &&
        !dropdownRef.current.contains(e.target as Node)
      ) {
        setIsOpen(false);
      }
    }
    if (isOpen) {
      document.addEventListener("mousedown", handleClickOutside);
    }
    return () => document.removeEventListener("mousedown", handleClickOutside);
  }, [isOpen]);

  // ─── Actions ────────────────────────────────────────────────
  async function markAsRead(notifId: string) {
    console.log(`[Notification Pipeline] [8. READ_STATE] NotificationId: ${notifId}, Action: MARK_READ`);

    const targetNotif = notifications.find((n) => n.id === notifId);

    const { error } = await supabase
      .from("notifications")
      .update({ is_read: true })
      .eq("id", notifId);

    if (!error) {
      setNotifications((prev) =>
        prev.map((n) => (n.id === notifId ? { ...n, is_read: true } : n))
      );
      setUnreadCount((c) => Math.max(0, c - 1));

      // Hard receipt: the user read this row → ledger "read".
      if (targetNotif) {
        void reportNotificationReceipt({
          event: "read",
          notificationId: notifId,
          type: targetNotif.type,
          metadata: (targetNotif.metadata as Record<string, unknown> | null | undefined) ?? null,
        });
      }
    }
  }

  const handleNotificationItemClick = async (notif: AppNotification) => {
    setIsOpen(false);
    if (!notif.is_read) {
      await markAsRead(notif.id);
    }

    const bookingId = notif.booking_id || (notif.metadata?.booking_id as string | undefined);
    const deepLink =
      (notif.metadata?.deep_link as string | undefined) ||
      (notif.metadata?.deepLink as string | undefined);

    console.log(`[Notification Pipeline] [7. TAP_ACTION] Source: Bell, BookingId: ${bookingId}, DeepLink: ${deepLink}, Type: ${notif.type}`);

    if (bookingId) {
      const path = pathname || "";
      if (path.startsWith("/partner")) {
        router.push("/partner/jobs");
      } else if (path.startsWith("/admin")) {
        router.push("/admin/bookings");
      } else {
        router.push(`/customer/bookings/${bookingId}/tracking`);
      }
      return;
    }

    if (deepLink && typeof deepLink === "string") {
      const trimmedLink = deepLink.trim();
      if (trimmedLink.startsWith("/") && !trimmedLink.startsWith("//")) {
        router.push(trimmedLink);
      } else if (trimmedLink.startsWith("http://") || trimmedLink.startsWith("https://")) {
        try {
          const parsedUrl = new URL(trimmedLink);
          if (parsedUrl.origin === window.location.origin) {
            router.push(parsedUrl.pathname + parsedUrl.search + parsedUrl.hash);
          } else {
            window.open(trimmedLink, "_blank");
          }
        } catch {
          // ignore invalid URL
        }
      }
    }
  };

  async function deleteNotification(e: React.MouseEvent, notifId: string) {
    e.stopPropagation(); // Avoid triggering navigation/markRead on item button
    console.log(`[Notification Pipeline] [8. READ_STATE] NotificationId: ${notifId}, Action: DELETE`);

    const { error } = await supabase
      .from("notifications")
      .delete()
      .eq("id", notifId);

    if (!error) {
      const deletedNotif = notifications.find((n) => n.id === notifId);
      setNotifications((prev) => prev.filter((n) => n.id !== notifId));
      if (deletedNotif && !deletedNotif.is_read) {
        setUnreadCount((c) => Math.max(0, c - 1));
      }
    }
  }

  async function markAllAsRead() {
    if (!userId) return;
    console.log(`[Notification Pipeline] [8. READ_STATE] UserId: ${userId}, Action: MARK_ALL_READ`);

    // Capture the affected rows first so we can report an exact "read" receipt
    // for each (works regardless of which page of the bell is loaded).
    const { data: unreadRows } = await supabase
      .from("notifications")
      .select("id, type, metadata")
      .eq("user_id", userId)
      .eq("is_read", false);

    const { error } = await supabase
      .from("notifications")
      .update({ is_read: true })
      .eq("user_id", userId)
      .eq("is_read", false);

    if (!error) {
      setNotifications((prev) =>
        prev.map((n) => ({ ...n, is_read: true }))
      );
      setUnreadCount(0);

      for (const n of unreadRows || []) {
        const row = n as {
          id: string;
          type: AppNotification["type"];
          metadata?: Record<string, unknown> | null;
        };
        void reportNotificationReceipt({
          event: "read",
          notificationId: row.id,
          type: row.type,
          metadata: row.metadata ?? null,
        });
      }
    }
  }

  function loadMore() {
    const nextPage = page + 1;
    setPage(nextPage);
    fetchNotifications(nextPage, true);
  }

  return (
    <div className="relative" ref={dropdownRef}>
      {/* Bell Button */}
      <button
        id="notification-bell-trigger"
        onClick={() => {
          const nextOpen = !isOpen;
          setIsOpen(nextOpen);
          if (nextOpen) {
            setPage(0);
            fetchNotifications(0);
          }
        }}
        className="relative w-9 h-9 sm:w-10 sm:h-10 md:w-12 md:h-12 flex items-center justify-center rounded-xl md:rounded-2xl bg-surface-container text-on-surface-variant hover:bg-secondary hover:text-primary transition-all active:scale-95 cursor-pointer shrink-0"
        aria-label="Notifications"
      >
        <span
          className="material-symbols-outlined text-[22px]"
          style={
            unreadCount > 0
              ? { fontVariationSettings: "'FILL' 1" }
              : undefined
          }
        >
          notifications
        </span>
        {unreadCount > 0 && (
          <span className="absolute -top-0.5 -right-0.5 min-w-5 h-5 flex items-center justify-center rounded-full bg-red-500 text-white text-[10px] font-bold px-1 shadow-lg animate-bounce">
            {unreadCount > 99 ? "99+" : unreadCount}
          </span>
        )}
      </button>

      {/* Dropdown Panel */}
      {isOpen && (
        <div
          id="notification-dropdown"
          className="fixed md:absolute left-4 right-4 md:left-auto md:right-0 top-20 md:top-full mt-3 md:w-90 max-h-120 bg-surface-container-lowest border border-outline-variant/30 rounded-2xl shadow-2xl z-100 flex flex-col overflow-hidden"
          style={{ animation: "slideDown 0.2s ease-out" }}
        >
          {/* Header */}
          <div className="flex items-center justify-between px-5 py-4 border-b border-outline-variant/20">
            <h3 className="text-sm font-bold text-primary tracking-tight">
              Notifications
            </h3>
            <div className="flex items-center gap-2">
              {unreadCount > 0 && (
                <button
                  onClick={markAllAsRead}
                  className="text-[11px] font-bold text-secondary hover:text-primary transition-colors uppercase tracking-wider cursor-pointer"
                >
                  Mark all read
                </button>
              )}
              <button
                onClick={() => setIsOpen(false)}
                className="p-1 text-on-surface-variant hover:text-primary transition-colors rounded-lg cursor-pointer"
              >
                <span className="material-symbols-outlined text-[18px]">
                  close
                </span>
              </button>
            </div>
          </div>

          {/* Notification List */}
          <div className="flex-1 overflow-y-auto no-scrollbar">
            {notifications.length === 0 && !loading ? (
              /* Empty State */
              <div className="flex flex-col items-center justify-center py-12 px-6 text-center">
                <div className="w-16 h-16 rounded-full bg-surface-container flex items-center justify-center mb-4">
                  <span className="material-symbols-outlined text-3xl text-on-surface-variant/40">
                    notifications_off
                  </span>
                </div>
                <p className="text-sm font-bold text-on-surface-variant mb-1">
                  All caught up!
                </p>
                <p className="text-xs text-on-surface-variant/60">
                  No notifications yet. We&apos;ll let you know when something
                  happens.
                </p>
              </div>
            ) : (
              notifications.map((notif) => {
                const iconName = typeIcons[notif.type] || "info";
                const colorClass =
                  typeColors[notif.type] || "bg-gray-500/10 text-gray-600";

                return (
                  <div
                    key={notif.id}
                    onClick={() => handleNotificationItemClick(notif)}
                    className={`w-full flex items-start gap-3 px-5 py-3.5 border-b border-outline-variant/10 transition-colors hover:bg-surface-container-low/60 cursor-pointer ${!notif.is_read ? "bg-secondary/5" : ""
                      }`}
                  >
                    {/* Icon */}
                    <div
                      className={`shrink-0 w-9 h-9 rounded-xl flex items-center justify-center mt-0.5 ${colorClass} ${IN_APP_AUDIBLE_TYPES.has(notif.type) && !notif.is_read ? "ring-1 ring-secondary/40" : ""}`}
                    >
                      <span className={`material-symbols-outlined text-[18px] ${IN_APP_AUDIBLE_TYPES.has(notif.type) && !notif.is_read ? "animate-pulse" : ""}`}
                        style={IN_APP_AUDIBLE_TYPES.has(notif.type) ? { fontVariationSettings: "'FILL' 1" } : undefined}>
                        {iconName}
                      </span>
                    </div>

                    {/* Content */}
                    <div className="flex-1 min-w-0">
                      <div className="flex items-center justify-between gap-2 mb-0.5">
                        <span
                          className="text-left font-bold text-[13px] truncate hover:underline text-primary flex-1 select-none"
                        >
                          {notif.title}
                        </span>
                        <div className="flex items-center gap-1.5">
                          {!notif.is_read && (
                            <span className="shrink-0 w-2 h-2 rounded-full bg-secondary" />
                          )}
                          <button
                            onClick={(e: React.MouseEvent) => deleteNotification(e, notif.id)}
                            className="p-1 text-on-surface-variant/40 hover:text-error hover:bg-error/5 rounded-lg transition-colors cursor-pointer"
                            title="Delete notification"
                          >
                            <span className="material-symbols-outlined text-[14px]">
                              delete
                            </span>
                          </button>
                        </div>
                      </div>
                      <p className="text-[12px] text-on-surface-variant/70 line-clamp-2 leading-relaxed">
                        {notif.body}
                      </p>

                      {/* Banner Image Preview */}
                      {Boolean(notif.metadata?.image_url || notif.metadata?.imageUrl) && (
                        <div className="mt-2 w-full aspect-2/1 rounded-lg overflow-hidden border border-outline-variant/15 relative bg-surface-container">
                          {/* eslint-disable-next-line @next/next/no-img-element */}
                          <img
                            src={String(notif.metadata?.image_url || notif.metadata?.imageUrl)}
                            alt={notif.title}
                            className="w-full h-full object-cover"
                            loading="lazy"
                          />
                        </div>
                      )}

                      <p className="text-[10px] text-on-surface-variant/40 mt-1.5 font-bold uppercase tracking-wider">
                        {formatNotificationTimeWithFallback(notif.created_at)}
                      </p>
                    </div>
                  </div>
                );
              })
            )}

            {/* Load More */}
            {hasMore && notifications.length > 0 && (
              <div className="px-5 py-3">
                <button
                  onClick={loadMore}
                  disabled={loading}
                  className="w-full py-2.5 text-[12px] font-bold text-secondary uppercase tracking-wider hover:bg-surface-container-low rounded-xl transition-colors disabled:opacity-50 cursor-pointer"
                >
                  {loading ? "Loading..." : "Load More"}
                </button>
              </div>
            )}

            {/* Inline Loading */}
            {loading && notifications.length === 0 && (
              <div className="flex items-center justify-center py-12">
                <div className="w-6 h-6 border-2 border-secondary border-t-transparent rounded-full animate-spin" />
              </div>
            )}
          </div>
        </div>
      )}
    </div>
  );
}

