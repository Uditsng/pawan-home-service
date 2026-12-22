"use client";

import { useState, useTransition, useEffect, useCallback } from "react";
import { createClient } from "@/utils/supabase/client";
import { useRefreshableData } from "@/lib/refresh/RefreshContext";
import {
  rejectJob,
  startRoute,
  reachLocation,
  verifyArrivalOtp,
  requestCompletion,
  verifyCompletionOtp,
  claimJobOffer,
  declineJobOffer,
} from "../actions";
import type { BookingWithDetails, BookingExtension, BookingQuote } from "@/lib/types";
import type { RealtimePostgresChangesPayload } from "@supabase/supabase-js";
import { requestExtensionAction } from "@/app/actions/extensions";
import QuotationWorkflow from "@/components/QuotationWorkflow";
import ServiceCardThumbnail from "@/components/ServiceCardThumbnail";
import { startJobRinger, stopJobRinger } from "@/lib/sound";

// ─── Types ────────────────────────────────────────────────────

export interface RawService {
  title: string;
  category?: string;
  image_url?: string | null;
  subcategories?: { icon_name: string } | null;
}

export interface RawBooking {
  id: string;
  service_id: string;
  city: string | null;
  area: string | null;
  pincode: string | null;
  scheduled_date: string | null;
  total_amount: number | string | null;
  address: string | null;
  latitude?: number | null;
  longitude?: number | null;
  meeting_location?: string | null;
  destination?: string | null;
  expected_bags?: number | null;
  services: RawService | RawService[] | null;
}

export interface RawOfferRow {
  id: string;
  booking_id: string;
  broadcast_tier: number;
  created_at: string;
  bookings: RawBooking | RawBooking[] | null;
}

interface JobOffer {
  id: string;
  booking_id: string;
  broadcast_tier: number;
  created_at: string;
  bookings: {
    id: string;
    service_id: string;
    city: string | null;
    area: string | null;
    pincode: string | null;
    scheduled_date: string | null;
    total_amount: number;
    address: string | null;
    latitude?: number | null;
    longitude?: number | null;
    meeting_location?: string | null;
    destination?: string | null;
    expected_bags?: number | null;
    services: { title: string; category?: string; image_url?: string | null; subcategories?: { icon_name: string } | null } | null;
  } | null;
}

interface JobsClientProps {
  assignedJobs: BookingWithDetails[];
  activeJobs: BookingWithDetails[];
  completedJobs: BookingWithDetails[];
  offeredJobs: JobOffer[];
  partnerId: string;
  commissionPercent?: number;
}

type TabKey = "offers" | "assigned" | "active" | "completed";

