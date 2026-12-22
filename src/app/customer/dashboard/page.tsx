import Image from "next/image";
import BottomNav from "@/components/BottomNav";
import { createClient, getAuthenticatedUser, getDefaultUserAddress } from "@/utils/supabase/server";
import DashboardGridClient from "./DashboardGridClient";
import type { BannerItem } from "./DashboardCarousel";
import { getCachedCategories } from "@/utils/supabase/cachedCategoryQueries";
import { getCachedUpcomingServices, getCachedLandingServices } from "@/utils/supabase/cachedServiceQueries";
import { getCachedPlatformSettings } from "@/lib/engines/platformSettingsEngine";
import { OfferPromoSheet } from "@/components/Offers/OfferPromoSheet";
import { isOfferCurrentlyActive } from "@/lib/offers/format";
import type { Offer } from "@/lib/types";

export default async function CustomerDashboard() {
  const supabase = await createClient();
  // Request-scoped: shared with CustomerHeader (React.cache).
  const [user, defaultAddress] = await Promise.all([
    getAuthenticatedUser(),
    getDefaultUserAddress(),
  ]);

  // Parallelize independent cached & user-specific queries
  const [landingServices, categories, upcomingServices, settings, offersResult, entitlementsRes, bannersRes] = await Promise.all([
    getCachedLandingServices(),
    getCachedCategories(),
    getCachedUpcomingServices(),
    getCachedPlatformSettings(),
    supabase
      .from("offers")
      .select("id, code, title, description, display_text, offer_type, purchase_price, benefit_value, max_discount, status, valid_from, valid_until")
      .eq("status", "active")
      .order("created_at", { ascending: false })
      .limit(6),
    user
      ? supabase.from("offer_entitlements").select("offer_id").eq("customer_id", user.id).limit(50)
      : Promise.resolve({ data: [] }),
    supabase
      .from("home_banners")
      .select("title, image_url, link_url")
      .eq("is_active", true)
      .order("sort_order", { ascending: true })
      .order("created_at", { ascending: true }),
  ]);

  // Compute service count per category cleanly on the server
  const categoryServiceCounts: Record<string, number> = {};
  for (const s of landingServices) {
    const catId = s.subcategories?.categories?.id;
    if (catId) {
      categoryServiceCounts[catId] = (categoryServiceCounts[catId] || 0) + 1;
    }
  }

  // Carousel banners are admin-managed (see /admin/banners); order is preserved.
  const banners: BannerItem[] = ((bannersRes.data || []) as { title: string; image_url: string; link_url: string }[])
    .filter((b) => Boolean(b.image_url))
    .map((b) => ({
      src: b.image_url,
      title: b.title,
      link: b.link_url || "/services",
    }));

  // `isOfferCurrentlyActive` already enforces the runtime validity window.
  const liveOffers = ((offersResult.data || []) as Offer[]).filter((o) =>
    isOfferCurrentlyActive(o)
  );

  const ownedOfferIds = new Set(
    ((entitlementsRes.data || []) as { offer_id: string }[]).map((e) => e.offer_id)
  );

  // Prominently surface the newest offer the customer doesn't already own.
  const promoOffer = liveOffers.find((o) => !ownedOfferIds.has(o.id)) ?? null;

  // Evaluate location availability
  const liveCities = (settings.serviceAreas || []).map((c) => c.toLowerCase());
  const livePincodes = (settings.serviceablePincodes || []).map((p) => p.toLowerCase());

  const userCity = defaultAddress?.city?.trim() || "";
  const userPincode = defaultAddress?.pincode?.trim() || "";

  let isServiceable = true; // default to true if user has not set any address yet
  let hasAddress = false;

  if (userPincode || userCity) {
    hasAddress = true;
    const pinMatch = userPincode ? livePincodes.includes(userPincode.toLowerCase()) : false;
    const cityMatch = userCity ? liveCities.includes(userCity.toLowerCase()) : false;
    isServiceable = pinMatch || cityMatch;
  }

  return (
    <div className="bg-surface font-body text-on-surface antialiased min-h-screen pb-24">
      {/* Semantic H1 for Page Title */}
      <h1 className="sr-only">PHS Customer Dashboard</h1>

      <main className="max-w-7xl mx-auto px-4 md:px-6 pt-4 md:pt-6">
        {/* Service Categories & Availability Bento Grid Client Component */}
        <DashboardGridClient
          categories={categories}
          categoryServiceCounts={categoryServiceCounts}
          upcomingServices={upcomingServices}
          banners={banners}
          isServiceable={isServiceable}
          hasAddress={hasAddress}
          userPincode={userPincode}
          userCity={userCity}
        />

        {/* Prominent Offer Popup */}
        {promoOffer && <OfferPromoSheet offer={promoOffer} />}

        {/* Reliable & Trustworthy Section */}
        <section className="mb-8 md:mb-12 px-1">
          <div className="mb-6">
            <h2 className="font-headline text-lg md:text-xl font-bold text-on-surface">
              Reliable & Trustworthy
            </h2>
            <p className="text-on-surface-variant text-xs md:text-sm mt-0.5">
              Ensuring integrity through verified standards
            </p>
          </div>

          {/* 3 Columns of Pros */}
          <div className="grid grid-cols-3 gap-3 md:gap-6">
            <div className="flex flex-col items-center text-center">
              <Image
                src="/assets/img_pro_worker_1773412996892.png"
                alt="Verified Professionals"
                width={300}
                height={300}
                className="w-full aspect-square object-cover rounded-2xl shadow-xs"
              />
              <p className="text-[11px] md:text-sm font-semibold text-on-surface mt-2.5 max-w-38 md:max-w-45 leading-tight">
                Verified Professionals You Can Trust
              </p>
            </div>
            <div className="flex flex-col items-center text-center">
              <Image
                src="/assets/img_guarantee_1773412978355.png"
                alt="Well Trained"
                width={300}
                height={300}
                className="w-full aspect-square object-cover rounded-2xl shadow-xs"
              />
              <p className="text-[11px] md:text-sm font-semibold text-on-surface mt-2.5 max-w-38 md:max-w-45 leading-tight">
                Well Trained to deliver great service
              </p>
            </div>
            <div className="flex flex-col items-center text-center">
              <Image
                src="/assets/img_support_1773413014535.png"
                alt="Safe & Reliable"
                width={300}
                height={300}
                className="w-full aspect-square object-cover rounded-2xl shadow-xs"
              />
              <p className="text-[11px] md:text-sm font-semibold text-on-surface mt-2.5 max-w-38 md:max-w-45 leading-tight">
                Safe, reliable, and consistent every single time
              </p>
            </div>
          </div>

          {/* Clean Home, Zero Stress Tagline */}
          <div className="my-12 md:my-16 flex flex-col items-center text-center">
            <div className="font-headline text-3xl md:text-5xl font-extrabold tracking-tight leading-tight">
              <span className="text-secondary">Clean Home.</span>
              <br />
              <span className="text-on-surface">Zero Stress.</span>
            </div>
            <span className="font-headline text-4xl md:text-6xl font-black text-secondary mt-8 tracking-tight leading-none block">
              PHS
            </span>
            <p className="text-on-surface-variant text-xs md:text-sm font-semibold mt-2">
              Your Home. In Safe Hands.
            </p>
          </div>

          {/* Footer Pills Container */}
          <div className="flex items-center justify-center gap-4 bg-surface-container-low/75 border border-outline-variant/10 py-3 px-5 rounded-2xl max-w-xs md:max-w-sm mx-auto shadow-2xs">
            <div className="flex items-center gap-1.5 text-xs font-bold text-on-surface">
              <svg className="w-4 h-4 text-secondary" viewBox="0 0 24 24" fill="none" xmlns="http://www.w3.org/2000/svg">
                <path d="M12 22C12 22 20 18 20 12V5L12 2L4 5V12C4 18 12 22 12 22Z" fill="currentColor" fillOpacity="0.2" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round" />
                <path d="M9 11L11 13L15 9" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round" />
              </svg>
              Verified
            </div>
            <div className="h-4 w-px bg-outline-variant/30" />
            <div className="flex items-center gap-1.5 text-xs font-bold text-on-surface">
              <svg className="w-4 h-4 text-secondary" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round">
                <path d="M10 18V5a2 2 0 014 0v13" fill="currentColor" fillOpacity="0.2" />
                <path d="M6 18v-7a2 2 0 014 0v7" />
                <path d="M14 18v-9a2 2 0 014 0v9" />
                <path d="M18 18v-5a2 2 0 014 0v5" />
                <path d="M2 18H22a2 2 0 01-2 2H4a2 2 0 01-2-2Z" />
              </svg>
              Trained
            </div>
            <div className="h-4 w-px bg-outline-variant/30" />
            <div className="flex items-center gap-1.5 text-xs font-bold text-on-surface">
              <svg className="w-4 h-4 text-secondary" viewBox="0 0 24 24" fill="none" xmlns="http://www.w3.org/2000/svg">
                <circle cx="12" cy="12" r="9" stroke="currentColor" strokeWidth="2.5" />
                <path d="M12 6V12L15 14" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round" />
              </svg>
              Reliable
            </div>
          </div>
        </section>

      </main>

      <BottomNav />
    </div>
  );
}

