"use client";

import { use } from "react";
import TripBuilder from "@/components/admin/trip-builder/TripBuilder";

/** One draft manual trip in the builder. See components/admin/trip-builder/TripBuilder.tsx. */
export default function BuildTripPage({ params }: { params: Promise<{ id: string }> }) {
  const { id } = use(params);
  return <TripBuilder key={id} draftId={id} />;
}
