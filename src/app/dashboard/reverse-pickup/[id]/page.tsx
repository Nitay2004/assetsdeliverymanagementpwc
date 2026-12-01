import { prisma } from "@/lib/prisma";
import { toIsoOrNull } from "@/lib/date-only";
import { getSession } from "@/lib/auth";
import { canModuleAction } from "@/lib/permissions";
import { notFound, redirect } from "next/navigation";
import { ReversePickupDetail } from "@/components/reverse-pickup/reverse-pickup-detail";

export default async function ReversePickupDetailPage(props: { params: Promise<{ id: string }> }) {
  const { id } = await props.params;
  const user = await getSession();
  if (!user) redirect("/api/auth/clear-session");

  const request = await prisma.reversePickupRequest.findUnique({ where: { id } });
  if (!request) notFound();

  const dc = request.dcNo
    ? await prisma.deliveryChallan.findFirst({ where: { reversePickupRequestId: id }, orderBy: { createdAt: "desc" }, select: { id: true } })
    : null;

  return (
    <ReversePickupDetail
      dcId={dc?.id ?? null}
      request={{
        ...request,
        specs: null,
        createdAt: toIsoOrNull(request.createdAt) ?? "",
        updatedAt: toIsoOrNull(request.updatedAt) ?? "",
        requestDateHp: toIsoOrNull(request.requestDateHp),
        lastWorkingDay: toIsoOrNull(request.lastWorkingDay),
        eta: toIsoOrNull(request.eta),
        futureDatePickup: toIsoOrNull(request.futureDatePickup),
        slaStartDate: toIsoOrNull(request.slaStartDate),
        expectedPickupDate: toIsoOrNull(request.expectedPickupDate),
        actualDeliveryPodDate: toIsoOrNull(request.actualDeliveryPodDate),
        laptopAcceptanceDate: toIsoOrNull(request.laptopAcceptanceDate),
        etaForUnitReceived: toIsoOrNull(request.etaForUnitReceived),
        pickupDate: toIsoOrNull(request.pickupDate),
        inspectionDate: toIsoOrNull(request.inspectionDate),
        receivedDate: toIsoOrNull(request.receivedDate),
        qcDate: toIsoOrNull(request.qcDate),
        qcCleanDate: toIsoOrNull(request.qcCleanDate),
        qcPurgeDate: toIsoOrNull(request.qcPurgeDate),
        blanccoDate: toIsoOrNull(request.blanccoDate),
        blancoClearDate: toIsoOrNull(request.blancoClearDate),
        blancoPurgeDate: toIsoOrNull(request.blancoPurgeDate),
        blancoCertificateDate: toIsoOrNull(request.blancoCertificateDate),
        hpCaseLoggedAt: toIsoOrNull(request.hpCaseLoggedAt),
        hpCaseResolvedAt: toIsoOrNull(request.hpCaseResolvedAt),
      }}
      userRole={user.role}
      canEditAddress={canModuleAction(user.permissions, user.role, "reverse-pickup", "canEdit")}
    />
  );
}
