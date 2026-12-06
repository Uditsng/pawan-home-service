import { unstable_cache } from "next/cache";
import { NextResponse } from "next/server";
import { createClient } from "@/utils/supabase/client";
import { TAG_PLATFORM_SETTINGS } from "@/utils/supabase/cacheTags";

interface VersionInfo {
  minimum_supported_version: string;
  latest_version: string;
  force_update: boolean;
}

const DEFAULT_VERSION_INFO: VersionInfo = {
  minimum_supported_version: "2.0.3",
  latest_version: "2.0.3",
  force_update: false,
};

// Version metadata is public and changes rarely. Cache it server-side so a
// cold page load no longer costs a Supabase round-trip on every visit.
const getVersionInfo = unstable_cache(
  async (): Promise<VersionInfo> => {
    try {
      const supabase = createClient();
      const { data: settings, error } = await supabase
        .from("platform_settings")
        .select("key, value")
        .in("key", ["minimum_supported_version", "latest_version", "force_update"]);

      if (error) {
        console.error("[VersionAPI] Database query error:", error);
        return DEFAULT_VERSION_INFO;
      }

      const result: VersionInfo = { ...DEFAULT_VERSION_INFO };

      (settings || []).forEach((row: { key: string; value: unknown }) => {
        if (row.key === "minimum_supported_version") {
          result.minimum_supported_version = String(row.value);
        } else if (row.key === "latest_version") {
          result.latest_version = String(row.value);
        } else if (row.key === "force_update") {
          result.force_update = row.value === "true" || row.value === true;
        }
      });

      return result;
    } catch (error) {
      console.error("[VersionAPI] Exception:", error);
      return DEFAULT_VERSION_INFO;
    }
  },
  ["app-version-info"],
  {
    revalidate: 300,
    tags: [TAG_PLATFORM_SETTINGS],
  }
);

export async function GET() {
  const data = await getVersionInfo();
  return NextResponse.json(data, {
    headers: {
      "Cache-Control": "public, s-maxage=300, stale-while-revalidate=600",
    },
  });
}
