import "@/app/brand-theme.css";
import { Suspense } from "react";
import { CartProvider } from "@/lib/cart/CartContext";
import CartDrawer from "@/components/CartDrawer";
import { getAuthenticatedUser } from "@/utils/supabase/server";
import Header from "@/components/Header";
import CustomerHeader from "@/components/CustomerHeader";
import HeaderVisibilityWrapper from "./HeaderVisibilityWrapper";
import WhatsAppButton from "@/components/WhatsAppButton";

function HeaderFallback() {
  return (
    <header
      aria-hidden="true"
      className="sticky top-0 z-50 h-16 w-full bg-surface/90 backdrop-blur-lg border-b border-outline-variant/10"
    />
  );
}

async function CustomerHeaderSlot() {
  const user = await getAuthenticatedUser();
  return user ? <CustomerHeader /> : <Header />;
}

export default function CustomerMobileLayout({
  children,
}: {
  children: React.ReactNode;
}) {
  return (
    <CartProvider>
      <HeaderVisibilityWrapper
        header={
          <Suspense fallback={<HeaderFallback />}>
            <CustomerHeaderSlot />
          </Suspense>
        }
      >
        {children}
        <CartDrawer />
        <WhatsAppButton />
      </HeaderVisibilityWrapper>
    </CartProvider>
  );
}