export default function JobsClient({
  assignedJobs,
  activeJobs,
  completedJobs,
  offeredJobs: initialOfferedJobs,
  partnerId,
}: JobsClientProps) {
  const [activeTab, setActiveTab]     = useState<TabKey>("offers");
  const [isPending, startTransition]  = useTransition();
  const [actionError, setActionError]   = useState<string | null>(null);
  const [actionSuccess, setActionSuccess] = useState<string | null>(null);
  const [enteredOtps, setEnteredOtps]   = useState<Record<string, string>>({});
  const [currentTime, setCurrentTime]   = useState<Date>(new Date());
  const [cashConfirmIds, setCashConfirmIds] = useState<Record<string, boolean>>({});

  // Time Extension states
  const [extensionModalOpen, setExtensionModalOpen] = useState(false);
  const [extensionJob, setExtensionJob] = useState<BookingWithDetails | null>(null);
  const [pricingOptions, setPricingOptions] = useState<{ duration_minutes: number; price: number }[]>([]);
  const [selectedExtMinutes, setSelectedExtMinutes] = useState<number>(60);

  // Quotes states
  const [activeQuoteFormId, setActiveQuoteFormId] = useState<string | null>(null);

  const getHourlyTimeRemaining = useCallback((job: BookingWithDetails) => {
    if (job.status !== "in_progress" || !job.started_at || !job.selected_duration_minutes) {
      return 0;
    }
    const startedAtMs = new Date(job.started_at).getTime();
    const durationMs = job.selected_duration_minutes * 60 * 1000;
    const expireTimeMs = startedAtMs + durationMs;
    const diff = expireTimeMs - currentTime.getTime();
    return Math.max(0, Math.floor(diff / 1000));
  }, [currentTime]);

  const formatSecondsLeft = useCallback((seconds: number) => {
    if (seconds <= 0) return "00:00:00";
    const hrs = Math.floor(seconds / 3600);
    const mins = Math.floor((seconds % 3600) / 60);
    const secs = seconds % 60;
    return `${hrs.toString().padStart(2, '0')}:${mins.toString().padStart(2, '0')}:${secs.toString().padStart(2, '0')}`;
  }, []);

  useEffect(() => {
    const timer = setInterval(() => {
      setCurrentTime(new Date());
    }, 1000);
    return () => clearInterval(timer);
  }, []);

  // Reject modal state
  const [rejectModalOpen, setRejectModalOpen]   = useState(false);
  const [rejectBookingId, setRejectBookingId]   = useState<string | null>(null);
  const [rejectReason, setRejectReason]         = useState("");

  // Claiming & declining states for individual offer cards
  const [claimingId, setClaimingId] = useState<string | null>(null);
  const [decliningId, setDecliningId] = useState<string | null>(null);

  // ─── Supabase Realtime: subscribe to my job offers ──────────
  const [offeredJobs, setOfferedJobs] = useState<JobOffer[]>(initialOfferedJobs);

  const refreshOffers = useCallback(async () => {
    const supabase = createClient();
    const { data } = await supabase
      .from("booking_job_offers")
      .select(`
        id, booking_id, broadcast_tier, created_at,
        bookings:booking_id (
          id, service_id, city, area, pincode, scheduled_date, total_amount, address,
          latitude, longitude,
          services:service_id ( title, category, image_url, subcategories ( icon_name ) )
        )
      `)
      .eq("status", "offered")
      .order("created_at", { ascending: false });

    const mapped = (data as unknown as RawOfferRow[] || []).map((row) => {
      const rawBooking = Array.isArray(row.bookings) ? row.bookings[0] : row.bookings;
      const rawService = rawBooking?.services
        ? (Array.isArray(rawBooking.services) ? rawBooking.services[0] : rawBooking.services)
        : null;

      return {
        id: row.id,
        booking_id: row.booking_id,
        broadcast_tier: row.broadcast_tier,
        created_at: row.created_at,
        bookings: rawBooking
          ? {
              id: rawBooking.id,
              service_id: rawBooking.service_id,
              city: rawBooking.city,
              area: rawBooking.area,
              pincode: rawBooking.pincode,
              scheduled_date: rawBooking.scheduled_date,
              total_amount: Number(rawBooking.total_amount || 0),
              address: rawBooking.address,
              latitude: rawBooking.latitude,
              longitude: rawBooking.longitude,
              services: rawService
                ? {
                    title: rawService.title,
                    category: rawService.category,
                    image_url: rawService.image_url,
                    subcategories: rawService.subcategories,
                  }
                : null,
            }
          : null,
      };
    });

    setOfferedJobs(mapped);
  }, []);

  useEffect(() => {
    const supabase = createClient();

    // Subscribe to changes on booking_job_offers for this user's rows
    const channel = supabase
      .channel("partner-job-offers")
      .on(
        "postgres_changes",
        {
          event: "*",
          schema: "public",
          table: "booking_job_offers",
          filter: `partner_id=eq.${partnerId}`,
        },
        (payload: RealtimePostgresChangesPayload<Record<string, unknown>>) => {
          if (payload.eventType === "INSERT") {
            startJobRinger();
          }
          // Refetch on any change (insert/update)
          void refreshOffers();
        }
      )
      .subscribe();

    return () => {
      stopJobRinger();
      void supabase.removeChannel(channel);
    };
  }, [refreshOffers, partnerId]);

  // Polling for active jobs, extensions, quotes
  const fetchJobsData = useCallback(async () => {
    const supabase = createClient();
    
    const [assignedRes, activeRes, completedRes] = await Promise.all([
      supabase
        .from("bookings")
        .select("*, services:service_id(title, category, image_url, subcategories(icon_name)), customer:customer_id(full_name)")
        .eq("partner_id", partnerId)
        .in("status", ["assigned", "confirmed"])
        .order("scheduled_date", { ascending: true }),
      supabase
        .from("bookings")
        .select("*, services:service_id(title, category, image_url, subcategories(icon_name)), customer:customer_id(full_name)")
        .eq("partner_id", partnerId)
        .in("status", ["accepted", "professional_en_route", "professional_arrived", "otp_pending", "in_progress"])
        .order("scheduled_date", { ascending: true }),
      supabase
        .from("bookings")
        .select("*, services:service_id(title, category, image_url, subcategories(icon_name)), customer:customer_id(full_name)")
        .eq("partner_id", partnerId)
        .eq("status", "completed")
        .order("completed_at", { ascending: false })
        .limit(20)
    ]);

    const activeList = (activeRes.data || []) as BookingWithDetails[];
    const assignedList = (assignedRes.data || []) as BookingWithDetails[];
    const completedList = (completedRes.data || []) as BookingWithDetails[];

    // Fetch extensions
    let groupedExtensions: Record<string, BookingExtension[]> = {};
    if (activeList.length > 0) {
      const { data: exts } = await supabase
        .from("booking_extensions")
        .select("*")
        .in("booking_id", activeList.map(j => j.id))
        .order("created_at", { ascending: false });
      if (exts) {
        const typedExts = exts as BookingExtension[];
        groupedExtensions = typedExts.reduce<Record<string, BookingExtension[]>>((acc, row) => {
          if (!acc[row.booking_id]) acc[row.booking_id] = [];
          acc[row.booking_id].push(row);
          return acc;
        }, {});
      }
    }

    // Fetch quotes
    const quoteMap: Record<string, BookingQuote> = {};
    const allJobIds = [...assignedList, ...activeList].map((j) => j.id);
    if (allJobIds.length > 0) {
      const { data: quotes } = await supabase
        .from("booking_quotes")
        .select("*, booking_quote_items(*)")
        .in("booking_id", allJobIds)
        .order("created_at", { ascending: false });
      
      if (quotes) {
        const typedQuotes = quotes as unknown as BookingQuote[];
        typedQuotes.forEach((q) => {
          if (!quoteMap[q.booking_id]) {
            quoteMap[q.booking_id] = q;
          }
        });
      }
    }

    return {
      assigned: assignedList,
      active: activeList,
      completed: completedList,
      extensionsMap: groupedExtensions,
      quotesMap: quoteMap,
    };
  }, [partnerId]);

  const { data: jobsPayload, refresh: forceRefreshJobs } = useRefreshableData(
    `partner_jobs_${partnerId}`,
    fetchJobsData,
    {
      initialData: {
        assigned: assignedJobs,
        active: activeJobs,
        completed: completedJobs,
        extensionsMap: {} as Record<string, BookingExtension[]>,
        quotesMap: {} as Record<string, BookingQuote>,
      },
      cachePolicy: "none",
      pollingInterval: 15000, // 15s smart polling fallback
    }
  );

  const assigned = jobsPayload?.assigned || assignedJobs;
  const active = jobsPayload?.active || activeJobs;
  const completed = jobsPayload?.completed || completedJobs;
  const extensionsMap = jobsPayload?.extensionsMap || {};
  const quotesMap = jobsPayload?.quotesMap || {};

  // Realtime subscription for changes on partner's bookings
  useEffect(() => {
    const supabase = createClient();
    const channel = supabase
      .channel(`partner-bookings-${partnerId}`)
      .on(
        "postgres_changes",
        {
          event: "*",
          schema: "public",
          table: "bookings",
          filter: `partner_id=eq.${partnerId}`,
        },
        () => {
          void forceRefreshJobs();
        }
      )
      .subscribe();

    return () => {
      void supabase.removeChannel(channel);
    };
  }, [partnerId, forceRefreshJobs]);

  const fetchPricingOptionsForJob = async (serviceId: string) => {
    try {
      const supabase = createClient();
      const { data } = await supabase
        .from("service_duration_pricing")
        .select("duration_minutes, price")
        .eq("service_id", serviceId)
        .order("duration_minutes", { ascending: true });
      if (data) {
        setPricingOptions(data);
        if (data.length > 0) {
          setSelectedExtMinutes(data[0].duration_minutes);
        }
      }
    } catch (err) {
      console.error("Error fetching pricing options:", err);
    }
  };

  const openExtensionModal = (job: BookingWithDetails) => {
    setExtensionJob(job);
    setPricingOptions([]);
    setExtensionModalOpen(true);
    void fetchPricingOptionsForJob(job.service_id);
  };

  const handleRequestExtensionSubmit = async () => {
    if (!extensionJob) return;
    setActionError(null);
    setActionSuccess(null);
    setExtensionModalOpen(false);
    
    startTransition(async () => {
      const res = await requestExtensionAction(extensionJob.id, selectedExtMinutes);
      if (res.success) {
        setActionSuccess("Time extension requested successfully!");
        void forceRefreshJobs();
      } else {
        setActionError(res.error || "Failed to request extension.");
      }
    });
  };

  // ─── Tabs ─────────────────────────────────────────────────────
  const tabs: { key: TabKey; label: string; count: number; dot?: boolean }[] = [
    { key: "offers",    label: "Job Offers", count: offeredJobs.length, dot: offeredJobs.length > 0 },
    { key: "assigned",  label: "Assigned",   count: assigned.length },
    { key: "active",    label: "Active",     count: active.length },
    { key: "completed", label: "Completed",  count: completed.length },
  ];

  const currentJobs =
    activeTab === "assigned"
      ? assigned
      : activeTab === "active"
        ? active
        : completed;

  // ─── Action helpers ──────────────────────────────────────────
  function handleAction(
    action: () => Promise<{ success: boolean; error?: string }>,
    successMsg: string
  ) {
    setActionError(null);
    setActionSuccess(null);
    startTransition(async () => {
      const result = await action();
      if (result.success) {
        setActionSuccess(successMsg);
        setTimeout(() => setActionSuccess(null), 3000);
      } else {
        setActionError(result.error || "Action failed.");
        setTimeout(() => setActionError(null), 5000);
      }
    });
  }

  function openRejectModal(bookingId: string) {
    setRejectBookingId(bookingId);
    setRejectReason("");
    setRejectModalOpen(true);
  }

  function handleRejectSubmit() {
    if (!rejectBookingId || !rejectReason.trim()) return;
    setRejectModalOpen(false);
    handleAction(
      () => rejectJob(rejectBookingId, rejectReason.trim()),
      "Job declined. It will be reassigned to another Professional."
    );
    setRejectBookingId(null);
    setRejectReason("");
  }

  async function handleAcceptOffer(bookingId: string) {
    stopJobRinger();
    setClaimingId(bookingId);
    setActionError(null);
    const result = await claimJobOffer(bookingId);
    setClaimingId(null);

    if (result.success) {
      setActionSuccess("Job accepted! Check your Assigned tab.");
      setTimeout(() => setActionSuccess(null), 4000);
      // Remove from local offers immediately
      setOfferedJobs((prev) => prev.filter((o) => o.booking_id !== bookingId));
      setActiveTab("assigned");
    } else if (result.alreadyClaimed) {
      setActionError("Too slow! Another professional accepted this job first.");
      setTimeout(() => setActionError(null), 5000);
      // Remove from local view
      setOfferedJobs((prev) => prev.filter((o) => o.booking_id !== bookingId));
    } else {
      setActionError(result.error || "Failed to accept job. Please try again.");
      setTimeout(() => setActionError(null), 5000);
    }
  }

  async function handleDeclineOffer(bookingId: string) {
    stopJobRinger();
    setDecliningId(bookingId);
    setActionError(null);
    const result = await declineJobOffer(bookingId);
    setDecliningId(null);

    if (result.success) {
      setActionSuccess("Offer declined.");
      setTimeout(() => setActionSuccess(null), 3000);
      setOfferedJobs((prev) => prev.filter((o) => o.booking_id !== bookingId));
    } else if (result.noLongerAvailable) {
      setActionError("This offer is no longer available.");
      setTimeout(() => setActionError(null), 4000);
      setOfferedJobs((prev) => prev.filter((o) => o.booking_id !== bookingId));
    } else {
      setActionError(result.error || "Failed to decline offer. Please try again.");
      setTimeout(() => setActionError(null), 4000);
    }
  }

  const rejectReasons = [
    "I'm unavailable at this time",
    "Location is too far",
    "Health/personal emergency",
    "Equipment not available",
    "Schedule conflict",
  ];

  function getStatusColor(status: string) {
    switch (status) {
      case "in_progress":             return "bg-primary/10 text-primary";
      case "assigned":
      case "confirmed":               return "bg-secondary/10 text-secondary";
      case "professional_en_route":   return "bg-blue-400/10 text-blue-500";
      case "professional_arrived":
      case "otp_pending":             return "bg-amber-500/10 text-amber-600";
      case "completed":               return "bg-green-500/10 text-green-600";
      default:                        return "bg-surface-container text-on-surface-variant";
    }
  }

  function getStatusLabel(status: string) {
    switch (status) {
      case "pending":                 return "Pending";
      case "confirmed":               return "Confirmed";
      case "assigned":                return "Assigned";
      case "accepted":                return "Accepted";
      case "professional_en_route":   return "On The Way";
      case "professional_arrived":    return "Arrived";
      case "otp_pending":             return "OTP Pending";
      case "in_progress":             return "In Progress";
      case "completed":               return "Completed";
      case "cancelled":               return "Cancelled";
      default:                        return status.replace(/_/g, " ");
    }
  }

  function getActionButton(job: BookingWithDetails) {
    if (activeTab === "assigned") {
      return (
        <div className="flex gap-2">
          <button
            disabled={isPending}
            onClick={() =>
              handleAction(() => startRoute(job.id), "On the way! Drive safely.")
            }
            className="bg-linear-to-br from-[#00685f] to-[#008378] text-white px-5 py-2.5 rounded-xl text-xs font-bold shadow-[0_4px_12px_rgba(0,104,95,0.25)] hover:brightness-110 active:scale-95 transition-all disabled:opacity-50"
          >
            {isPending ? "Processing..." : "On My Way"}
          </button>
          <button
            disabled={isPending}
            onClick={() => openRejectModal(job.id)}
            className="px-4 py-2.5 border-2 border-red-200 text-red-500 font-label rounded-xl font-bold uppercase tracking-wider text-[10px] hover:bg-red-50 active:scale-95 transition-all disabled:opacity-50"
          >
            Decline Job
          </button>
        </div>
      );
    }

    if (activeTab === "active") {
      if (job.status === "accepted" || job.status === "confirmed") {
        return (
          <button
            disabled={isPending}
            onClick={() => handleAction(() => startRoute(job.id), "On the way!")}
            className="bg-linear-to-br from-[#00685f] to-[#008378] text-white px-5 py-2.5 rounded-xl text-xs font-bold shadow-[0_4px_12px_rgba(0,104,95,0.25)] hover:brightness-110 active:scale-95 transition-all disabled:opacity-50"
          >
            {isPending ? "Processing..." : "On My Way"}
          </button>
        );
      }
      if (job.status === "professional_en_route") {
        return (
          <button
            disabled={isPending}
            onClick={() => handleAction(() => reachLocation(job.id), "Reached location. OTP generated.")}
            className="bg-linear-to-br from-[#00685f] to-[#008378] text-white px-5 py-2.5 rounded-xl text-xs font-bold shadow-[0_4px_12px_rgba(0,104,95,0.25)] hover:brightness-110 active:scale-95 transition-all disabled:opacity-50"
          >
            {isPending ? "Processing..." : "I Have Arrived"}
          </button>
        );
      }
      if (job.status === "professional_arrived" || (job.status === "otp_pending" && !job.arrival_otp_verified)) {
        const enteredOtp = enteredOtps[job.id] || "";
        const arrivalExpiresAt = job.arrival_otp_expires_at ? new Date(job.arrival_otp_expires_at) : null;
        const isArrivalExpired = arrivalExpiresAt ? currentTime > arrivalExpiresAt : false;
        return (
          <div className="flex flex-col gap-1 w-full max-w-70">
            <p className="text-[10px] font-bold text-amber-600 mb-1">
              {isArrivalExpired ? "Arrival OTP has expired:" : "Enter Arrival OTP from customer:"}
            </p>
            <div className="flex gap-2">
              <input
                type="text"
                maxLength={6}
                placeholder="6-digit OTP"
                value={enteredOtp}
                disabled={isArrivalExpired || isPending}
                onChange={(e) => setEnteredOtps({ ...enteredOtps, [job.id]: e.target.value })}
                className="flex-1 bg-surface-container border border-outline-variant/35 text-xs font-mono font-bold tracking-widest text-center py-2 px-3 rounded-xl focus:outline-none focus:border-secondary disabled:opacity-50"
              />
              {!isArrivalExpired ? (
                <button
                  disabled={isPending || enteredOtp.length !== 6}
                  onClick={() => handleAction(() => verifyArrivalOtp(job.id, enteredOtp), "OTP verified! Service started.")}
                  className="bg-linear-to-br from-[#00685f] to-[#008378] text-white px-4 py-2 rounded-xl text-xs font-bold shadow-md hover:brightness-110 active:scale-95 disabled:opacity-50"
                >
                  Verify OTP
                </button>
              ) : (
                <button
                  disabled={isPending}
                  onClick={() => handleAction(() => reachLocation(job.id), "New Arrival OTP generated & sent to customer.")}
                  className="bg-linear-to-br from-[#00685f] to-[#008378] text-white px-4 py-2 rounded-xl text-xs font-bold shadow-md hover:brightness-110 active:scale-95 disabled:opacity-50"
                >
                  Resend OTP
                </button>
              )}
            </div>
          </div>
        );
      }
      if (job.status === "in_progress") {
        const isHourly = job.pricing_model === "hourly";
        const isInspection = job.pricing_model === "inspection";
        const hasApprovedQuote = quotesMap[job.id]?.status === "approved";

        return (
          <div className="flex items-center gap-2">
            <button
              disabled={isPending || (isInspection && !hasApprovedQuote)}
              onClick={() => handleAction(() => requestCompletion(job.id), "Completion OTP requested. Ask the customer for OTP.")}
              className="bg-linear-to-br from-[#00685f] to-[#008378] text-white px-5 py-2.5 rounded-xl text-xs font-bold shadow-[0_4px_12px_rgba(0,104,95,0.25)] hover:brightness-110 active:scale-95 transition-all disabled:opacity-50 shrink-0"
            >
              {isPending ? "Processing..." : "Complete Job"}
            </button>
            {isHourly && (
              <button
                type="button"
                disabled={isPending}
                onClick={() => openExtensionModal(job)}
                className="px-4 py-2.5 border-2 border-primary/20 text-primary font-body rounded-xl font-bold uppercase tracking-wider text-[10px] hover:bg-primary/5 active:scale-95 transition-all disabled:opacity-50 flex items-center gap-1 shrink-0"
              >
                <span className="material-symbols-outlined text-[14px]">more_time</span>
                Request Time
              </button>
            )}
          </div>
        );
      }
      if (job.status === "otp_pending" && job.arrival_otp_verified) {
        const enteredOtp = enteredOtps[job.id] || "";
        const completionExpiresAt = job.completion_otp_expires_at ? new Date(job.completion_otp_expires_at) : null;
        const isCompletionExpired = completionExpiresAt ? currentTime > completionExpiresAt : false;
        const hasUnpaidCashQuote = (quotesMap[job.id]?.payment_method === "Cash" && quotesMap[job.id]?.payment_status === "pending") || Number(job.unpaid_quote_amount || 0) > 0;
        const cashToCollect = job.payment_method === "Cash"
          ? Number(job.total_amount || 0)
          : Number(job.unpaid_quote_amount || quotesMap[job.id]?.total_amount || 0);
        const requiresCashConfirmation = (job.payment_method === "Cash") || hasUnpaidCashQuote;

        return (
          <div className="flex flex-col gap-1 w-full max-w-70">
            <p className="text-[10px] font-bold text-amber-600 mb-1">
              {isCompletionExpired ? "Completion OTP has expired:" : "Enter Completion OTP from customer:"}
            </p>
            {requiresCashConfirmation && (
              <label className="flex items-start gap-2 text-[10px] font-bold text-[#059669] bg-green-500/10 px-2.5 py-2 rounded-lg border border-secondary/20 cursor-pointer select-none">
                <input
                  type="checkbox"
                  checked={!!cashConfirmIds[job.id]}
                  disabled={isCompletionExpired || isPending}
                  onChange={(e) => setCashConfirmIds((prev) => ({ ...prev, [job.id]: e.target.checked }))}
                  className="accent-secondary mt-0.5 shrink-0"
                />
                <span>
                  Cash received — ₹{cashToCollect.toLocaleString("en-IN")} paid to me
                  {job.payment_method !== "Cash" && " (Quote Cash)"}
                </span>
              </label>
            )}
            <div className="flex gap-2">
              <input
                type="text"
                maxLength={6}
                placeholder="6-digit OTP"
                value={enteredOtp}
                disabled={isCompletionExpired || isPending}
                onChange={(e) => setEnteredOtps({ ...enteredOtps, [job.id]: e.target.value })}
                className="flex-1 bg-surface-container border border-outline-variant/35 text-xs font-mono font-bold tracking-widest text-center py-2 px-3 rounded-xl focus:outline-none focus:border-secondary disabled:opacity-50"
              />
              {!isCompletionExpired ? (
                <button
                  disabled={isPending || enteredOtp.length !== 6 || (requiresCashConfirmation && !cashConfirmIds[job.id])}
                  onClick={() => handleAction(() => verifyCompletionOtp(job.id, enteredOtp, !!cashConfirmIds[job.id]), "Completion OTP verified! Service closed.")}
                  className="bg-linear-to-br from-[#00685f] to-[#008378] text-white px-4 py-2 rounded-xl text-xs font-bold shadow-md hover:brightness-110 active:scale-95 disabled:opacity-50"
                >
                  Verify OTP
                </button>
              ) : (
                <button
                  disabled={isPending}
                  onClick={() => handleAction(() => requestCompletion(job.id), "New Completion OTP generated & sent to customer.")}
                  className="bg-linear-to-br from-[#00685f] to-[#008378] text-white px-4 py-2 rounded-xl text-xs font-bold shadow-md hover:brightness-110 active:scale-95 disabled:opacity-50"
                >
                  Resend OTP
                </button>
              )}
            </div>
          </div>
        );
      }
    }

    if (activeTab === "completed") {
      return (
        <span className="text-[10px] font-black uppercase tracking-widest text-green-600 bg-green-500/10 px-3 py-1.5 rounded-lg">
          Completed
        </span>
      );
    }

    return null;
  }

  // ─── Job Offer Card ──────────────────────────────────────────
  function renderOfferCard(offer: JobOffer) {
    const b = offer.bookings;
    if (!b) return null;
    const isClaiming = claimingId === b.id;
    const isDeclining = decliningId === b.id;
    const isBusy = isClaiming || isDeclining;
    const servicePrice = Number(b.total_amount || 0);
    const location = b.address || (b.area ? `${b.area}, ${b.city || ""}` : b.city || "Kanpur Nagar");
    const scheduleDateObj = b.scheduled_date ? new Date(b.scheduled_date) : null;
    const scheduleDateStr = scheduleDateObj
      ? scheduleDateObj.toLocaleDateString("en-IN", {
          weekday: "short",
          day: "numeric",
          month: "short",
          timeZone: "Asia/Kolkata",
        })
      : "TBD";
    const scheduleTimeStr = scheduleDateObj
      ? scheduleDateObj.toLocaleTimeString("en-IN", {
          hour: "2-digit",
          minute: "2-digit",
          hour12: true,
          timeZone: "Asia/Kolkata",
        })
      : null;

    return (
      <div
        key={offer.id}
        className="relative bg-surface-container-lowest rounded-3xl p-4 sm:p-5 shadow-xs hover:shadow-md border border-outline-variant/15 transition-all overflow-hidden flex flex-col justify-between gap-3.5"
      >
        {/* Top Status & Tier Header */}
        <div className="flex items-center justify-between gap-2">
          {/* Live pulse indicator */}
          <div className="flex items-center gap-2">
            <div className="relative flex items-center justify-center">
              <div className="w-2.5 h-2.5 rounded-full bg-secondary" />
              <div className="absolute inset-0 w-2.5 h-2.5 rounded-full bg-secondary animate-ping opacity-60" />
            </div>
            <span className="text-[10px] font-black uppercase tracking-widest text-secondary font-label">
              New Job Available
            </span>
          </div>

          {/* Offer Tier Badge */}
          <div className="flex items-center gap-1 bg-primary/10 text-primary px-2.5 py-1 rounded-full shrink-0">
            <span className="material-symbols-outlined text-[13px]">bolt</span>
            <span className="text-[9px] font-black uppercase tracking-widest">
              Job Offer {offer.broadcast_tier}
            </span>
          </div>
        </div>

        {/* Service Title & Category Header */}
        <div className="flex items-start gap-3">
          <ServiceCardThumbnail
            imageUrl={b.services?.image_url}
            iconName={b.services?.subcategories?.icon_name || "home_repair_service"}
            containerClassName="w-12 h-12 rounded-2xl shrink-0"
            iconClassName="w-6 h-6 text-[#059669] drop-shadow-xs"
            alt={b.services?.title || "Service"}
          />
          <div className="min-w-0 flex-1">
            <h3 className="font-headline font-black text-base sm:text-lg text-on-surface leading-snug tracking-tight">
              {b.services?.title ?? "Service"}
            </h3>
            {b.services?.category && (
              <p className="text-[11px] font-semibold text-on-surface-variant/80 mt-0.5">
                {b.services.category}
              </p>
            )}
          </div>
        </div>

        {/* Full-Width Address & Navigation Block */}
        <div className="bg-surface-container-low/60 rounded-2xl p-3 border border-outline-variant/10 space-y-2">
          <div className="flex items-start gap-2">
            <span className="material-symbols-outlined text-[16px] text-primary mt-0.5 shrink-0">place</span>
            <div className="min-w-0 flex-1">
              <p className="text-xs font-semibold text-on-surface leading-relaxed break-words">
                {location}
              </p>
            </div>
          </div>
          <div className="flex items-center justify-between gap-2 pt-1 border-t border-outline-variant/10">
            {b.pincode ? (
              <span className="inline-flex items-center gap-1 text-[11px] font-bold text-on-surface-variant">
                <span className="text-[9px] uppercase tracking-wider text-on-surface-variant/70">Pincode:</span>
                {b.pincode}
              </span>
            ) : <span />}

            {b.latitude && b.longitude && Number(b.latitude) !== 0 && Number(b.longitude) !== 0 ? (
              <a
                href={`https://www.google.com/maps/dir/?api=1&destination=${b.latitude},${b.longitude}&travelmode=driving&dir_action=navigate`}
                target="_blank"
                rel="noopener noreferrer"
                className="inline-flex items-center gap-1 text-[11px] font-black text-primary hover:text-primary/80 transition-colors bg-white px-2.5 py-1 rounded-lg border border-outline-variant/15 shadow-2xs"
              >
                <span className="material-symbols-outlined text-[13px] text-secondary">navigation</span>
                Directions
              </a>
            ) : null}
          </div>
        </div>

        {/* Schedule & Time Metadata Strip */}
        <div className="grid grid-cols-2 gap-2">
          <div className="bg-surface-container-low/40 rounded-xl px-3 py-2 border border-outline-variant/10 flex items-center gap-2">
            <span className="material-symbols-outlined text-[16px] text-primary/70 shrink-0">calendar_today</span>
            <div className="min-w-0">
              <p className="text-[8px] font-black uppercase tracking-wider text-on-surface-variant/70">Schedule</p>
              <p className="text-xs font-bold text-on-surface truncate">{scheduleDateStr}</p>
            </div>
          </div>

          <div className="bg-surface-container-low/40 rounded-xl px-3 py-2 border border-outline-variant/10 flex items-center gap-2">
            <span className="material-symbols-outlined text-[16px] text-primary/70 shrink-0">schedule</span>
            <div className="min-w-0">
              <p className="text-[8px] font-black uppercase tracking-wider text-on-surface-variant/70">Slot Time</p>
              <p className="text-xs font-bold text-on-surface truncate">{scheduleTimeStr || "Flexible"}</p>
            </div>
          </div>
        </div>

        {/* CarryBuddy Details (Offers tab) */}
        {Boolean(b.meeting_location || b.expected_bags) && (
          <div className="p-3 bg-surface-container-low/50 rounded-xl border border-outline-variant/10 space-y-1">
            <div className="flex items-center gap-1.5 text-[10px] font-black text-on-surface uppercase tracking-wider">
              <span className="material-symbols-outlined text-secondary text-base">directions_walk</span>
              CarryBuddy Details
            </div>
            <p className="text-xs text-on-surface font-medium leading-relaxed">
              <span className="font-bold text-on-surface-variant">Meet At:</span> {b.meeting_location}
            </p>
            {b.destination && (
              <p className="text-xs text-on-surface font-medium leading-relaxed">
                <span className="font-bold text-on-surface-variant">Drop At:</span> {b.destination}
              </p>
            )}
            <p className="text-xs text-on-surface font-medium leading-relaxed">
              <span className="font-bold text-on-surface-variant">Bags:</span> {b.expected_bags || 1}
            </p>
          </div>
        )}

        {/* Payout Header & Ergonomic Action Buttons */}
        <div className="pt-2 border-t border-outline-variant/10 space-y-2.5">
          <div className="flex items-baseline justify-between">
            <div>
              <p className="text-[9px] font-black uppercase tracking-widest text-on-surface-variant">
                Service Price
              </p>
              <p className="text-2xl sm:text-3xl font-black text-primary tracking-tight">
                ₹{servicePrice}
              </p>
            </div>
            <p className="text-[10px] text-on-surface-variant/70 font-medium">
              Received {new Date(offer.created_at).toLocaleTimeString("en-IN", { hour: "2-digit", minute: "2-digit", timeZone: "Asia/Kolkata" })}
            </p>
          </div>

          <div className="flex items-center gap-2">
            <button
              onClick={() => void handleDeclineOffer(b.id)}
              disabled={isBusy}
              className="w-1/3 py-2.5 sm:py-3 rounded-xl border border-outline-variant/30 text-on-surface-variant/90 hover:border-error/40 hover:text-error hover:bg-error/5 px-3 font-bold text-xs active:scale-95 transition-all disabled:opacity-50 disabled:cursor-not-allowed flex items-center justify-center gap-1"
              title="Decline Offer"
            >
              {isDeclining ? (
                <div className="w-3.5 h-3.5 border-2 border-current border-t-transparent rounded-full animate-spin" />
              ) : (
                <span className="material-symbols-outlined text-base">close</span>
              )}
              <span>Decline</span>
            </button>

            <button
              onClick={() => void handleAcceptOffer(b.id)}
              disabled={isBusy}
              className="grow py-2.5 sm:py-3 rounded-xl bg-primary text-white px-4 font-black text-sm shadow-[0_4px_16px_rgba(0,34,97,0.25)] hover:bg-primary/90 active:scale-95 transition-all disabled:opacity-60 disabled:cursor-not-allowed flex items-center justify-center gap-2"
            >
              {isClaiming ? (
                <>
                  <div className="w-4 h-4 border-2 border-white border-t-transparent rounded-full animate-spin" />
                  <span>Accepting...</span>
                </>
              ) : (
                <>
                  <span className="material-symbols-outlined text-lg">check_circle</span>
                  <span>Accept</span>
                </>
              )}
            </button>
          </div>
        </div>
      </div>
    );
  }

  return (
    <>
      {/* ─── Toast Messages ─────────────────────────────────── */}
      {actionSuccess && (
        <div className="fixed top-4 left-1/2 -translate-x-1/2 z-100 bg-green-600 text-white px-6 py-3 rounded-2xl shadow-2xl font-bold text-sm flex items-center gap-2 animate-[slideDown_0.3s_ease-out]">
          <span className="material-symbols-outlined text-lg">check_circle</span>
          {actionSuccess}
        </div>
      )}
      {actionError && (
        <div className="fixed top-4 left-1/2 -translate-x-1/2 z-100 bg-red-600 text-white px-6 py-3 rounded-2xl shadow-2xl font-bold text-sm flex items-center gap-2 animate-[slideDown_0.3s_ease-out]">
          <span className="material-symbols-outlined text-lg">error</span>
          {actionError}
        </div>
      )}

      {/* ─── Reject Modal ───────────────────────────────────── */}
      {rejectModalOpen && (
        <div className="fixed inset-0 z-200 flex items-end sm:items-center justify-center bg-black/40 backdrop-blur-sm">
          <div className="bg-white w-full max-w-md rounded-t-2xl sm:rounded-2xl p-6 shadow-2xl">
            <div className="flex justify-between items-center mb-4">
              <h3 className="font-headline font-bold text-lg text-on-surface">
                Can&apos;t do this job?
              </h3>
              <button
                onClick={() => setRejectModalOpen(false)}
                className="w-8 h-8 rounded-full bg-surface-container-low flex items-center justify-center hover:bg-surface-container-high transition-colors"
              >
                <span className="material-symbols-outlined text-sm">close</span>
              </button>
            </div>
            <p className="text-xs text-on-surface-variant mb-4">
              This booking will be automatically reassigned to another Professional.
            </p>
            <div className="flex flex-wrap gap-2 mb-4">
              {rejectReasons.map((reason) => (
                <button
                  key={reason}
                  onClick={() => setRejectReason(reason)}
                  className={`px-3 py-1.5 rounded-lg text-xs font-medium transition-all border ${
                    rejectReason === reason
                      ? "bg-red-50 border-red-300 text-red-700"
                      : "bg-surface-container-low border-outline-variant/20 text-on-surface-variant hover:bg-surface-container-high"
                  }`}
                >
                  {reason}
                </button>
              ))}
            </div>
            <textarea
              value={rejectReason}
              onChange={(e) => setRejectReason(e.target.value)}
              placeholder="Or type your own reason..."
              rows={2}
              className="w-full p-3 rounded-xl border border-outline-variant/20 text-sm focus:ring-2 focus:ring-red-300 focus:outline-none bg-surface-container-lowest resize-none mb-4"
            />
            <div className="flex gap-3">
              <button
                onClick={() => setRejectModalOpen(false)}
                className="flex-1 py-3 rounded-xl border border-outline-variant/20 font-bold text-sm text-on-surface-variant hover:bg-surface-container-low transition-colors"
              >
                Cancel
              </button>
              <button
                onClick={handleRejectSubmit}
                disabled={!rejectReason.trim()}
                className="flex-1 py-3 rounded-xl bg-red-500 text-white font-bold text-sm shadow-lg hover:bg-red-600 active:scale-[0.98] transition-all disabled:opacity-40 disabled:cursor-not-allowed"
              >
                Decline Job
              </button>
            </div>
          </div>
        </div>
      )}

      {/* ─── Request Extra Time Modal ───────────────────────── */}
      {extensionModalOpen && extensionJob && (
        <div className="fixed inset-0 z-200 flex items-end sm:items-center justify-center bg-black/40 backdrop-blur-sm">
          <div className="bg-white w-full max-w-md rounded-t-2xl sm:rounded-2xl p-6 shadow-2xl font-body">
            <div className="flex justify-between items-center mb-4">
              <h3 className="font-headline font-bold text-lg text-on-surface">
                Request Extra Time
              </h3>
              <button
                type="button"
                onClick={() => setExtensionModalOpen(false)}
                className="w-8 h-8 rounded-full bg-surface-container-low flex items-center justify-center hover:bg-surface-container-high transition-colors"
              >
                <span className="material-symbols-outlined text-sm">close</span>
              </button>
            </div>
            
            <p className="text-xs text-on-surface-variant mb-4 leading-relaxed">
              Select the additional duration you require. The customer will receive an alert to approve and pay for the extension before work continues.
            </p>

            {pricingOptions.length === 0 ? (
              <div className="py-6 text-center text-xs text-on-surface-variant flex items-center justify-center gap-2">
                <div className="w-4 h-4 border-2 border-primary border-t-transparent rounded-full animate-spin" />
                Loading pricing rates...
              </div>
            ) : (
              <div className="space-y-2 mb-6">
                <p className="text-[10px] font-black uppercase tracking-widest text-on-surface-variant">Choose Extra Time</p>
                <div className="grid grid-cols-1 gap-2">
                  {pricingOptions.map((opt) => {
                    const isSelected = selectedExtMinutes === opt.duration_minutes;
                    const label = opt.duration_minutes === 30 ? "30 Minutes" : `${opt.duration_minutes / 60} Hour${opt.duration_minutes / 60 === 1 ? "" : "s"}`;
                    return (
                      <button
                        key={opt.duration_minutes}
                        type="button"
                        onClick={() => setSelectedExtMinutes(opt.duration_minutes)}
                        className={`w-full p-3 rounded-xl border text-left flex justify-between items-center transition-all ${
                          isSelected
                            ? "bg-primary border-primary text-white shadow-md"
                            : "bg-surface border-outline-variant/10 text-on-surface hover:bg-surface-container-low hover:border-outline-variant/30"
                        }`}
                      >
                        <span className="text-xs font-bold">+{label}</span>
                        <span className={`text-xs font-black ${isSelected ? "text-white" : "text-primary"}`}>₹{opt.price}</span>
                      </button>
                    );
                  })}
                </div>
              </div>
            )}

            <div className="flex gap-3">
              <button
                type="button"
                onClick={() => setExtensionModalOpen(false)}
                className="flex-1 py-3 rounded-xl border border-outline-variant/20 font-bold text-sm text-on-surface-variant hover:bg-surface-container-low transition-colors"
              >
                Cancel
              </button>
              <button
                type="button"
                onClick={handleRequestExtensionSubmit}
                disabled={isPending || pricingOptions.length === 0}
                className="flex-1 py-3 rounded-xl bg-primary text-white font-bold text-sm shadow-lg hover:bg-primary/95 active:scale-[0.98] transition-all disabled:opacity-40 disabled:cursor-not-allowed"
              >
                {isPending ? "Sending..." : "Send Request"}
              </button>
            </div>
          </div>
        </div>
      )}

      {/* ─── Tab Bar ────────────────────────────────────────── */}
      <div className="flex gap-1.5 overflow-x-auto no-scrollbar py-0.5">
        {tabs.map((tab) => (
          <button
            key={tab.key}
            onClick={() => setActiveTab(tab.key)}
            className={`relative whitespace-nowrap px-3.5 py-2 rounded-xl text-xs sm:text-sm font-bold transition-all active:scale-[0.98] ${
              activeTab === tab.key
                ? "bg-primary text-on-primary shadow-sm"
                : "bg-surface-container-low text-on-surface-variant hover:bg-surface-container-high"
            }`}
          >
            {tab.label}
            {tab.count > 0 && (
              <span className={`ml-1.5 px-2 py-0.5 rounded-full text-[10px] font-black ${
                activeTab === tab.key
                  ? "bg-white/20 text-white"
                  : "bg-primary/10 text-primary"
              }`}>
                {tab.count}
              </span>
            )}
            {/* Pulsing dot for new offers */}
            {tab.dot && activeTab !== tab.key && (
              <span className="absolute -top-0.5 -right-0.5 w-2.5 h-2.5 rounded-full bg-secondary animate-ping" />
            )}
          </button>
        ))}
      </div>

      {/* ─── Tab Content ────────────────────────────────────── */}
      <div className="pt-2 pb-16">

        {/* Job Offers Tab */}
        {activeTab === "offers" && (
          <>
            {offeredJobs.length === 0 ? (
              <div className="bg-surface-container-low border border-outline-variant/15 p-8 sm:p-12 rounded-3xl text-center">
                <span className="material-symbols-outlined text-5xl text-on-surface-variant/30 mb-3 block">
                  notifications_paused
                </span>
                <p className="font-bold text-on-surface text-base sm:text-lg">No new job offers</p>
                <p className="text-xs sm:text-sm font-medium text-on-surface-variant mt-1 max-w-md mx-auto">
                  Make sure you&apos;re Online. New bookings will appear here instantly.
                </p>
              </div>
            ) : (
              <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-4">
                {offeredJobs.map((offer) => renderOfferCard(offer))}
              </div>
            )}
          </>
        )}

        {/* Assigned / Active / Completed Tabs */}
        {activeTab !== "offers" && (
          <>
            {currentJobs.length === 0 ? (
              <div className="bg-surface-container-low border border-outline-variant/15 p-8 sm:p-12 rounded-3xl text-center">
                <span className="material-symbols-outlined text-5xl text-on-surface-variant/30 mb-3 block">
                  {activeTab === "assigned" ? "assignment_ind" : activeTab === "active" ? "event_available" : "task_alt"}
                </span>
                <p className="font-bold text-on-surface text-base sm:text-lg">
                  {activeTab === "assigned"
                    ? "No new assignments"
                    : activeTab === "active"
                      ? "No active jobs right now"
                      : "No completed jobs yet"}
                </p>
                <p className="text-xs sm:text-sm font-medium text-on-surface-variant mt-1 max-w-md mx-auto">
                  {activeTab === "assigned"
                    ? "Accept a job offer to see it here."
                    : activeTab === "active"
                      ? "Start an assigned job to see it here."
                      : "Completed jobs will appear here after you finish them."}
                </p>
              </div>
            ) : (
              <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-4">
                {currentJobs.map((job) => {
                  const jobPrice = Number(job.total_amount || 0);
                  return (
                    <div
                      key={job.id}
                      className="bg-surface-container-lowest rounded-3xl p-4 sm:p-5 shadow-xs border border-outline-variant/15 relative group hover:shadow-md hover:-translate-y-0.5 transition-all flex flex-col justify-between"
                    >
                    <div>
                      <div className="flex justify-between items-start mb-3 gap-2">
                        <div className="flex items-center gap-2.5 min-w-0">
                          <ServiceCardThumbnail
                            imageUrl={job.services?.image_url}
                            iconName={job.services?.subcategories?.icon_name || "home_repair_service"}
                            containerClassName="w-10 h-10 rounded-xl shrink-0"
                            iconClassName="w-5 h-5 text-[#059669] drop-shadow-sm"
                            alt={job.services?.title || "Service"}
                          />
                          <div className="min-w-0">
                            <h3 className="font-headline font-bold text-sm leading-tight text-on-surface truncate">
                              {job.services?.title || "Untitled Service"}
                            </h3>
                            <p className="text-[10px] font-bold text-on-surface-variant/70 mt-0.5">
                              Booking #{job.id.substring(0, 8).toUpperCase()}
                            </p>
                          </div>
                        </div>
                        <span className={`text-[9px] font-black uppercase tracking-widest px-2 py-0.5 rounded-md flex items-center gap-1 shrink-0 ${getStatusColor(job.status)}`}>
                          {(job.status === "in_progress" || job.status === "confirmed") && (
                            <span className="w-1.5 h-1.5 rounded-full bg-current animate-pulse" />
                          )}
                          {getStatusLabel(job.status)}
                        </span>
                      </div>

                      <div className="space-y-2 mb-3.5">
                        {/* Full-width address panel */}
                        <div className="bg-surface-container-low/60 rounded-2xl p-2.5 sm:p-3 border border-outline-variant/10 space-y-1.5">
                          <div className="flex items-start gap-2">
                            <span className="material-symbols-outlined text-[15px] text-primary mt-0.5 shrink-0">place</span>
                            <p className="text-xs font-semibold text-on-surface leading-snug break-words">
                              {job.address || 
                                (job.area
                                  ? `${job.area}, ${job.city || ""}`
                                  : job.city || "Location TBD")
                              }
                            </p>
                          </div>
                          {job.latitude && job.longitude && Number(job.latitude) !== 0 && Number(job.longitude) !== 0 ? (
                            <div className="pt-1 border-t border-outline-variant/10 flex justify-end">
                              <a
                                href={`https://www.google.com/maps/dir/?api=1&destination=${job.latitude},${job.longitude}&travelmode=driving&dir_action=navigate`}
                                target="_blank"
                                rel="noopener noreferrer"
                                className="inline-flex items-center gap-1 px-2.5 py-1 rounded-lg bg-white border border-outline-variant/15 text-primary text-[11px] font-bold shadow-2xs hover:bg-surface-container-low transition-all"
                              >
                                <span className="material-symbols-outlined text-[13px] text-secondary">navigation</span>
                                Navigate to Customer
                              </a>
                            </div>
                          ) : null}
                        </div>

                        {/* Date & Customer Chips */}
                        <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
                          <div className="flex items-center gap-2 text-xs text-on-surface-variant font-semibold bg-surface-container-low/40 rounded-xl px-2.5 py-2 border border-outline-variant/10">
                            <span className="material-symbols-outlined text-[15px] text-primary/70 shrink-0">calendar_clock</span>
                            <span className="truncate">{job.scheduled_date ? new Date(job.scheduled_date).toLocaleString("en-IN", { timeZone: "Asia/Kolkata" }) : "Date TBD"}</span>
                          </div>
                          {job.customer?.full_name ? (
                            <div className="flex items-center gap-2 text-xs text-on-surface-variant font-semibold bg-surface-container-low/40 rounded-xl px-2.5 py-2 border border-outline-variant/10">
                              <span className="material-symbols-outlined text-[15px] text-primary/70 shrink-0">person</span>
                              <span className="truncate">{job.customer.full_name}</span>
                            </div>
                          ) : null}
                        </div>

                        {/* CarryBuddy Details */}
                        {Boolean(job.meeting_location || job.expected_bags) && (
                          <div className="flex flex-col gap-1 p-2.5 bg-surface-container-low rounded-xl border border-outline-variant/10">
                            <div className="flex items-center gap-1.5 text-[10px] font-bold text-on-surface">
                              <span className="material-symbols-outlined text-secondary text-base">directions_walk</span>
                              CarryBuddy Details
                            </div>
                            <p className="text-[11px] text-on-surface-variant font-semibold leading-relaxed">
                              <span className="font-bold text-on-surface-variant/80">Meet At:</span> {job.meeting_location}
                            </p>
                            {job.destination && (
                              <p className="text-[11px] text-on-surface-variant font-semibold leading-relaxed">
                                <span className="font-bold text-on-surface-variant/80">Drop At:</span> {job.destination}
                              </p>
                            )}
                            <p className="text-[11px] text-on-surface-variant font-semibold leading-relaxed">
                              <span className="font-bold text-on-surface-variant/80">Bags/Items:</span> {job.expected_bags || 1}
                            </p>
                          </div>
                        )}
                        
                        {/* Hourly Job Countdown Timer */}
                        {job.pricing_model === "hourly" && (
                          <div className="flex items-center justify-between p-2.5 bg-primary/5 rounded-xl border border-primary/10 font-body">
                            <div>
                              <p className="text-[8px] uppercase font-bold text-primary/70 tracking-wider">Booked Duration</p>
                              <p className="text-[11px] font-extrabold text-primary">{job.selected_duration_minutes} Mins</p>
                            </div>
                            <div className="text-right">
                              <p className="text-[8px] uppercase font-bold text-primary/70 tracking-wider">Time Remaining</p>
                              {job.status === "in_progress" && job.started_at ? (
                                <p className={`text-[11px] font-black tracking-tight ${getHourlyTimeRemaining(job) < 600 && getHourlyTimeRemaining(job) > 0 ? "text-red-600 animate-pulse font-extrabold" : "text-primary"}`}>
                                  {formatSecondsLeft(getHourlyTimeRemaining(job))}
                                </p>
                              ) : (
                                <p className="text-[11px] font-bold text-on-surface-variant/70">Not Started Yet</p>
                              )}
                            </div>
                          </div>
                        )}

                        {/* Hourly Extension Status Check */}
                        {job.pricing_model === "hourly" && extensionsMap[job.id]?.length > 0 && (
                          <div className="p-2.5 bg-surface-container-low rounded-xl border border-outline-variant/15 text-[10px] font-semibold text-on-surface-variant font-body">
                            {(() => {
                              const latest = extensionsMap[job.id][0];
                              const durationStr = latest.additional_minutes >= 60
                                ? `${latest.additional_minutes / 60} Hr${latest.additional_minutes === 60 ? "" : "s"}`
                                : `${latest.additional_minutes} Mins`;
                              if (latest.status === "requested") {
                                return (
                                  <span className="text-amber-600 flex items-center gap-1.5 animate-pulse">
                                    <span className="material-symbols-outlined text-[13px]">hourglass_empty</span>
                                    Requested +{durationStr} (₹{latest.additional_amount}) &middot; Waiting for customer
                                  </span>
                                );
                              }
                              if (latest.status === "payment_pending") {
                                return (
                                  <span className="text-blue-600 flex items-center gap-1.5 animate-pulse">
                                    <span className="material-symbols-outlined text-[13px]">pending</span>
                                    Approved &middot; Waiting for customer payment (₹{latest.additional_amount})
                                  </span>
                                );
                              }
                              if (latest.status === "rejected") {
                                return (
                                  <span className="text-red-600 flex items-center gap-1.5">
                                    <span className="material-symbols-outlined text-[13px]">cancel</span>
                                    Extra time declined by customer
                                  </span>
                                );
                              }
                              if (latest.status === "paid" || latest.status === "active") {
                                return (
                                  <span className="text-[#059669] flex items-center gap-1.5">
                                    <span className="material-symbols-outlined text-[13px]">check_circle</span>
                                    Extra time added: +{durationStr}
                                  </span>
                                );
                              }
                              return null;
                            })()}
                          </div>
                        )}

                        {/* Inspection Quote Creation & Info Section */}
                        {job.pricing_model === "inspection" && (
                          <div className="p-2.5 bg-surface-container-low rounded-xl border border-outline-variant/15 text-[10px] font-semibold text-on-surface-variant font-body">
                            {(() => {
                              const quote = quotesMap[job.id];
                              if (!quote) {
                                return (
                                  <div className="space-y-2">
                                    <p className="text-[11px] text-on-surface-variant font-medium">No price quote created yet for this inspection job.</p>
                                    {activeQuoteFormId === job.id ? (
                                      <div className="border border-outline-variant/10 rounded-xl p-3 bg-white">
                                        <QuotationWorkflow
                                          bookingId={job.id}
                                          role="partner"
                                          onSuccess={() => {
                                            setActiveQuoteFormId(null);
                                            void forceRefreshJobs();
                                          }}
                                        />
                                        <button
                                          type="button"
                                          onClick={() => setActiveQuoteFormId(null)}
                                          className="mt-2 text-[11px] font-bold text-on-surface-variant hover:underline"
                                        >
                                          Cancel
                                        </button>
                                      </div>
                                    ) : (
                                      <button
                                        type="button"
                                        onClick={() => setActiveQuoteFormId(job.id)}
                                        className="w-full py-2 bg-primary text-white text-[11px] font-bold rounded-xl hover:opacity-90 transition-opacity"
                                      >
                                        Create Price Quote
                                      </button>
                                    )}
                                  </div>
                                );
                              }
                              
                              if (quote.status === "pending_customer_approval") {
                                return (
                                  <div className="space-y-1">
                                    <p className="text-[11px] font-bold text-amber-600 flex items-center gap-1.5">
                                      <span className="material-symbols-outlined text-[13px]">hourglass_empty</span>
                                      Quote Pending Approval: ₹{quote.total_amount}
                                    </p>
                                    <p className="text-[9px] text-on-surface-variant/65">Please wait for the customer to approve before starting work.</p>
                                  </div>
                                );
                              }

                              if (quote.status === "approved") {
                                return (
                                  <div className="space-y-0.5">
                                    <p className="text-[11px] font-bold text-green-600 flex items-center gap-1.5">
                                      <span className="material-symbols-outlined text-[13px]">check_circle</span>
                                      Customer Approved Quote: ₹{quote.total_amount}
                                    </p>
                                    <p className="text-[9px] text-on-surface-variant font-medium">
                                      {quote.payment_method === "Cash"
                                        ? quote.payment_status === "paid"
                                          ? "Payment: Cash Collected"
                                          : "Payment: Collect Cash on Completion"
                                        : "Payment: Paid Online"}
                                    </p>
                                  </div>
                                );
                              }

                              if (quote.status === "declined") {
                                return (
                                  <div className="space-y-2">
                                    <p className="text-[11px] font-bold text-red-600 flex items-center gap-1.5">
                                      <span className="material-symbols-outlined text-[13px]">cancel</span>
                                      Customer Declined Quote: ₹{quote.total_amount}
                                    </p>
                                    {activeQuoteFormId === job.id ? (
                                      <div className="border border-outline-variant/10 rounded-xl p-3 bg-white">
                                        <QuotationWorkflow
                                          bookingId={job.id}
                                          role="partner"
                                          onSuccess={() => {
                                            setActiveQuoteFormId(null);
                                            void forceRefreshJobs();
                                          }}
                                        />
                                        <button
                                          type="button"
                                          onClick={() => setActiveQuoteFormId(null)}
                                          className="mt-2 text-[11px] font-bold text-on-surface-variant hover:underline"
                                        >
                                          Cancel
                                        </button>
                                      </div>
                                    ) : (
                                      <button
                                        type="button"
                                        onClick={() => setActiveQuoteFormId(job.id)}
                                        className="w-full py-2 bg-primary text-white text-[11px] font-bold rounded-xl hover:opacity-90 transition-opacity"
                                      >
                                        Submit New Quote
                                      </button>
                                    )}
                                  </div>
                                );
                              }

                              return null;
                            })()}
                          </div>
                        )}
                      </div>
                    </div>

                    <div className="pt-3 border-t border-surface-variant/30 flex justify-between items-center bg-white/40 -mx-4 -mb-4 sm:-mx-5 sm:-mb-5 px-4 sm:px-5 py-3 rounded-b-3xl">
                      <div className="flex flex-col">
                        <span className="text-[9px] uppercase font-bold text-on-surface-variant tracking-wider">
                          Service Price
                        </span>
                        <span className="text-xl font-black text-on-surface tracking-tight">
                          ₹{jobPrice}
                        </span>
                      </div>
                      {getActionButton(job)}
                    </div>
                  </div>
                );
              })}
              </div>
            )}
          </>
        )}
      </div>
    </>
  );
}
