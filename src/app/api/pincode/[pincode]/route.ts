import { NextResponse } from "next/server";
import { getSession } from "@/lib/auth";
import { canViewModule } from "@/lib/permissions";

const PINCODE_MODULES = ["inventory", "logistics", "reverse-pickup", "warehouse", "provisioning"] as const;

export async function GET(
  _request: Request,
  { params }: { params: Promise<{ pincode: string }> }
) {
  const user = await getSession();
  if (!user) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }
  if (!PINCODE_MODULES.some((m) => canViewModule(user.permissions, user.role, m))) {
    return NextResponse.json({ error: "Forbidden" }, { status: 403 });
  }

  const { pincode } = await params;

  if (!/^\d{6}$/.test(pincode)) {
    return NextResponse.json({ error: "Invalid pincode" }, { status: 400 });
  }

  try {
    const res = await fetch(`https://api.postalpincode.in/pincode/${pincode}`, {
      cache: "no-store",
      signal: AbortSignal.timeout(8_000),
    });
    if (!res.ok) {
      return NextResponse.json({ error: "Failed to fetch" }, { status: 502 });
    }
    const data = await res.json();

    if (!data || !Array.isArray(data) || data[0]?.Status !== "Success") {
      return NextResponse.json({ error: "Pincode not found" }, { status: 404 });
    }

    const postOffice = data[0].PostOffice?.[0];
    if (!postOffice) {
      return NextResponse.json({ error: "No data found" }, { status: 404 });
    }

    return NextResponse.json(
      {
        city: postOffice.District,
        state: postOffice.State,
      },
      { headers: { "Cache-Control": "private, max-age=86400" } }
    );
  } catch {
    return NextResponse.json({ error: "Failed to fetch" }, { status: 504 });
  }
}
