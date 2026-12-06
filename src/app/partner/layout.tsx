import "@/app/brand-theme.css";
import { Suspense } from "react";
import { getAuthenticatedUser, getServerProfile } from "@/utils/supabase/server";
import PartnerHeader from "@/components/PartnerHeader";
import PartnerBottomNav from "@/components/PartnerBottomNav";
import PartnerVisibilityWrapper from "./PartnerVisibilityWrapper";

function HeaderFallback() {
  return (
    <header
      aria-hidden="true"
      className="sticky top-0 z-50 h-16 w-full bg-surface-dim border-b border-outline-variant/15"
    />
  );
}

async function PartnerHeaderSlot() {
  const [user, profile] = await Promise.all([
    getAuthenticatedUser(),
    getServerProfile(),
  ]);

  return (
    <PartnerHeader
      initialStatus={profile?.status || "offline"}
      avatarUrl={profile?.avatar_url ?? null}
      userId={user?.id ?? null}
    />
  );
}

export default function PartnerMobileLayout({
  children,
}: {
  children: React.ReactNode;
}) {
  return (
    <PartnerVisibilityWrapper
      header={
        <Suspense fallback={<HeaderFallback />}>
          <PartnerHeaderSlot />
        </Suspense>
      }
      bottomNav={<PartnerBottomNav />}
    >
      {children}
    </PartnerVisibilityWrapper>
  );
}
