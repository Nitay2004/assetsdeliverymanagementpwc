import { NextRequest, NextResponse } from "next/server";
import { getSession } from "@/lib/auth";
import { canViewModule } from "@/lib/permissions";
import { readFileBytes } from "@/lib/storage";

const CONTENT_TYPES: Record<string, string> = {
  pdf: "application/pdf",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  png: "image/png",
};

// The POD link lives in the inventory drawer, so inventory view access is what
// grants it. This list must match pod-url's so a user who can resolve a POD URL
// can also stream the file it points at.
const POD_VIEW_MODULES = ["inventory", "logistics", "reverse-pickup", "warehouse"] as const;

export async function GET(req: NextRequest) {
  const user = await getSession();
  if (!user) {
    return NextResponse.json(
      { error: "Unauthorized" },
      { status: 401, headers: { "Cache-Control": "no-store" } }
    );
  }
  if (!POD_VIEW_MODULES.some(m => canViewModule(user.permissions, user.role, m))) {
    return NextResponse.json(
      { error: "Forbidden" },
      { status: 403, headers: { "Cache-Control": "no-store" } }
    );
  }

  const filePath = req.nextUrl.searchParams.get("path");
  if (!filePath) {
    return NextResponse.json({ error: "Missing path" }, { status: 400 });
  }

  try {
    const buffer = await readFileBytes(filePath);
    const ext = filePath.split(".").pop()?.toLowerCase() ?? "";
    const baseName = (filePath.split(/[\\/]/).pop() ?? "pod").replace(/[^A-Za-z0-9._-]/g, "_");
    return new NextResponse(new Uint8Array(buffer), {
      headers: {
        "Content-Type": CONTENT_TYPES[ext] ?? "application/octet-stream",
        // Never render an uploaded file inline: force a download so a crafted
        // PDF/image cannot execute content in the app's origin.
        "Content-Disposition": `attachment; filename="${baseName}"`,
        "X-Content-Type-Options": "nosniff",
        "Cache-Control": "private, no-store",
      },
    });
  } catch {
    return NextResponse.json({ error: "File not found" }, { status: 404 });
  }
}
