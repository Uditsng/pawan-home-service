import { createServerClient } from '@supabase/ssr'
import { cookies } from 'next/headers'
import { cache } from 'react'

function requireEnv(value: string | undefined, name: string): asserts value is string {
  if (!value) {
    throw new Error(`Missing critical environment variable: ${name}. The application cannot start without it.`);
  }
}

export const createClient = cache(async () => {
  const cookieStore = await cookies()
  const nextUrl = process.env.NEXT_PUBLIC_SUPABASE_URL;
  const nextAnonKey = process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY;
  requireEnv(nextUrl, "NEXT_PUBLIC_SUPABASE_URL");
  requireEnv(nextAnonKey, "NEXT_PUBLIC_SUPABASE_ANON_KEY");

  return createServerClient(nextUrl, nextAnonKey, {
    cookies: {
      getAll() {
        return cookieStore.getAll()
      },
      setAll(cookiesToSet) {
        try {
          cookiesToSet.forEach(({ name, value, options }) =>
            cookieStore.set(name, value, options)
          )
        } catch {
          // The `setAll` method was called from a Server Component.
          // This can be ignored if you have middleware refreshing
          // user sessions.
        }
      },
    },
    global: {
      fetch: (url, init) => fetch(url, { ...init, cache: 'no-store' }),
    },
  })
})

/**
 * Request-scoped authenticated user.
 *
 * `createClient` only memoizes the client instance; each `auth.getUser()` call
 * still performs a network round-trip to Supabase Auth. Wrapping it in
 * `React.cache` means every layout/header/page in one render shares a single
 * JWT validation instead of re-verifying 3–4 times per request.
 */
export const getAuthenticatedUser = cache(async () => {
  const supabase = await createClient()
  const { data: { user } } = await supabase.auth.getUser()
  return user
})

export interface ServerProfile {
  id: string
  full_name: string | null
  avatar_url: string | null
  status: string | null
  role: string | null
  rating_avg: number | null
  acceptance_rate: number | null
  jobs_cancelled_count: number | null
}

/**
 * Request-scoped profile row for the signed-in user. Selects the union of
 * fields used by the customer header, partner header, and partner dashboard so
 * they all share one query instead of issuing their own.
 */
export const getServerProfile = cache(async (): Promise<ServerProfile | null> => {
  const user = await getAuthenticatedUser()
  if (!user) return null

  const supabase = await createClient()
  const { data } = await supabase
    .from('profiles')
    .select('id, full_name, avatar_url, status, role, rating_avg, acceptance_rate, jobs_cancelled_count')
    .eq('id', user.id)
    .single()

  return (data as ServerProfile | null) ?? null
})

export interface DefaultUserAddress {
  id: string
  label: string | null
  city: string | null
  pincode: string | null
  formatted_address: string | null
}

/**
 * Request-scoped default address. CustomerHeader and the customer dashboard
 * both need it, so this shares a single query between them.
 */
export const getDefaultUserAddress = cache(async (): Promise<DefaultUserAddress | null> => {
  const user = await getAuthenticatedUser()
  if (!user) return null

  const supabase = await createClient()
  const { data } = await supabase
    .from('user_addresses')
    .select('id, label, city, pincode, formatted_address')
    .eq('user_id', user.id)
    .eq('is_default', true)
    .maybeSingle()

  return (data as DefaultUserAddress | null) ?? null
})
